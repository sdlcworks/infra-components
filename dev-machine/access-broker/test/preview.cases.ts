import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { brokerFixture } from "./broker-fixture.ts";

async function devServer(t: TestContext): Promise<number> {
  const server: Server = createServer((req, res) => {
    res.end(`devserver:${req.url}`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

test("a port-prefixed host proxies the named port after its own sign-in", async (t) => {
  const broker = await brokerFixture(t);
  const port = await devServer(t);
  const label = `${port}-alpha`;
  const session = await broker.signIn(label);
  const response = await broker.machine("/assets/app.js", { machineName: label, cookie: session.paired });
  assert.equal(response.status, 200);
  assert.equal(response.body, "devserver:/assets/app.js");
});

test("a preview host never reaches the machine's own ade or relay ports", async (t) => {
  const broker = await brokerFixture(t);
  for (const port of [broker.registration.private!.adePort, broker.registration.private!.relayPort]) {
    const label = `${port}-alpha`;
    const session = await broker.signIn(label);
    const response = await broker.machine("/", { machineName: label, cookie: session.paired });
    assert.equal(response.status, 404);
  }
});

test("a preview of an unregistered machine does not exist", async (t) => {
  const broker = await brokerFixture(t);
  const response = await broker.machine("/", { machineName: "3000-ghost" });
  assert.equal(response.status, 404);
});

test("a machine session does not admit the preview host", async (t) => {
  const broker = await brokerFixture(t);
  const port = await devServer(t);
  const session = await broker.signIn();
  const response = await broker.machine("/", { machineName: `${port}-alpha`, cookie: session.paired });
  assert.equal(response.status, 302);
});

test("a registered machine whose name looks port-prefixed keeps its own identity", async (t) => {
  const broker = await brokerFixture(t);
  broker.machines.put({
    ...broker.registration,
    machineName: "4100-beta",
    epoch: "epoch-beta",
  });
  const session = await broker.signIn("4100-beta");
  const response = await broker.machine("/", { machineName: "4100-beta", cookie: session.paired });
  assert.equal(response.status, 200);
  assert.equal(response.body, "ade");
});
