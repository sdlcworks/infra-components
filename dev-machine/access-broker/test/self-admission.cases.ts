import assert from "node:assert/strict";
import test from "node:test";
import { brokerFixture, openUpgrade, PAIRING } from "./broker-fixture.ts";

const CONSOLE = "https://console.example.test";
const APPLICATION = { cookie: `pairing=${PAIRING}` };

test("the pairing exchange and socket ticket reach the machine without an edge session", async (t) => {
  const broker = await brokerFixture(t);
  const exchange = await broker.machine("/oauth/token", {
    ...APPLICATION, method: "POST", body: "subject_token=one-time",
    headers: { origin: CONSOLE, "content-type": "application/x-www-form-urlencoded" },
  });
  assert.equal(exchange.status, 200);
  assert.equal(exchange.body, "subject_token=one-time");
  assert.equal(exchange.headers["access-control-allow-origin"], CONSOLE);
  const ticket = await broker.machine("/api/auth/websocket-ticket/rpc", {
    ...APPLICATION, method: "POST", headers: { origin: CONSOLE, authorization: "Bearer ade-access" },
  });
  assert.equal(ticket.status, 200);
  assert.equal(ticket.headers["access-control-allow-origin"], CONSOLE);
  assert.deepEqual(broker.adeRequests.map(({ path }) => path), ["/oauth/token", "/api/auth/websocket-ticket/rpc"]);
  assert.equal(broker.adeRequests[1].headers.authorization, "Bearer ade-access");
});

test("only the exact self-admitted shapes skip the edge session", async (t) => {
  const broker = await brokerFixture(t);
  for (const [path, method] of [
    ["/oauth/token", "GET"], ["/oauth/token?grant=x", "POST"], ["/oauth/token/", "POST"],
    ["/api/auth/websocket-ticket", "POST"], ["/api/auth/session", "POST"], ["/ws", "POST"],
  ] as const) {
    const reply = await broker.machine(path, { ...APPLICATION, method });
    assert.notEqual(reply.status, 200, `${method} ${path}`);
  }
  assert.equal(broker.adeRequests.length, 0);
});

test("preflights on the two self-admitted posts answer the console origin exactly", async (t) => {
  const broker = await brokerFixture(t);
  for (const path of ["/oauth/token", "/api/auth/websocket-ticket/rpc"]) {
    const reply = await broker.machine(path, {
      method: "OPTIONS",
      headers: { origin: CONSOLE, "access-control-request-method": "POST", "access-control-request-headers": "authorization" },
    });
    assert.equal(reply.status, 204);
    assert.equal(reply.headers["access-control-allow-origin"], CONSOLE);
    assert.equal(reply.headers["access-control-allow-methods"], "POST");
    assert.equal(reply.headers["access-control-allow-headers"], "authorization, content-type");
    assert.ok(Number(reply.headers["access-control-max-age"]) > 0);
  }
  const foreign = await broker.machine("/oauth/token", { method: "OPTIONS", headers: { origin: "https://elsewhere.test" } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers["access-control-allow-origin"], undefined);
  assert.equal(broker.adeRequests.length, 0);
});

test("a socket carrying a ticket upgrades without an edge session", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const client = await openUpgrade(t, broker.port, { path: "/ws?wsTicket=ticket-1&orchestrationProtocol=2" });
  assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  assert.equal(broker.upgrades[0].path, "/ws?wsTicket=ticket-1&orchestrationProtocol=2");
});

test("a socket without exactly one ticket keeps the edge session law", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  for (const path of ["/ws", "/ws?wsTicket=", "/ws?wsTicket=a&wsTicket=b", "/events?wsTicket=a"]) {
    const client = await openUpgrade(t, broker.port, { path });
    assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 401 Unauthorized\r\n/, path);
  }
  assert.equal(broker.upgrades.length, 0);
  assert.equal(broker.adeConnections(), 0);
});

test("self-admitted paths of a resting or retired machine never reach it", async (t) => {
  const broker = await brokerFixture(t);
  broker.machines.put({ ...broker.registration, standing: "resting" });
  const resting = await broker.machine("/oauth/token", { method: "POST", headers: { origin: CONSOLE } });
  assert.equal(resting.status, 503);
  assert.equal(resting.headers["access-control-allow-origin"], CONSOLE);
  broker.machines.put({ ...broker.registration, standing: "retired" });
  assert.equal((await broker.machine("/oauth/token", { method: "POST" })).status, 404);
  assert.equal(broker.adeRequests.length, 0);
});
