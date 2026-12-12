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

const CONSOLE = "https://console.example.test";

function admitPreview(
  broker: Awaited<ReturnType<typeof brokerFixture>>, label: string,
  { token = "platform-fake-access", cookie, origin = CONSOLE }: { token?: string; cookie?: string; origin?: string } = {},
) {
  return broker.machine("/_broker/preview", {
    machineName: label, method: "POST", cookie,
    headers: { origin, ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
}

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const value = (response.headers["set-cookie"] as string[] | undefined)?.[0];
  assert.match(value ?? "", /^__Host-machine-edge=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
  return value!.split(";")[0]!;
}

test("the console admits its member to a preview host with the member's platform credential", async (t) => {
  const broker = await brokerFixture(t);
  const port = await devServer(t);
  const label = `${port}-alpha`;
  const preflight = await broker.machine("/_broker/preview", {
    machineName: label, method: "OPTIONS",
    headers: { origin: CONSOLE, "access-control-request-method": "POST", "access-control-request-headers": "authorization" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], CONSOLE);
  assert.equal(preflight.headers["access-control-allow-credentials"], "true");
  assert.equal(preflight.headers["access-control-allow-headers"], "authorization");
  const admitted = await admitPreview(broker, label);
  assert.equal(admitted.status, 204);
  assert.equal(admitted.headers["access-control-allow-credentials"], "true");
  const cookie = cookieOf(admitted);
  const response = await broker.machine("/index.html", { machineName: label, cookie });
  assert.equal(response.status, 200);
  assert.equal(response.body, "devserver:/index.html");
});

test("a preview admission lasts its window and is extended by the console while open", async (t) => {
  const broker = await brokerFixture(t);
  const port = await devServer(t);
  const label = `${port}-alpha`;
  const cookie = cookieOf(await admitPreview(broker, label));
  broker.advance(600);
  const extended = await admitPreview(broker, label, { cookie });
  assert.equal(extended.status, 204);
  assert.equal(extended.headers["set-cookie"], undefined);
  broker.advance(600);
  assert.equal((await broker.machine("/", { machineName: label, cookie })).status, 200);
  broker.advance(901);
  assert.equal((await broker.machine("/", { machineName: label, cookie })).status, 302);
});

test("a preview admission is refused without the console, a credential, or the member", async (t) => {
  const broker = await brokerFixture(t);
  const port = await devServer(t);
  const label = `${port}-alpha`;
  assert.equal((await admitPreview(broker, label, { origin: "https://elsewhere.example.test" })).status, 403);
  assert.equal((await admitPreview(broker, label, { token: "" })).status, 401);
  broker.platform.behavior.identityStatus = 401;
  assert.equal((await admitPreview(broker, label)).status, 401);
  broker.platform.behavior.identityStatus = 200;
  broker.platform.behavior.principal = "member-beta";
  assert.equal((await admitPreview(broker, label)).status, 403);
});

test("a preview admission never opens the machine's own address", async (t) => {
  const broker = await brokerFixture(t);
  const port = await devServer(t);
  const cookie = cookieOf(await admitPreview(broker, `${port}-alpha`));
  assert.equal((await broker.machine("/", { cookie })).status, 302);
  assert.notEqual((await broker.machine("/_broker/preview", {
    method: "POST", headers: { origin: CONSOLE, authorization: "Bearer platform-fake-access" },
  })).status, 204);
});
