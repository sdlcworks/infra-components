import {
  createServer, request, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse,
} from "node:http";
import { createConnection, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { ServingTarget } from "./bindings.ts";

export const PREVIEW_DELIVERY_PORT = 6770;
export const PREVIEW_APP_HEADER = "x-sdlc-preview-app";
export const PREVIEW_LISTEN_RETRY_MS = 5000;
const LISTEN_HOST = "0.0.0.0";
const PREVIEW_DELIVERY_UNSERVED = "preview-delivery-unserved";
const ABSENT_STATUS = 404;
const ABSENT_BODY = "Nothing is being served at this address.";
const ABSENT_HEADERS = {
  "cache-control": "no-store",
  "content-type": "text/plain; charset=utf-8",
  "content-length": String(Buffer.byteLength(ABSENT_BODY)),
  connection: "close",
};

type TargetOf = (app: string) => Promise<ServingTarget | null>;

function namedApp(req: IncomingMessage): string | null {
  const values = req.headersDistinct[PREVIEW_APP_HEADER];
  return values?.length === 1 && values[0] ? values[0] : null;
}

async function targetFor(req: IncomingMessage, targetOf: TargetOf): Promise<ServingTarget | null> {
  const app = namedApp(req);
  return app === null ? null : targetOf(app);
}

function headerPairs(req: IncomingMessage): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = req.rawHeaders[index]!;
    if (name.toLowerCase() !== PREVIEW_APP_HEADER) pairs.push([name, req.rawHeaders[index + 1]!]);
  }
  return pairs;
}

function answerAbsence(req: IncomingMessage, res: ServerResponse): void {
  if (res.destroyed) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  req.resume();
  res.writeHead(ABSENT_STATUS, ABSENT_HEADERS).end(ABSENT_BODY);
}

function refuseSocket(client: Duplex): void {
  if (client.destroyed) return;
  const lines = Object.entries(ABSENT_HEADERS).map(([name, value]) => `${name}: ${value}`);
  client.resume();
  client.end([`HTTP/1.1 ${ABSENT_STATUS} ${STATUS_CODES[ABSENT_STATUS]}`, ...lines, "", ABSENT_BODY].join("\r\n"));
}

function deliverRequest(req: IncomingMessage, res: ServerResponse, target: ServingTarget): void {
  const upstream = request({
    host: target.host, port: target.port, method: req.method, path: req.url, headers: headerPairs(req).flat(), agent: false,
  });
  upstream.on("error", () => answerAbsence(req, res));
  upstream.once("response", response => {
    response.on("error", () => res.destroy());
    try {
      res.sendDate = false;
      res.writeHead(response.statusCode!, response.statusMessage, response.rawHeaders);
      response.pipe(res);
    } catch {
      answerAbsence(req, res);
    }
  });
  res.once("close", () => upstream.destroy());
  req.pipe(upstream);
}

function deliverUpgrade(req: IncomingMessage, client: Duplex, head: Buffer, target: ServingTarget): void {
  const upstream = createConnection({ host: target.host, port: target.port });
  upstream.on("error", () => {});
  upstream.once("connect", () => {
    const lines = headerPairs(req).map(([name, value]) => `${name}: ${value}`);
    upstream.write([`${req.method} ${req.url} HTTP/${req.httpVersion}`, ...lines, "", ""].join("\r\n"), "latin1");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(client, { end: false });
    client.pipe(upstream);
  });
  upstream.once("close", (failed: boolean) => {
    if (client.destroyed) return;
    if (upstream.bytesRead === 0) refuseSocket(client);
    else if (failed) client.destroy();
    else {
      client.resume();
      client.end();
    }
  });
  client.once("close", () => upstream.destroy());
}

export function createPreviewServer(targetOf: TargetOf): Server {
  const server = createServer((req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    void targetFor(req, targetOf).then(target => {
      if (res.destroyed) return;
      if (target === null) answerAbsence(req, res);
      else deliverRequest(req, res, target);
    }).catch(() => answerAbsence(req, res));
  });
  server.on("upgrade", (req, client, head) => {
    client.on("error", () => client.destroy());
    void targetFor(req, targetOf).then(target => {
      if (client.destroyed) return;
      if (target === null) refuseSocket(client);
      else deliverUpgrade(req, client, head, target);
    }).catch(() => refuseSocket(client));
  });
  return server;
}

export function servePreviews(server: Server, port: number, signal: AbortSignal, report: (reason: string) => void): void {
  const sockets = new Set<Socket>();
  let retry: NodeJS.Timeout | undefined;
  const listen = (): void => {
    if (!server.listening) server.listen(port, LISTEN_HOST);
  };
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("error", () => {
    if (signal.aborted) return;
    report(PREVIEW_DELIVERY_UNSERVED);
    clearTimeout(retry);
    retry = setTimeout(listen, PREVIEW_LISTEN_RETRY_MS);
  });
  signal.addEventListener("abort", () => {
    clearTimeout(retry);
    server.close();
    for (const socket of sockets) socket.destroy();
  }, { once: true });
  listen();
}
