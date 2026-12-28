import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { Duplex } from "node:stream";
import { ADDRESS_TTL_MS, PREVIEW_DELIVERY_PORT } from "../src/constants.ts";
import { ALPHA, brokerFixture, MACHINE_DOMAIN, openUpgrade, PAIRING } from "./broker-fixture.ts";
import { listen } from "./fixtures.ts";

const NAME = "calm-otter";
const CONSOLE = "https://console.example.test";

async function devServer(t: TestContext, port = 0) {
  const joined: Duplex[] = [];
  const requests: Array<{ method: string; path: string; headers: IncomingHttpHeaders; body: Buffer }> = [];
  const upgrades: Array<{ path: string; headers: IncomingHttpHeaders }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ method: req.method!, path: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      res.setHeader("set-cookie", "theme=dark");
      res.end(`devserver:${req.url}`);
    });
  });
  server.on("upgrade", (req, socket) => {
    upgrades.push({ path: req.url!, headers: req.headers });
    joined.push(socket);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    socket.pipe(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of joined) socket.destroy();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  return { port: (server.address() as AddressInfo).port, requests, upgrades };
}

async function silentPort(t: TestContext): Promise<number> {
  const server = createServer();
  const port = await listen(t, server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("anyone holding a preview address is served, with no sign-in and no session", async (t) => {
  const broker = await brokerFixture(t);
  const dev = await devServer(t);
  broker.placePreview(NAME);
  const response = await broker.machine("/assets/app.js?v=1", { machineName: `${dev.port}-${NAME}` });
  assert.equal(response.status, 200);
  assert.equal(response.body, "devserver:/assets/app.js?v=1");
  assert.deepEqual(response.headers["set-cookie"], ["theme=dark"]);
  assert.deepEqual(broker.platform.addressReads.at(-1)!.body, { preview_name: NAME });
  assert.equal(broker.platform.forms.length, 0);
  assert.equal(broker.platform.presented.length, 0);
  assert.equal(broker.adeConnections(), 0);
});

test("the dev server answers every method, path and preflight itself", async (t) => {
  const broker = await brokerFixture(t);
  const dev = await devServer(t);
  const body = "name=\u00e9\u0000\r\n&x=1";
  for (const [method, path] of [
    ["POST", "/_broker/preview"], ["GET", "/_broker/session?ticket=x"], ["GET", "/_broker/admit"], ["GET", "/pair"],
    ["POST", "/oauth/token"], ["OPTIONS", "/api"],
  ] as const) {
    broker.placePreview(NAME);
    const response = await broker.machine(path, {
      machineName: `${dev.port}-${NAME}`, method, cookie: "__Host-machine-edge=stale; app=1",
      ...(method === "POST" ? { body } : {}),
      headers: {
        authorization: "Bearer app-token",
        ...(method === "OPTIONS" ? {
          origin: CONSOLE, "access-control-request-method": "POST", "access-control-request-headers": "authorization",
        } : {}),
      },
    });
    const seen = dev.requests.at(-1)!;
    assert.equal(response.status, 200, path);
    assert.equal(response.body, `devserver:${path}`);
    assert.equal(response.headers["access-control-allow-origin"], undefined);
    assert.equal(seen.method, method);
    assert.equal(seen.path, path);
    assert.equal(seen.headers.authorization, "Bearer app-token");
    assert.equal(seen.headers.cookie, "app=1");
    if (method === "POST") assert.deepEqual(seen.body, Buffer.from(body));
    if (method === "OPTIONS") {
      assert.equal(seen.headers.origin, CONSOLE);
      assert.equal(seen.headers["access-control-request-method"], "POST");
      assert.equal(seen.headers["access-control-request-headers"], "authorization");
    }
  }
});

test("a stranger's socket reaches the dev server", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const dev = await devServer(t);
  broker.placePreview(NAME);
  const client = await openUpgrade(t, broker.port, { machineName: `${dev.port}-${NAME}`, path: "/hmr" });
  assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  assert.equal(dev.upgrades[0].path, "/hmr");
});

test("a preview host never reaches the machine's own door", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const machineName = `${broker.adePort}-${NAME}`;
  broker.placePreview(NAME);
  assert.equal((await broker.machine("/", { machineName, cookie: `pairing=${PAIRING}` })).status, 404);
  assert.equal((await broker.machine("/oauth/token", { machineName, method: "POST" })).status, 404);
  const client = await openUpgrade(t, broker.port, { machineName, path: "/ws?wsTicket=a" });
  assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 404 Not Found\r\n/);
  assert.equal(broker.adeConnections(), 0);
});

test("a port with nothing listening is a plain absence that names nothing", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const machineName = `${await silentPort(t)}-${NAME}`;
  broker.placePreview(NAME);
  const response = await broker.machine("/", { machineName });
  assert.equal(response.status, 404);
  assert.equal(response.body, "Nothing is being served at this address.");
  assert.equal(response.headers.location, undefined);
  assert.ok(!JSON.stringify(response).includes(ALPHA));
  const client = await openUpgrade(t, broker.port, { machineName });
  assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 404 Not Found\r\n/);
});

test("a released name stops serving within one address lifetime", async (t) => {
  const broker = await brokerFixture(t);
  const dev = await devServer(t);
  const machineName = `${dev.port}-${NAME}`;
  broker.placePreview(NAME);
  assert.equal((await broker.machine("/", { machineName })).status, 200);
  broker.vacatePreview(NAME);
  const after = await broker.machine("/", { machineName });
  assert.equal(after.status, 404);
  assert.equal(after.body, "run-address-absent");
});

test("the hash-named preview is gone and the platform is never asked about it", async (t) => {
  const broker = await brokerFixture(t);
  const dev = await devServer(t);
  const reads = broker.platform.addressReads.length;
  const response = await broker.machine("/", { machineName: `${dev.port}-${ALPHA}` });
  assert.equal(response.status, 404);
  assert.equal(broker.platform.addressReads.length, reads);
  assert.equal(dev.requests.length, 0);
});

test("an answer for another name, or no answer, is a named 503 without console access", async (t) => {
  const broker = await brokerFixture(t);
  const dev = await devServer(t);
  const refused = async () => {
    const response = await broker.machine("/", { machineName: `${dev.port}-${NAME}` });
    assert.equal(response.status, 503);
    assert.equal(response.body, "edge-platform-unavailable");
    assert.equal(response.headers["access-control-allow-origin"], undefined);
  };
  broker.placePreview(NAME, { preview_name: "calm-badger" });
  await refused();
  broker.placePreview(NAME);
  broker.platform.behavior.addressStatus = 502;
  await refused();
  assert.equal(dev.requests.length, 0);
});

test("opening a preview changes nothing at the door", async (t) => {
  const broker = await brokerFixture(t);
  const dev = await devServer(t);
  broker.placePreview(NAME);
  assert.equal((await broker.machine("/", { machineName: `${dev.port}-${NAME}` })).status, 200);
  const anonymous = await broker.machine("/");
  assert.equal(anonymous.status, 302);
  assert.equal(new URL(anonymous.headers.location!).pathname, "/oauth/authorize");
  const session = await broker.signIn();
  assert.equal((await broker.machine("/", { cookie: session.paired })).status, 200);
  assert.notEqual((await broker.machine("/_broker/preview", {
    method: "POST", headers: { origin: CONSOLE, authorization: "Bearer platform-fake-access" },
  })).status, 204);
});

test("a named address is delivered to the environment by name, never by port", async (t) => {
  const broker = await brokerFixture(t);
  const environment = await devServer(t, PREVIEW_DELIVERY_PORT);
  broker.placeNamed("web", NAME);
  const response = await broker.machine("/a?b=1", { machineName: `web-${NAME}` });
  assert.equal(response.status, 200);
  assert.equal(response.body, "devserver:/a?b=1");
  assert.equal(environment.requests[0].headers["x-sdlc-preview-app"], "web");
  assert.equal(environment.requests[0].headers.host, `web-${NAME}.${MACHINE_DOMAIN}`);
  assert.deepEqual(broker.platform.addressReads.at(-1)!.body, { named_preview: `web-${NAME}` });
  assert.equal(broker.platform.forms.length, 0);
  assert.equal(broker.platform.presented.length, 0);
  assert.equal(broker.adeConnections(), 0);
});

test("a named socket carries the name too", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const environment = await devServer(t, PREVIEW_DELIVERY_PORT);
  broker.placeNamed("web", NAME);
  const client = await openUpgrade(t, broker.port, { machineName: `web-${NAME}`, path: "/hmr" });
  assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  assert.equal(environment.upgrades[0].path, "/hmr");
  assert.equal(environment.upgrades[0].headers["x-sdlc-preview-app"], "web");
});

test("a visitor cannot name an app in a header", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const environment = await devServer(t, PREVIEW_DELIVERY_PORT);
  const dev = await devServer(t);
  const headers = { "x-sdlc-preview-app": "admin" };
  const extra = ["X-SDLC-Preview-App: admin"];
  broker.placeNamed("web", NAME);
  broker.placePreview(NAME);
  assert.equal((await broker.machine("/", { machineName: `web-${NAME}`, headers })).status, 200);
  assert.equal(environment.requests[0].headers["x-sdlc-preview-app"], "web");
  assert.equal((await broker.machine("/", { machineName: `${dev.port}-${NAME}`, headers })).status, 200);
  assert.equal(dev.requests[0].headers["x-sdlc-preview-app"], undefined);
  await (await openUpgrade(t, broker.port, { machineName: `web-${NAME}`, extra })).readUntil("101 Switching Protocols");
  assert.equal(environment.upgrades[0].headers["x-sdlc-preview-app"], "web");
  await (await openUpgrade(t, broker.port, { machineName: `${dev.port}-${NAME}`, extra })).readUntil("101 Switching Protocols");
  assert.equal(dev.upgrades[0].headers["x-sdlc-preview-app"], undefined);
});

test("a machine that does not answer names is a plain absence, never its door", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const machineName = `web-${NAME}`;
  broker.placeNamed("web", NAME);
  const response = await broker.machine("/", { machineName, cookie: `pairing=${PAIRING}` });
  assert.equal(response.status, 404);
  assert.equal(response.body, "Nothing is being served at this address.");
  assert.equal(response.headers.location, undefined);
  assert.ok(!JSON.stringify(response).includes(ALPHA));
  const client = await openUpgrade(t, broker.port, { machineName });
  assert.match(await client.readUntil("\r\n\r\n"), /^HTTP\/1\.1 404 Not Found\r\n/);
  assert.equal(broker.adeConnections(), 0);
});

test("a machine whose door is the delivery port has no named previews", async (t) => {
  const broker = await brokerFixture(t);
  const environment = await devServer(t, PREVIEW_DELIVERY_PORT);
  broker.placeNamed("web", NAME, { private_address: { host: "127.0.0.1", port: PREVIEW_DELIVERY_PORT } });
  const response = await broker.machine("/", { machineName: `web-${NAME}` });
  assert.equal(response.status, 404);
  assert.equal(environment.requests.length, 0);
});

test("an unrecorded or released name is absent, and a platform fault is a named 503", async (t) => {
  const broker = await brokerFixture(t);
  await devServer(t, PREVIEW_DELIVERY_PORT);
  const absent = async (machineName: string) => {
    const response = await broker.machine("/", { machineName });
    assert.equal(response.status, 404);
    assert.equal(response.body, "run-address-absent");
  };
  await absent(`nope-${NAME}`);
  broker.placeNamed("web", NAME);
  assert.equal((await broker.machine("/", { machineName: `web-${NAME}` })).status, 200);
  broker.vacateNamed("web", NAME);
  await absent(`web-${NAME}`);
  broker.advance(ADDRESS_TTL_MS / 1000);
  broker.platform.behavior.addressStatus = 502;
  const fault = await broker.machine("/", { machineName: `web-${NAME}` });
  assert.equal(fault.status, 503);
  assert.equal(fault.body, "edge-platform-unavailable");
  assert.equal(fault.headers["access-control-allow-origin"], undefined);
});
