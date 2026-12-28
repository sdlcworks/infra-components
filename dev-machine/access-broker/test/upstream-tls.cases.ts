import assert from "node:assert/strict";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { Socket } from "node:net";
import test, { type TestContext } from "node:test";
import { connect, type ConnectionOptions, type TLSSocket } from "node:tls";
import { ALPHA, brokerFixture, MACHINE_DOMAIN, openUpgrade, PAIRING } from "./broker-fixture.ts";
import { listen } from "./fixtures.ts";
import { ACCESS_TOKEN, REFRESH_TOKEN } from "./platform-fixture.ts";
import { provisionCertificate } from "./tls-fixture.ts";

const UPSTREAM = "6768-sbx.provision.example.test";
const PROVIDER_PORT = 443;

type TlsRequest = { path: string; headers: IncomingHttpHeaders; rawHeaders: string[]; servername: string | false | undefined };

async function tlsWorld(t: TestContext, { trust = true } = {}) {
  const { cert, key } = await provisionCertificate(t);
  const requests: TlsRequest[] = [];
  const server = createServer({ cert, key }, (req, res) => {
    requests.push({ path: req.url!, headers: req.headers, rawHeaders: req.rawHeaders, servername: (req.socket as TLSSocket).servername });
    if (!req.headers.cookie?.split(/;\s*/).includes(`pairing=${PAIRING}`)) {
      res.writeHead(401).end("ade-pairing-required");
      return;
    }
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => res.end(body || "ade"));
  });
  server.on("upgrade", (req, socket, head) => {
    const connection = socket as Socket;
    requests.push({ path: req.url!, headers: req.headers, rawHeaders: req.rawHeaders, servername: (req.socket as TLSSocket).servername });
    connection.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    if (head.length) connection.write(head);
    connection.pipe(connection);
  });
  const tlsPort = await listen(t, server as never);
  const dials: ConnectionOptions[] = [];
  const dial = (options: ConnectionOptions) => {
    dials.push(options);
    return connect({ ...options, host: "127.0.0.1", port: tlsPort, ...(trust ? { ca: cert } : {}) });
  };
  const broker = await brokerFixture(t, { SDLC_MACHINE_PROVISION_DOMAINS: ".provision.example.test" }, { dial });
  broker.place(ALPHA, { private_address: { scheme: "https", host: UPSTREAM, port: PROVIDER_PORT } });
  return { broker, dials, requests };
}

test("an https registration is forwarded over verified TLS to its registered host at 443 with the provider's Host and the edge's forwarded host", async (t) => {
  const { broker, dials, requests } = await tlsWorld(t);
  const session = await broker.signIn();
  const response = await broker.machine("/", { method: "POST", body: "machine data", cookie: session.paired });
  assert.equal(response.status, 200);
  assert.equal(response.body, "machine data");
  assert.equal(dials[0].host, UPSTREAM);
  assert.equal(dials[0].port, PROVIDER_PORT);
  assert.equal(dials[0].servername, UPSTREAM);
  const [outgoing] = requests;
  assert.equal(outgoing.headers.host, UPSTREAM);
  assert.equal(outgoing.headers["x-forwarded-host"], `${ALPHA}.${MACHINE_DOMAIN}`);
  assert.equal(outgoing.servername, UPSTREAM);
  for (const credential of [session.id, session.ticket, ACCESS_TOKEN, REFRESH_TOKEN]) {
    assert.ok(outgoing.rawHeaders.every((header) => !header.includes(credential)));
  }
});

test("admitted upgrades to an https registration pipe both ways over TLS", { timeout: 5000 }, async (t) => {
  const { broker, dials } = await tlsWorld(t);
  const session = await broker.signIn();
  const client = await openUpgrade(t, broker.port, { cookie: session.paired, head: "buffered" });
  assert.match(await client.readUntil("buffered"), /^HTTP\/1\.1 101/);
  client.socket.write("second");
  await client.readUntil("second");
  assert.equal(dials.length, 1);
  assert.equal(dials[0].servername, UPSTREAM);
});

test("an upstream whose certificate does not verify is never forwarded", async (t) => {
  const { broker, requests } = await tlsWorld(t, { trust: false });
  const session = await broker.signIn();
  const response = await broker.machine("/", { cookie: session.paired });
  assert.equal(response.status, 302);
  assert.equal(response.headers.location, `https://console.example.test/machines/${ALPHA}#`);
  assert.equal(requests.length, 0);
});

test("a preview host of an https registration is not found and never dialed", async (t) => {
  const { broker, dials } = await tlsWorld(t);
  broker.placePreview("calm-otter", { private_address: { scheme: "https", host: UPSTREAM, port: PROVIDER_PORT } });
  broker.placeNamed("web", "calm-otter", { private_address: { scheme: "https", host: UPSTREAM, port: PROVIDER_PORT } });
  for (const machineName of ["3000-calm-otter", "web-calm-otter"]) {
    assert.equal((await broker.machine("/", { machineName })).status, 404, machineName);
  }
  assert.equal(dials.length, 0);
});

test("an https registration outside the recognized domains is a named 503 and never dialed", async (t) => {
  const { broker, dials } = await tlsWorld(t);
  const session = await broker.signIn();
  broker.place(ALPHA, { private_address: { scheme: "https", host: "6768-sbx.elsewhere.test", port: PROVIDER_PORT } });
  const response = await broker.machine("/", { cookie: session.paired });
  assert.equal(response.status, 503);
  assert.equal(response.body, "edge-platform-unavailable");
  assert.equal(dials.length, 0);
});

test("http registrations still dial plain TCP", async (t) => {
  const broker = await brokerFixture(t, {}, { dial: () => { throw new Error("tls-dialed"); } });
  const session = await broker.signIn();
  const response = await broker.machine("/", { cookie: session.paired });
  assert.equal(response.status, 200);
});
