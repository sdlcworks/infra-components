import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import test, { type TestContext } from "node:test";
import { brokerFixture, FRAMED_POLICY, MACHINE_DOMAIN, openUpgrade, PAIRING } from "./broker-fixture.ts";
import { listen } from "./fixtures.ts";

const CONSOLE = "https://console.example.test";
const MACHINE = `https://alpha.${MACHINE_DOMAIN}`;
const FOREIGN = "https://elsewhere.test";

function unframed(t: TestContext) {
  return brokerFixture(t, {}, ({ frameAncestor: _, ...config }) => config);
}

test("the console origin alone may frame the machine's answering surface", async (t) => {
  const broker = await brokerFixture(t);
  const { paired } = await broker.signIn();
  const framed = await broker.machine("/framed", { cookie: paired });
  assert.equal(framed.status, 200);
  assert.equal(
    framed.headers["content-security-policy"],
    `default-src 'self'; frame-ancestors ${CONSOLE}; script-src 'self' 'unsafe-inline'`,
  );
  assert.equal(framed.headers["x-frame-options"], undefined);
  const legacy = await broker.machine("/legacy-framed", { cookie: paired });
  assert.equal(legacy.headers["x-frame-options"], "DENY");
  assert.equal(legacy.headers["content-security-policy"], undefined);
  const plain = await broker.machine("/", { cookie: paired });
  assert.equal(plain.headers["content-security-policy"], undefined);
});

test("without a console origin the edge keeps a lax cookie, forwards frame headers and writes untouched", async (t) => {
  const broker = await unframed(t);
  const { paired } = await broker.signIn();
  const framed = await broker.machine("/framed", { cookie: paired });
  assert.equal(framed.headers["content-security-policy"], FRAMED_POLICY);
  assert.equal(framed.headers["x-frame-options"], "DENY");
  const write = await broker.machine("/", { cookie: paired, method: "POST", body: "foreign", headers: { origin: FOREIGN } });
  assert.equal(write.status, 200);
  assert.equal(write.body, "foreign");
  const client = await openUpgrade(t, broker.port, { cookie: paired, extra: [`Origin: ${FOREIGN}`] });
  assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
});

test("cookie-admitted writes are forwarded only from the console, the machine itself or no stated origin", async (t) => {
  const broker = await brokerFixture(t);
  const { paired } = await broker.signIn();
  for (const origin of [FOREIGN, "null", `http://alpha.${MACHINE_DOMAIN}`, `${CONSOLE}.evil.test`, [CONSOLE, CONSOLE]]) {
    for (const method of ["POST", "PUT", "PATCH"]) {
      const reply = await broker.machine("/", { cookie: paired, method, body: "x", headers: { origin } });
      assert.equal(reply.status, 403, `${method} ${origin}`);
    }
  }
  assert.equal(broker.adeRequests.length, 0);
  for (const headers of [{ origin: CONSOLE }, { origin: MACHINE }, {}]) {
    const reply = await broker.machine("/", { cookie: paired, method: "POST", body: "admitted", headers });
    assert.equal(reply.status, 200);
    assert.equal(reply.body, "admitted");
  }
  const read = await broker.machine("/", { cookie: paired, headers: { origin: FOREIGN } });
  assert.equal(read.status, 200);
  assert.equal(broker.adeRequests.length, 4);
});

test("self-admitted paths are not subject to the cookie-admitted origin rule", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const exchange = await broker.machine("/oauth/token", {
    cookie: `pairing=${PAIRING}`, method: "POST", body: "subject_token=one-time", headers: { origin: FOREIGN },
  });
  assert.equal(exchange.status, 200);
  assert.equal(exchange.headers["access-control-allow-origin"], CONSOLE);
  const client = await openUpgrade(t, broker.port, { path: "/ws?wsTicket=ticket-1", extra: [`Origin: ${FOREIGN}`] });
  assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
});

test("cookie-admitted upgrades obey the origin rule and also admit the machine origin", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const { paired } = await broker.signIn();
  for (const extra of [[`Origin: ${FOREIGN}`], [`Origin: ${CONSOLE}`, `Origin: ${CONSOLE}`]]) {
    const refused = await openUpgrade(t, broker.port, { cookie: paired, extra });
    assert.match(await refused.readUntil("\r\n\r\n"), /^HTTP\/1\.1 403 Forbidden\r\n/);
  }
  assert.equal(broker.adeConnections(), 0);
  for (const extra of [[`Origin: ${CONSOLE}`], [`Origin: ${MACHINE}`], []]) {
    const client = await openUpgrade(t, broker.port, { cookie: paired, extra });
    assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  }

  let previewUpgrades = 0;
  const dev = createServer();
  dev.on("upgrade", (_req, socket: Socket) => {
    previewUpgrades += 1;
    socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  });
  const label = `${await listen(t, dev)}-alpha`;
  const preview = await broker.signIn(label);
  const foreign = await openUpgrade(t, broker.port, { machineName: label, cookie: preview.cookie, extra: [`Origin: ${FOREIGN}`] });
  assert.match(await foreign.readUntil("\r\n\r\n"), /^HTTP\/1\.1 403 Forbidden\r\n/);
  for (const origin of [MACHINE, `https://${label}.${MACHINE_DOMAIN}`, CONSOLE]) {
    const client = await openUpgrade(t, broker.port, { machineName: label, cookie: preview.cookie, extra: [`Origin: ${origin}`] });
    assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 101 Switching Protocols\r\n/, origin);
  }
  assert.equal(previewUpgrades, 3);
});
