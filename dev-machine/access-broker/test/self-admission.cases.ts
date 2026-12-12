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

test("any bearer-carrying request rides its own credential to the machine with the console allow-origin", async (t) => {
  const broker = await brokerFixture(t);
  for (const [path, method] of [["/api/projects?page=2", "GET"], ["/api/wildcard", "PUT"], ["/pair", "DELETE"]] as const) {
    const reply = await broker.machine(path, {
      ...APPLICATION, method, headers: { origin: CONSOLE, authorization: "Bearer ade-access" },
    });
    assert.equal(reply.status, 200, `${method} ${path}`);
    assert.equal(reply.headers["access-control-allow-origin"], CONSOLE);
  }
  assert.deepEqual(broker.adeRequests.map(({ path }) => path), ["/api/projects?page=2", "/api/wildcard", "/pair"]);
  const garbage = await broker.machine("/api/projects", { method: "POST", headers: { authorization: "Bearer garbage" } });
  assert.equal(garbage.status, 401);
  assert.equal(garbage.body, "ade-pairing-required");
});

test("credential-less, malformed-credential, relay and preview requests keep the edge session law", async (t) => {
  const broker = await brokerFixture(t);
  for (const [path, method] of [
    ["/oauth/token", "GET"], ["/oauth/token?grant=x", "POST"], ["/oauth/token/", "POST"],
    ["/api/auth/websocket-ticket/rpc", "POST"], ["/api/auth/session", "POST"], ["/ws", "POST"],
  ] as const) {
    const reply = await broker.machine(path, { ...APPLICATION, method });
    assert.equal(reply.status, method === "GET" ? 302 : 401, `${method} ${path}`);
  }
  for (const authorization of ["Basic YTpi", "Bearer", "Bearer two tokens", ["Bearer a", "Bearer b"]]) {
    const reply = await broker.machine("/api/projects", { ...APPLICATION, method: "POST", headers: { authorization } });
    assert.equal(reply.status, 401, String(authorization));
  }
  const relay = await broker.machine("/.sdlcworks/callback?code=c", { headers: { authorization: "Bearer ade-access" } });
  assert.equal(relay.status, 302);
  const preview = await broker.machine("/", { machineName: "3000-alpha", headers: { authorization: "Bearer ade-access" } });
  assert.equal(preview.status, 302);
  assert.equal(broker.adeRequests.length, 0);
  assert.equal(broker.relayRequests.length, 0);
});

test("credentialed preflights on any path answer the console origin exactly", async (t) => {
  const broker = await brokerFixture(t);
  for (const [path, method, requested] of [
    ["/oauth/token", "POST", "content-type"], ["/api/auth/websocket-ticket/rpc", "POST", "authorization"],
    ["/api/projects/7", "PATCH", "Content-Type, Authorization"],
  ]) {
    const reply = await broker.machine(path, {
      method: "OPTIONS",
      headers: { origin: CONSOLE, "access-control-request-method": method, "access-control-request-headers": requested },
    });
    assert.equal(reply.status, 204, path);
    assert.equal(reply.headers["access-control-allow-origin"], CONSOLE);
    assert.equal(reply.headers["access-control-allow-methods"], method);
    assert.equal(reply.headers["access-control-allow-headers"], "authorization, content-type");
    assert.ok(Number(reply.headers["access-control-max-age"]) > 0);
  }
  const traced = await broker.machine("/.well-known/t3/environment", { method: "OPTIONS", headers: {
    origin: CONSOLE, "access-control-request-method": "GET", "access-control-request-headers": "authorization,b3,traceparent",
  } });
  assert.equal(traced.status, 204);
  assert.equal(traced.headers["access-control-allow-headers"], "authorization, content-type, b3, traceparent");
  const malformed = await broker.machine("/api/projects", { method: "OPTIONS", headers: {
    origin: CONSOLE, "access-control-request-method": "GET", "access-control-request-headers": "authorization, bad header",
  } });
  assert.notEqual(malformed.status, 204);
  const foreign = await broker.machine("/api/projects", { method: "OPTIONS", headers: {
    origin: "https://elsewhere.test", "access-control-request-method": "GET", "access-control-request-headers": "authorization",
  } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers["access-control-allow-origin"], undefined);
  const uncredentialed = await broker.machine("/api/projects", { method: "OPTIONS", headers: {
    origin: CONSOLE, "access-control-request-method": "POST", "access-control-request-headers": "content-type",
  } });
  assert.equal(uncredentialed.status, 401);
  assert.equal(broker.adeRequests.length, 0);
});

test("a socket carrying a ticket upgrades without an edge session", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const client = await openUpgrade(t, broker.port, { path: "/ws?wsTicket=ticket-1&orchestrationProtocol=2" });
  assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  assert.equal(broker.upgrades[0].path, "/ws?wsTicket=ticket-1&orchestrationProtocol=2");
});

test("the engine's ticketed hubs reach the machine without an edge session", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const stream = "/api/preview-stream/ws?threadId=t&tabId=b&wsTicket=ticket-2";
  const client = await openUpgrade(t, broker.port, { path: stream });
  assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  assert.equal(broker.upgrades[0].path, stream);
  const download = await broker.machine("/api/preview-stream/download?threadId=t&wsTicket=ticket-3", { cookie: `pairing=${PAIRING}` });
  assert.equal(download.status, 200);
  assert.equal(broker.adeRequests.at(-1)?.path, "/api/preview-stream/download?threadId=t&wsTicket=ticket-3");
});

test("a ticket outside the engine's hubs keeps the edge session law", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  for (const path of ["/api/other/ws?wsTicket=a", "/api/preview-stream/ws?wsTicket=a&wsTicket=b", "/api/preview-stream/ws?wsTicket="]) {
    const client = await openUpgrade(t, broker.port, { path });
    assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 401 Unauthorized\r\n/, path);
  }
  assert.equal((await broker.machine("/api/other/thing?wsTicket=a")).status, 302);
  assert.equal(broker.upgrades.length, 0);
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
