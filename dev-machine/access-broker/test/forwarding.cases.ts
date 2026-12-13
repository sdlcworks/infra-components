import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { brokerFixture, openUpgrade, PAIRING } from "./broker-fixture.ts";
import { ACCESS_TOKEN, REFRESH_TOKEN } from "./platform-fixture.ts";

test("only the exact admitted callback path reaches the machine relay", async (t) => {
  const broker = await brokerFixture(t);
  const callback = "/.sdlcworks/callback?code=cli-code&state=cli-state";
  assert.equal((await broker.machine(callback)).status, 302);
  broker.platform.behavior.principal = "member-other";
  const other = await broker.signIn();
  assert.equal((await broker.machine(callback, { cookie: other.cookie })).status, 403);
  assert.equal(broker.relayRequests.length, 0);
  broker.platform.behavior.principal = broker.registration.memberPrincipalId;
  const member = await broker.signIn();
  assert.equal((await broker.machine(callback, { cookie: member.paired })).body, "relay");
  assert.equal(broker.relayRequests[0].path, callback);
  for (const path of ["/.sdlcworks/callback/", "/way/../.sdlcworks/callback", "/.sdlcworks/%63allback"]) {
    assert.equal((await broker.machine(path, { cookie: member.paired })).body, "ade");
  }
  assert.equal(broker.relayRequests.length, 1);
});

test("HTTP forwards request data and application cookies without broker credentials or hop headers", async (t) => {
  const broker = await brokerFixture(t);
  const session = await broker.signIn();
  const headers = {
    authorization: `Bearer ${ACCESS_TOKEN}`,
    "x-credential": REFRESH_TOKEN,
    "x-session": session.id,
    "x-handoff": session.ticket,
    connection: "x-hop-request",
    "x-hop-request": "remove",
  };
  const response = await broker.machine("/", {
    method: "POST", body: "machine data", cookie: session.paired + `; duplicate=${REFRESH_TOKEN}`, headers,
  });
  assert.equal(response.status, 200);
  assert.equal(response.body, "machine data");
  assert.deepEqual(response.headers["set-cookie"], ["pairing=unchanged; Path=/"]);
  assert.equal(response.headers["x-hop-response"], undefined);
  const outgoing = broker.adeRequests[0];
  assert.equal(outgoing.headers.cookie, `pairing=${PAIRING}`);
  assert.equal(outgoing.headers["x-hop-request"], undefined);
  for (const credential of [ACCESS_TOKEN, REFRESH_TOKEN, session.id, session.ticket]) {
    assert.ok(outgoing.rawHeaders.every((header) => !header.includes(credential)));
  }
  await broker.machine("/", { cookie: session.paired, headers: { authorization: "Bearer ade-application-credential" } });
  assert.equal(broker.adeRequests[1].headers.authorization, "Bearer ade-application-credential");
});

test("an upgrade without a session is refused before opening a machine connection", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const client = await openUpgrade(t, broker.port);
  const reply = await client.readUntil("\r\n\r\n");
  assert.match(reply, /^HTTP\/1\.1 401 Unauthorized\r\n/);
  assert.equal(broker.adeConnections(), 0);
  assert.equal(broker.upgrades.length, 0);
});

test("admitted upgrades replay buffered bytes, pipe both ways and omit broker credentials", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const session = await broker.signIn();
  const client = await openUpgrade(t, broker.port, {
    cookie: session.paired, head: "buffered",
    extra: [`Authorization: Bearer ${REFRESH_TOKEN}`, `X-Platform: ${ACCESS_TOKEN}`, `X-Session: ${session.id}`, `X-Handoff: ${session.ticket}`],
  });
  const first = await client.readUntil("buffered");
  assert.match(first, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  const outgoing = broker.upgrades[0];
  assert.equal(outgoing.headers.cookie, `pairing=${PAIRING}`);
  assert.equal(outgoing.headers["x-hop-request"], undefined);
  for (const credential of [ACCESS_TOKEN, REFRESH_TOKEN, session.id, session.ticket]) {
    assert.ok(outgoing.rawHeaders.every((header) => !header.includes(credential)));
  }
  client.socket.write("second");
  await client.readUntil("second");
  const [upstream] = broker.machineSockets;
  upstream.write("from-machine");
  await client.readUntil("from-machine");
  const closed = once(upstream, "close");
  client.socket.destroy();
  await closed;
  assert.equal(broker.machineSockets.size, 0);
});
