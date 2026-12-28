// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { createConnection, createServer as createSocketServer, type AddressInfo, type Server as SocketServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { test, type TestContext } from "node:test";
import type { ServingTarget } from "./bindings.ts";
import { createPreviewServer, PREVIEW_APP_HEADER, PREVIEW_LISTEN_RETRY_MS, servePreviews } from "./delivery.ts";

const ABSENCE = "Nothing is being served at this address.";
const NAMED = { [PREVIEW_APP_HEADER]: "web" };

async function listen(t: TestContext, server: SocketServer, host = "127.0.0.1"): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, host);
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => { server.close(() => resolve()); });
  });
  return (server.address() as AddressInfo).port;
}

async function delivery(t: TestContext, development: SocketServer) {
  const target: ServingTarget = { host: "127.0.0.1", port: await listen(t, development) };
  const port = await listen(t, createPreviewServer(async app => app === "web" ? target : null));
  return { port, target };
}

type Ask = { method?: string; path?: string; headers?: Record<string, string | string[]>; body?: string };

async function open(port: number, { method, path = "/", headers = NAMED, body }: Ask = {}): Promise<IncomingMessage> {
  const outgoing = request({ host: "127.0.0.1", port, method, path, headers, agent: false });
  outgoing.end(body);
  const [response] = await once(outgoing, "response") as [IncomingMessage];
  outgoing.on("error", () => {});
  return response;
}

async function ask(port: number, options: Ask = {}) {
  const response = await open(port, options);
  let body = "";
  for await (const chunk of response) body += chunk;
  return { status: response.statusCode, headers: response.headers, body };
}

async function upgrade(t: TestContext, port: number, marker = `${PREVIEW_APP_HEADER}: web\r\n`) {
  const socket = createConnection(port, "127.0.0.1");
  t.after(() => { socket.destroy(); });
  socket.on("error", () => {});
  socket.setEncoding("utf8");
  let received = "";
  socket.on("data", (chunk: string) => { received += chunk; });
  socket.write(`GET /hmr HTTP/1.1\r\nHost: web-calm-otter.edge.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${marker}\r\nearly`);
  const readUntil = async (needle: string) => {
    while (!received.includes(needle)) {
      assert.ok(!socket.readableEnded && !socket.destroyed, `expected ${needle} in ${received}`);
      await Promise.race([once(socket, "data"), once(socket, "end"), once(socket, "close")]);
    }
    return received;
  };
  return { socket, readUntil };
}

function echoing(server: Server, seen: IncomingMessage[] = [], joined: Duplex[] = []): Server {
  return server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    seen.push(req);
    joined.push(socket);
    socket.on("error", () => {});
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nserver-speaks");
    socket.write(head);
    socket.pipe(socket);
  });
}

test("a named ask is answered by its server, byte for byte", async t => {
  const seen: Array<{ method?: string; path?: string; headers: IncomingMessage["headers"]; body: string }> = [];
  const { port } = await delivery(t, createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, path: req.url, headers: req.headers, body });
    res.writeHead(201, "Made", { "set-cookie": ["a=1; Path=/", "b=2; HttpOnly"], "x-app": "yes" }).end("answer");
  }));
  const headers = {
    ...NAMED, host: "web-calm-otter.edge.test", cookie: "theme=dark; pairing=x", authorization: "Bearer app-token",
    "x-forwarded-host": "web-calm-otter.edge.test", "content-length": "9",
  };
  const response = await ask(port, { method: "POST", path: "/a%20b?c=1&c=2", headers, body: "name=\u00e9\r\n" });
  const [request] = seen;
  assert.equal(request?.method, "POST");
  assert.equal(request?.path, "/a%20b?c=1&c=2");
  assert.equal(request?.body, "name=\u00e9\r\n");
  for (const name of ["host", "cookie", "authorization", "x-forwarded-host"] as const) {
    assert.equal(request?.headers[name], headers[name], name);
  }
  assert.equal(request?.headers[PREVIEW_APP_HEADER], undefined);
  assert.equal(response.status, 201);
  assert.deepEqual(response.headers["set-cookie"], ["a=1; Path=/", "b=2; HttpOnly"]);
  assert.equal(response.headers["x-app"], "yes");
  assert.equal(response.body, "answer");
});

test("a response is passed on as it is written", { timeout: 5000 }, async t => {
  let finish = () => {};
  const { port } = await delivery(t, createServer((_req, res) => {
    res.write("first");
    finish = () => { res.end("second"); };
  }));
  const response = await open(port);
  response.setEncoding("utf8");
  assert.deepEqual(await once(response, "data"), ["first"]);
  const second = once(response, "data");
  finish();
  assert.deepEqual(await second, ["second"]);
});

test("a named socket is joined both ways", { timeout: 5000 }, async t => {
  const seen: IncomingMessage[] = [];
  const { port } = await delivery(t, echoing(createServer(), seen));
  const { socket, readUntil } = await upgrade(t, port);
  assert.match(await readUntil("server-speaksearly"), /^HTTP\/1\.1 101 /);
  socket.write("client-speaks");
  await readUntil("client-speaks");
  assert.equal(seen[0]?.url, "/hmr");
  assert.equal(seen[0]?.headers.host, "web-calm-otter.edge.test");
  assert.equal(seen[0]?.headers[PREVIEW_APP_HEADER], undefined);
});

test("an ask that names nothing is absence", { timeout: 5000 }, async t => {
  let reached = 0;
  const { port } = await delivery(t, echoing(createServer((_req, res) => { reached += 1; res.end(); })));
  const unnamed: Array<Record<string, string | string[]>> = [
    {}, { [PREVIEW_APP_HEADER]: "" }, { [PREVIEW_APP_HEADER]: ["web", "web"] }, { [PREVIEW_APP_HEADER]: "api" },
  ];
  for (const headers of unnamed) {
    const response = await ask(port, { headers });
    assert.equal(response.status, 404, JSON.stringify(headers));
    assert.equal(response.body, ABSENCE);
    assert.equal(response.headers.location, undefined);
  }
  for (const marker of ["", `${PREVIEW_APP_HEADER}: api\r\n`]) {
    const { readUntil } = await upgrade(t, port, marker);
    assert.match(await readUntil(ABSENCE), /^HTTP\/1\.1 404 Not Found\r\n/);
  }
  assert.equal(reached, 0);
});

test("a bound server that does not answer is absence", { timeout: 5000 }, async t => {
  const development = createServer();
  const { port } = await delivery(t, development);
  await new Promise<void>(resolve => { development.close(() => resolve()); });
  const response = await ask(port, { method: "POST", body: "unread" });
  assert.equal(response.status, 404);
  assert.equal(response.body, ABSENCE);
  const { readUntil } = await upgrade(t, port);
  assert.match(await readUntil(ABSENCE), /^HTTP\/1\.1 404 Not Found\r\n/);
});

test("a server that hangs up without a word is absence", { timeout: 5000 }, async t => {
  const { port } = await delivery(t, createSocketServer(socket => { socket.once("data", () => socket.end()); }));
  assert.equal((await ask(port)).status, 404);
  const { readUntil } = await upgrade(t, port);
  assert.match(await readUntil(ABSENCE), /^HTTP\/1\.1 404 Not Found\r\n/);
});

test("a visitor who leaves mid-response does not disturb the next one", { timeout: 5000 }, async t => {
  const joined: Duplex[] = [];
  let upstreamLeft: Promise<unknown> = Promise.resolve();
  const { port } = await delivery(t, echoing(createServer((req, res) => {
    if (req.url === "/held") {
      upstreamLeft = once(res, "close");
      res.write("held");
    } else if (req.url === "/reset") {
      res.write("part", () => { (res.socket as Socket).resetAndDestroy(); });
    } else {
      res.end("whole");
    }
  }), [], joined));
  const held = await open(port, { path: "/held" });
  held.on("error", () => {});
  await once(held, "data");
  held.destroy();
  await upstreamLeft;

  const { socket, readUntil } = await upgrade(t, port);
  await readUntil("server-speaks");
  const socketLeft = once(joined[0]!, "close");
  socket.resetAndDestroy();
  await socketLeft;

  await assert.rejects(ask(port, { path: "/reset" }));
  const next = await ask(port);
  assert.equal(next.status, 200);
  assert.equal(next.body, "whole");
});

test("the listener retries until its port is free, and closes with the machine", { timeout: 5000 }, async t => {
  const development = echoing(createServer((_req, res) => { res.end("web"); }));
  const target: ServingTarget = { host: "127.0.0.1", port: await listen(t, development) };
  const occupant = createSocketServer();
  const port = await listen(t, occupant, "0.0.0.0");
  const server = createPreviewServer(async () => target);
  const machine = new AbortController();
  t.after(() => machine.abort());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reported = await new Promise<string>(resolve => { servePreviews(server, port, machine.signal, resolve); });
  assert.equal(reported, "preview-delivery-unserved");
  await new Promise<void>(resolve => { occupant.close(() => resolve()); });
  const listening = once(server, "listening");
  t.mock.timers.tick(PREVIEW_LISTEN_RETRY_MS);
  await listening;
  t.mock.timers.reset();
  assert.equal((await ask(port)).body, "web");
  const { socket, readUntil } = await upgrade(t, port);
  await readUntil("server-speaks");
  const closed = Promise.all([once(server, "close"), once(socket, "close")]);
  machine.abort();
  await closed;
});
