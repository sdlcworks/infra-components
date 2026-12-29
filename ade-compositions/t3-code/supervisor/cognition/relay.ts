import { createServer, request as requestHttp, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as requestHttps } from "node:https";
import type { AddressInfo } from "node:net";
import type { CognitionLease, LeaseStanding } from "./lease.ts";

export const RELAY_HOST = "127.0.0.1";
export const PROVIDER_ORIGIN = "https://openrouter.ai";
export const PROVIDER_API_PATH = "/api/v1";
const UNAUTHORIZED = 401;
const UNAVAILABLE = 503;
const REPLAYS = 1;
const CONNECTION_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
]);
const REWRITTEN_HEADERS = new Set(["host", "authorization", "content-length", "expect"]);
const WAKE_AFRESH = "On the machine's page, choose \"Sleep now\", then \"Wake\".";

export const RENEWING_MESSAGE = "This machine's model access lapsed and is being renewed — retrying in a moment.";
const LAPSE_CAUSES: Record<string, string> = {
  "provided_cognition_exhausted": "your organization has used all of its included model access.",
  "cognition-source-absent": "the platform has no model access to give this machine right now. It keeps trying.",
  "cognition_provider_unreachable": "the platform could not reach the model provider. It keeps trying.",
  "cognition_provider_unsupported": "the platform no longer provides access to this model provider.",
  "cognition-not-provided": "it runs on a person's own model access, which only that person can renew.",
  "cognition-lease-not-yet-renewable": `the platform will not renew it yet. ${WAKE_AFRESH}`,
  "cognition-lease-run-not-standing": `the platform no longer counts this machine as running. ${WAKE_AFRESH}`,
  "pairing-not-machine-session": `the platform does not recognize this machine's session. ${WAKE_AFRESH}`,
  "machine-session-ended": `this machine's session with the platform ended. ${WAKE_AFRESH}`,
  "platform-unavailable": "the platform could not be reached. The machine keeps trying.",
};

export function lapsedMessage(reason: string): string {
  return "This machine's model access lapsed and could not be renewed: " + (LAPSE_CAUSES[reason] ?? `the platform refused (${reason}).`);
}

type Lease = Pick<CognitionLease, "token" | "refused" | "honoured" | "standing">;
export type RelayConnection = { baseUrl: string; standIn: string };

function forwardedHeaders(req: IncomingMessage, authorization: string | undefined, length: number): string[] {
  const headers: string[] = [];
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = req.rawHeaders[index]!.toLowerCase();
    if (!CONNECTION_HEADERS.has(name) && !REWRITTEN_HEADERS.has(name)) headers.push(req.rawHeaders[index]!, req.rawHeaders[index + 1]!);
  }
  if (authorization !== undefined) headers.push("authorization", authorization);
  if (length > 0 || req.headers["content-length"] !== undefined) headers.push("content-length", String(length));
  return headers;
}

function answeredHeaders(response: IncomingMessage): string[] {
  return response.rawHeaders.filter((_, index) => !CONNECTION_HEADERS.has(response.rawHeaders[index - index % 2]!.toLowerCase()));
}

function ask(origin: URL, req: IncomingMessage, res: ServerResponse, body: Buffer, authorization: string | undefined): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const send = origin.protocol === "https:" ? requestHttps : requestHttp;
    const upstream = send(new URL(req.url!, origin), {
      method: req.method, headers: ["host", origin.host, ...forwardedHeaders(req, authorization, body.length)], agent: false,
    });
    const abandon = (): void => { upstream.destroy(); };
    res.once("close", abandon);
    upstream.once("close", () => res.off("close", abandon));
    upstream.on("error", reject);
    upstream.once("response", resolve);
    upstream.end(body);
  });
}

function pass(response: IncomingMessage, res: ServerResponse): void {
  response.on("error", () => res.destroy());
  res.sendDate = false;
  res.writeHead(response.statusCode!, response.statusMessage, answeredHeaders(response));
  response.pipe(res);
}

function answerLapse(res: ServerResponse, standing: LeaseStanding | null): void {
  const lapsed = standing?.standing === "lapsed";
  const code = lapsed ? UNAUTHORIZED : UNAVAILABLE;
  const message = lapsed ? lapsedMessage(standing.reason) : RENEWING_MESSAGE;
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ error: { message, code } }));
}

async function relay(req: IncomingMessage, res: ServerResponse, origin: URL, standIn: string, lease: Lease): Promise<void> {
  if (!req.url?.startsWith(PROVIDER_API_PATH + "/")) {
    req.resume();
    res.writeHead(404).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  let token = req.headers.authorization === "Bearer " + standIn ? lease.token() : null;
  if (token === null) {
    pass(await ask(origin, req, res, body, req.headers.authorization), res);
    return;
  }
  for (let replays = 0; ; replays += 1) {
    const response = await ask(origin, req, res, body, "Bearer " + token);
    if (response.statusCode !== UNAUTHORIZED) {
      if (response.statusCode! < 300) lease.honoured(token);
      pass(response, res);
      return;
    }
    response.on("error", () => {});
    response.resume();
    const renewed = await lease.refused(token);
    if (res.destroyed) return;
    if (renewed === null || replays === REPLAYS) {
      answerLapse(res, lease.standing());
      return;
    }
    token = renewed;
  }
}

export function createCognitionRelay(standIn: string, lease: Lease, origin = PROVIDER_ORIGIN): Server {
  const upstream = new URL(origin);
  return createServer((req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    void relay(req, res, upstream, standIn, lease).catch(() => res.destroy());
  });
}

export async function serveCognitionRelay(server: Server, standIn: string, signal: AbortSignal): Promise<RelayConnection> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, RELAY_HOST, () => { server.off("error", reject); resolve(); });
  });
  signal.addEventListener("abort", () => { server.close(); server.closeAllConnections(); }, { once: true });
  return { baseUrl: `http://${RELAY_HOST}:${(server.address() as AddressInfo).port}${PROVIDER_API_PATH}`, standIn };
}
