import { request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { createConnection, type Socket } from "node:net";
import { connect, type ConnectionOptions, type TLSSocket } from "node:tls";
import type { Duplex } from "node:stream";
import {
  EDGE_SESSION_COOKIE, PREVIEW_APP_HEADER, UPGRADE_IDLE_TIMEOUT_SECONDS, UPSTREAM_CONNECT_TIMEOUT_MILLISECONDS,
} from "./constants.ts";

const HOP_HEADERS = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade",
];

export type UpstreamTarget = { scheme: "http" | "https"; host: string; port: number };
export type UpstreamDial = (options: ConnectionOptions) => TLSSocket;
const UPSTREAM_ALPN = ["http/1.1"];
export type ForwardedRequest = {
  host: string;
  protocol: "http" | "https";
  isCredential: (value: string) => boolean;
  allowOrigin?: string;
  previewApp?: string;
};

function endToEnd(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const excluded = new Set([...HOP_HEADERS, ...(headers.connection ?? "").toLowerCase().split(",").map((name) => name.trim())]);
  const retained: OutgoingHttpHeaders = Object.create(null);
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !excluded.has(name)) retained[name] = value;
  }
  return retained;
}

function cookieName(cookie: string): string {
  return cookie.split("=", 1)[0].trim();
}

function cookieValue(cookie: string): string {
  const separator = cookie.indexOf("=");
  return separator < 0 ? "" : cookie.slice(separator + 1).trim().replace(/^"(.*)"$/, "$1");
}

function dialTls(target: UpstreamTarget, dial: UpstreamDial): TLSSocket {
  return dial({ host: target.host, port: target.port, servername: target.host, ALPNProtocols: UPSTREAM_ALPN });
}

function upstreamHeaders(req: IncomingMessage, forward: ForwardedRequest, target: UpstreamTarget): OutgoingHttpHeaders {
  const headers = endToEnd(req.headers);
  delete headers.host;
  const cookieHeader = headers.cookie;
  delete headers.cookie;
  for (const [name, values] of Object.entries(headers)) {
    if (
      name === "forwarded" || name === PREVIEW_APP_HEADER || name.startsWith("x-forwarded-")
      || [values].flat().some((value) => typeof value === "string"
        && forward.isCredential(value.trim().replace(/^Bearer\s+/i, "")))
    ) {
      delete headers[name];
    }
  }
  const cookies = typeof cookieHeader === "string" && cookieHeader.split(";").map((cookie) => cookie.trim()).filter(
    (cookie) => cookie && cookieName(cookie) !== EDGE_SESSION_COOKIE && !forward.isCredential(cookieValue(cookie)),
  );
  if (cookies && cookies.length) headers.cookie = cookies.join("; ");
  headers.host = target.scheme === "https" ? target.host : forward.host;
  if (req.socket.remoteAddress) headers["x-forwarded-for"] = req.socket.remoteAddress;
  headers["x-forwarded-proto"] = forward.protocol;
  headers["x-forwarded-host"] = forward.host;
  if (forward.previewApp !== undefined) headers[PREVIEW_APP_HEADER] = forward.previewApp;
  return headers;
}

export function forwardHttp(
  req: IncomingMessage, res: ServerResponse, target: UpstreamTarget, forward: ForwardedRequest, onFailure: () => void,
  dial: UpstreamDial = connect,
): void {
  const upstream = request({
    host: target.host, port: target.port, method: req.method, path: req.url,
    headers: upstreamHeaders(req, forward, target),
    ...(target.scheme === "https" ? { createConnection: () => dialTls(target, dial) } : { agent: false }),
  }, (response) => {
    response.once("error", () => res.destroy());
    const headers = endToEnd(response.headers);
    if (Array.isArray(headers["set-cookie"])) {
      headers["set-cookie"] = headers["set-cookie"].filter((cookie) => cookieName(cookie) !== EDGE_SESSION_COOKIE);
    }
    if (forward.allowOrigin) {
      headers["access-control-allow-origin"] = forward.allowOrigin;
      headers.vary = "Origin";
    }
    res.writeHead(response.statusCode ?? 502, headers);
    response.pipe(res);
  });
  const timeout = setTimeout(() => upstream.destroy(new Error("upstream-connect-timeout")), UPSTREAM_CONNECT_TIMEOUT_MILLISECONDS);
  upstream.once("socket", (socket) => {
    if (socket.connecting) socket.once(target.scheme === "https" ? "secureConnect" : "connect", () => clearTimeout(timeout));
    else clearTimeout(timeout);
  });
  upstream.once("close", () => clearTimeout(timeout));
  upstream.once("error", () => {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else onFailure();
  });
  req.once("error", () => upstream.destroy());
  res.once("close", () => upstream.destroy());
  req.pipe(upstream);
}

export function forwardUpgrade(
  req: IncomingMessage, client: Duplex, head: Buffer, target: UpstreamTarget, forward: ForwardedRequest, onFailure: () => void,
  dial: UpstreamDial = connect,
): void {
  const upstream: Socket = target.scheme === "https"
    ? dialTls(target, dial) : createConnection({ host: target.host, port: target.port });
  let connected = false;
  upstream.setTimeout(UPSTREAM_CONNECT_TIMEOUT_MILLISECONDS);
  upstream.on("timeout", () => upstream.destroy(new Error("upstream-timeout")));
  upstream.on("error", () => {});
  upstream.once("close", () => {
    if (client.destroyed) return;
    if (connected) client.destroy();
    else onFailure();
  });
  client.once("close", () => upstream.destroy());
  upstream.once(target.scheme === "https" ? "secureConnect" : "connect", () => {
    connected = true;
    upstream.setTimeout(UPGRADE_IDLE_TIMEOUT_SECONDS * 1000);
    const headers = upstreamHeaders(req, forward, target);
    headers.connection = "Upgrade";
    headers.upgrade = "websocket";
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (const [name, values] of Object.entries(headers)) {
      for (const value of [values].flat()) lines.push(`${name}: ${value}`);
    }
    upstream.write(lines.join("\r\n") + "\r\n\r\n", "latin1");
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
}
