import { request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import { EDGE_SESSION_COOKIE, UPGRADE_IDLE_TIMEOUT_SECONDS, UPSTREAM_CONNECT_TIMEOUT_MILLISECONDS } from "./constants.ts";

const HOP_HEADERS = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade",
];

export type PrivateTarget = { host: string; port: number };
export type ForwardedRequest = {
  host: string;
  protocol: "http" | "https";
  isCredential: (value: string) => boolean;
  allowOrigin?: string;
  frameAncestor?: string;
};

function frameAncestors(policies: string[], ancestor: string): string[] | undefined {
  let found = false;
  const rewritten = policies.map((value) => value.split(",").map((policy) => policy.split(";").map((directive) => {
    const name = /^\s*frame-ancestors(?=\s|$)/i.exec(directive);
    if (!name) return directive;
    found = true;
    return `${name[0]} ${ancestor}`;
  }).join(";")).join(","));
  if (found) return rewritten;
}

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

function upstreamHeaders(req: IncomingMessage, forward: ForwardedRequest): OutgoingHttpHeaders {
  const headers = endToEnd(req.headers);
  delete headers.host;
  const cookieHeader = headers.cookie;
  delete headers.cookie;
  for (const [name, values] of Object.entries(headers)) {
    if (
      name === "forwarded" || name.startsWith("x-forwarded-")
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
  headers.host = forward.host;
  if (req.socket.remoteAddress) headers["x-forwarded-for"] = req.socket.remoteAddress;
  headers["x-forwarded-proto"] = forward.protocol;
  headers["x-forwarded-host"] = forward.host;
  return headers;
}

export function forwardHttp(
  req: IncomingMessage, res: ServerResponse, target: PrivateTarget, forward: ForwardedRequest, onFailure: () => void,
): void {
  const upstream = request({
    ...target, method: req.method, path: req.url,
    headers: upstreamHeaders(req, forward), agent: false,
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
    const policies = response.headersDistinct["content-security-policy"];
    const framed = forward.frameAncestor && headers["content-security-policy"] !== undefined && policies
      ? frameAncestors(policies, forward.frameAncestor) : undefined;
    if (framed) {
      headers["content-security-policy"] = framed;
      delete headers["x-frame-options"];
    }
    res.writeHead(response.statusCode ?? 502, headers);
    response.pipe(res);
  });
  const timeout = setTimeout(() => upstream.destroy(new Error("upstream-connect-timeout")), UPSTREAM_CONNECT_TIMEOUT_MILLISECONDS);
  upstream.once("socket", (socket) => {
    if (socket.connecting) socket.once("connect", () => clearTimeout(timeout));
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
  req: IncomingMessage, client: Duplex, head: Buffer, target: PrivateTarget, forward: ForwardedRequest, onFailure: () => void,
): void {
  const upstream = createConnection(target);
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
  upstream.once("connect", () => {
    connected = true;
    upstream.setTimeout(UPGRADE_IDLE_TIMEOUT_SECONDS * 1000);
    const headers = upstreamHeaders(req, forward);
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
