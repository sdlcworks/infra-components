import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import { createConnection, type Socket } from "node:net";
import type { TestContext } from "node:test";
import { loadConfig } from "../src/config.ts";
import { EdgeCredential, PlatformAddressBook } from "../src/addresses.ts";
import { ADDRESS_TTL_MS } from "../src/constants.ts";
import { discover } from "../src/discovery.ts";
import { PlatformOAuth } from "../src/registration.ts";
import type { UpstreamDial } from "../src/proxy.ts";
import { createPublicServer } from "../src/server.ts";
import { listen, send } from "./fixtures.ts";
import { platformEnv, platformFixture, PRINCIPAL, type RunAddressRecord } from "./platform-fixture.ts";

export const APEX_HOST = "broker.example.test";
export const MACHINE_DOMAIN = "machine.example.test";
export const PAIRING = "fake-ade-pairing-only";
export const ALPHA = "a".repeat(32);
export const BETA = "b".repeat(32);
export const GHOST = "c".repeat(32);

type RecordedRequest = { path: string; headers: IncomingHttpHeaders; rawHeaders: string[] };

export async function brokerFixture(t: TestContext, overrides: NodeJS.ProcessEnv = {}, options: { dial?: UpstreamDial } = {}) {
  let now = 0;
  const platform = await platformFixture(t);
  const config = loadConfig(platformEnv(platform, overrides));
  const oauth = await PlatformOAuth.start(config);
  const credential = await EdgeCredential.load(
    config.edgeCredentialFile, config.stateDir, await discover(config.platformOrigin), undefined, () => now,
  );
  const addresses = new PlatformAddressBook(config.platformOrigin, credential, undefined, () => now, config.provisionDomains);
  const adeRequests: RecordedRequest[] = [];
  const upgrades: RecordedRequest[] = [];
  const machineSockets = new Set<Socket>();
  let adeConnections = 0;
  const ade = createServer((req, res) => {
    adeRequests.push({ path: req.url!, headers: req.headers, rawHeaders: req.rawHeaders });
    if (!req.headers.cookie?.split(/;\s*/).includes(`pairing=${PAIRING}`)) {
      res.writeHead(401).end("ade-pairing-required");
      return;
    }
    res.setHeader("connection", "x-hop-response");
    res.setHeader("x-hop-response", "remove");
    res.setHeader("set-cookie", ["__Host-machine-edge=untrusted; Path=/", "pairing=unchanged; Path=/"]);
    if (req.url === "/api/wildcard") res.setHeader("access-control-allow-origin", "*");
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => res.end(body || "ade"));
  });
  ade.on("connection", () => { adeConnections += 1; });
  ade.on("upgrade", (req, socket, head) => {
    const connection = socket as Socket;
    upgrades.push({ path: req.url!, headers: req.headers, rawHeaders: req.rawHeaders });
    machineSockets.add(connection);
    connection.once("close", () => machineSockets.delete(connection));
    connection.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    if (head.length) connection.write(head);
    connection.pipe(connection);
  });
  const adePort = await listen(t, ade);
  const run: RunAddressRecord = {
    edge_name: ALPHA, run_id: "run-alpha", organization_id: "organization-alpha", holder_principal_id: PRINCIPAL,
    private_address: { host: "127.0.0.1", port: adePort },
  };
  platform.addresses.set(ALPHA, run);
  const port = await listen(t, createPublicServer(config, addresses, oauth, () => now, options.dial));

  function place(edgeName: string, patch: Partial<RunAddressRecord> = {}) {
    platform.addresses.set(edgeName, { ...run, edge_name: edgeName, ...patch });
    now += ADDRESS_TTL_MS;
  }

  function vacate(edgeName: string) {
    platform.addresses.delete(edgeName);
    now += ADDRESS_TTL_MS;
  }

  function placePreview(name: string, patch: Partial<RunAddressRecord> = {}) {
    platform.previews.set(name, { ...run, preview_name: name, ...patch });
    now += ADDRESS_TTL_MS;
  }

  function vacatePreview(name: string) {
    platform.previews.delete(name);
    now += ADDRESS_TTL_MS;
  }

  function placeNamed(app: string, name: string, patch: Partial<RunAddressRecord> = {}) {
    const label = `${app}-${name}`;
    platform.labels.set(label, { ...run, named_preview: label, app_name: app, preview_name: name, ...patch });
    now += ADDRESS_TTL_MS;
  }

  function vacateNamed(app: string, name: string) {
    platform.labels.delete(`${app}-${name}`);
    now += ADDRESS_TTL_MS;
  }

  function machine(path: string, options: {
    machineName?: string; cookie?: string; method?: string; headers?: OutgoingHttpHeaders; body?: string;
  } = {}) {
    const { machineName = ALPHA, cookie, method, headers, body } = options;
    return send(port, path, { method, body, headers: {
      host: `${machineName}.${MACHINE_DOMAIN}`, ...(cookie === undefined ? {} : { cookie }), ...headers,
    } });
  }

  function apex(path: string) {
    return send(port, path, { headers: { host: APEX_HOST } });
  }

  async function begin(machineName = ALPHA, path = "/") {
    const start = await machine(path, { machineName });
    assert.equal(start.status, 302);
    const authorize = new URL(start.headers.location!);
    assert.equal(authorize.origin, platform.origin);
    return authorize;
  }

  async function callback(authorization: URL) {
    const params = new URLSearchParams({ state: authorization.searchParams.get("state")!, code: "approved" });
    return apex(`/_broker/callback?${params}`);
  }

  async function handoff(authorization: URL) {
    const completed = await callback(authorization);
    assert.equal(completed.status, 302);
    const url = new URL(completed.headers.location!);
    assert.equal(url.protocol, "https:");
    assert.equal(url.pathname, "/_broker/session");
    return url;
  }

  async function signIn(machineName = ALPHA) {
    const url = await handoff(await begin(machineName));
    assert.equal(url.hostname, `${machineName}.${MACHINE_DOMAIN}`);
    const result = await machine(url.pathname + url.search, { machineName });
    assert.equal(result.status, 302);
    assert.equal(result.headers.location, "/#");
    const setCookie = result.headers["set-cookie"]?.[0];
    assert.match(setCookie ?? "", /^__Host-machine-edge=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
    const cookie = setCookie!.split(";")[0];
    return {
      cookie,
      paired: cookie + `; pairing=${PAIRING}`,
      id: cookie.slice(cookie.indexOf("=") + 1),
      ticket: url.searchParams.get("ticket")!,
    };
  }

  return {
    oauth, now: () => now, config, platform, addresses, run, adePort, place, vacate, placePreview, vacatePreview,
    placeNamed, vacateNamed, port, machine, apex, begin, callback, handoff, signIn, adeRequests, upgrades, machineSockets, adeConnections: () => adeConnections,
    advance: (seconds: number) => { now += seconds * 1000; },
  };
}

export async function openUpgrade(
  t: TestContext, port: number,
  { machineName = ALPHA, cookie, extra = [], head = "", path = "/events" }: {
    machineName?: string; cookie?: string; extra?: string[]; head?: string; path?: string;
  } = {},
) {
  const socket = createConnection(port, "127.0.0.1");
  t.after(() => { socket.destroy(); });
  await once(socket, "connect");
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (data: string) => { buffer += data; });
  socket.write([
    `GET ${path} HTTP/1.1`,
    `Host: ${machineName}.${MACHINE_DOMAIN}`,
    "Connection: Upgrade, x-hop-request",
    "Upgrade: websocket",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version: 13",
    "X-Hop-Request: remove",
    ...(cookie ? [`Cookie: ${cookie}`] : []),
    ...extra,
    "",
    head,
  ].join("\r\n"));

  async function readUntil(needle: string): Promise<string> {
    while (!buffer.includes(needle) && !socket.destroyed && !socket.readableEnded) {
      await new Promise<void>((resolve) => {
        function ready() {
          socket.off("data", ready);
          socket.off("close", ready);
          socket.off("end", ready);
          resolve();
        }
        socket.on("data", ready);
        socket.on("close", ready);
        socket.on("end", ready);
      });
    }
    assert.ok(buffer.includes(needle), `Expected ${needle} in ${buffer}`);
    return buffer;
  }

  return { socket, readUntil };
}
