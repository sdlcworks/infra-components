import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, STATUS_CODES, type IncomingMessage, type OutgoingHttpHeaders, type Server } from "node:http";
import type { BrokerConfig } from "./config.ts";
import {
  ADE_PAIR_PATH, ADE_SOCKET_PATH, ADE_SOCKET_TICKET_PARAM, ADE_TICKETED_HUB_PREFIXES, ADE_TOKEN_PATH, BEARER_TOKEN_PATTERN,
  CREDENTIALED_PREFLIGHT_MAX_AGE_SECONDS, ADMISSION_INTENT_PATTERN, ADMISSION_OPERATIONS, BROKER_ADMISSION_PATH, BROKER_ADMIT_PATH,
  BROKER_CALLBACK_PATH, BROKER_HANDOFF_PATH, BROKER_PREVIEW_ADMISSION_PATH, CALLBACK_RELAY_PATH, CONSOLE_ADMISSION_FRAGMENT,
  CONSOLE_PAIRING_RESTART_FRAGMENT, MACHINE_NAME_PATTERN, MAX_ADMISSION_REQUEST_BYTES, OAUTH_STATE_BYTES,
  PREVIEW_ADMISSION_TTL_SECONDS,
} from "./constants.ts";
import { admitsPrincipal, type MachineRegistry, type MachineRegistration } from "./machines.ts";
import { GrantEnded, PlatformUnavailable } from "./oauth.ts";
import { createPkce, randomToken } from "./pkce.ts";
import { resolvePrincipal } from "./principal.ts";
import { forwardHttp, forwardUpgrade, type ForwardedRequest, type PrivateTarget } from "./proxy.ts";
import type { PlatformOAuth } from "./registration.ts";
import {
  AdmissionCodes, EdgeSessions, HandoffTickets, OAuthTransactions, sessionCookie, sessionIdFromCookie, type EdgeSession,
} from "./sessions.ts";

type Reply = {
  status: number; body?: string; location?: string; cookie?: string; json?: boolean; allowOrigin?: string;
  allowCredentials?: true; preflight?: { method: string; headers: string };
};
type Decision = Reply | { session?: EdgeSession; target: PrivateTarget; forward: ForwardedRequest; conveyance: Reply };

const NOT_FOUND: Reply = { status: 404, body: "This machine is unavailable." };
const EXPIRED: Reply = { status: 400, body: "This sign-in link has expired. Return to your machine and try again." };
const WRONG_MEMBER: Reply = { status: 403, body: "This machine belongs to another member." };
const UNAVAILABLE: Reply = { status: 503, body: "The platform sign-in service is unavailable. Return to your machine and try again." };
const UNAUTHORIZED: Reply = { status: 401 };

function redirect(location: string, cookie?: string): Reply {
  return { status: 302, location: location.includes("#") ? location : location + "#", cookie };
}

function headers(reply: Reply): OutgoingHttpHeaders {
  return {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-type": reply.json ? "application/json" : "text/plain; charset=utf-8",
    ...(reply.location ? { location: reply.location } : {}),
    ...(reply.cookie ? { "set-cookie": reply.cookie } : {}),
    ...(reply.allowOrigin ? { "access-control-allow-origin": reply.allowOrigin, vary: "Origin" } : {}),
    ...(reply.allowCredentials ? { "access-control-allow-credentials": "true" } : {}),
    ...(reply.preflight ? {
      "access-control-allow-methods": reply.preflight.method,
      "access-control-allow-headers": reply.preflight.headers,
      "access-control-max-age": String(CREDENTIALED_PREFLIGHT_MAX_AGE_SECONDS),
    } : {}),
  };
}

function intentDigest(intent: string): string {
  return createHash("sha256").update(intent).digest("base64url");
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  const type = singleHeader(req, "content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_ADMISSION_REQUEST_BYTES) return;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function singleHeader(req: IncomingMessage, name: string): string | undefined {
  const values = req.headersDistinct[name];
  if (values?.length === 1) return values[0];
}

function requestOrigin(config: BrokerConfig, req: IncomingMessage): { host: string; hostname: string; protocol: "http" | "https" } | undefined {
  const trusted = config.isTrustedFront(req.socket.remoteAddress);
  const given = trusted && req.headersDistinct["x-forwarded-host"]
    ? singleHeader(req, "x-forwarded-host")
    : singleHeader(req, "host");
  if (!given || !/^[a-z0-9.-]+(?::\d+)?$/i.test(given)) return;
  const url = URL.parse(`https://${given}`);
  if (!url) return;
  const protocol = trusted && singleHeader(req, "x-forwarded-proto") === "https" ? "https" : "http";
  return { host: url.host, hostname: url.hostname, protocol };
}

function requestPath(req: IncomingMessage): { path: string; query: URLSearchParams; raw: string } | undefined {
  const raw = req.url;
  if (!raw || !raw.startsWith("/") || raw.includes("#")) return;
  const separator = raw.indexOf("?");
  if (separator === -1) return { path: raw, query: new URLSearchParams(), raw };
  return { path: raw.slice(0, separator), query: new URLSearchParams(raw.slice(separator + 1)), raw };
}

function uniqueParam(query: URLSearchParams, name: string): string | undefined {
  const values = query.getAll(name);
  if (values.length === 1 && values[0]) return values[0];
}

function bearerToken(req: IncomingMessage): string | undefined {
  const values = req.headersDistinct.authorization;
  const token = values?.length === 1 ? /^Bearer +(\S+)$/i.exec(values[0]!)?.[1] : undefined;
  return token !== undefined && BEARER_TOKEN_PATTERN.test(token) ? token : undefined;
}

function bearing(req: IncomingMessage): boolean {
  return bearerToken(req) !== undefined;
}

function ticketed(path: string, query: URLSearchParams): boolean {
  const tickets = query.getAll(ADE_SOCKET_TICKET_PARAM);
  return tickets.length === 1 && Boolean(tickets[0]) && ADE_TICKETED_HUB_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function credentialed(req: IncomingMessage, path: string, query: URLSearchParams, upgrade: boolean): boolean {
  if (upgrade) {
    const tickets = query.getAll(ADE_SOCKET_TICKET_PARAM);
    return req.method === "GET"
      && ((path === ADE_SOCKET_PATH && tickets.length === 1 && Boolean(tickets[0])) || ticketed(path, query));
  }
  if (path === CALLBACK_RELAY_PATH) return false;
  return (req.method === "POST" && path === ADE_TOKEN_PATH && !query.size) || bearing(req)
    || ((req.method === "GET" || req.method === "POST") && ticketed(path, query));
}

const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/;
const PREFLIGHT_HEADER_LIMIT = 32;
const PREFLIGHT_BASE_HEADERS = ["authorization", "content-type"];

function preflightMethod(req: IncomingMessage, path: string): { method: string; headers: string } | undefined {
  const method = singleHeader(req, "access-control-request-method");
  if (!method || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method) || path === CALLBACK_RELAY_PATH) return;
  const requested = (singleHeader(req, "access-control-request-headers") ?? "").toLowerCase().split(",")
    .map((name) => name.trim()).filter(Boolean);
  if (!requested.includes("authorization") && !(path === ADE_TOKEN_PATH && method === "POST")) return;
  if (requested.length > PREFLIGHT_HEADER_LIMIT || !requested.every((name) => HEADER_NAME_PATTERN.test(name))) return;
  const extra = requested.filter((name) => !PREFLIGHT_BASE_HEADERS.includes(name));
  return { method, headers: [...PREFLIGHT_BASE_HEADERS, ...new Set(extra)].join(", ") };
}

function targetFor(address: NonNullable<MachineRegistration["private"]>, path: string): PrivateTarget {
  const { host, adePort, relayPort } = address;
  return { host, port: path === CALLBACK_RELAY_PATH ? relayPort : adePort };
}

const PREVIEW_HOST_PATTERN = /^([1-9][0-9]{3,4})-([a-z0-9][a-z0-9-]*)$/;

function previewOf(label: string): { port: number; machineName: string } | undefined {
  const match = PREVIEW_HOST_PATTERN.exec(label);
  if (!match) return;
  const port = Number(match[1]);
  if (port < 1024 || port > 65535 || !MACHINE_NAME_PATTERN.test(match[2]!)) return;
  return { port, machineName: match[2]! };
}

export function createPublicServer(
  config: BrokerConfig, machines: MachineRegistry, oauth: PlatformOAuth, now: () => number = Date.now,
): Server {
  const transactions = new OAuthTransactions();
  const handoffs = new HandoffTickets();
  const admissions = new AdmissionCodes();
  const sessions = new EdgeSessions((id, token) => oauth.refresh(id, token), now);
  const apex = new URL(config.apexOrigin);
  const suffix = `.${config.machineDomain}`;

  const consoleReturn = `${config.consoleOrigin}/`;

  function signIn(machineName: string, returnPath: string, composed = false): Reply {
    const state = randomToken(OAUTH_STATE_BYTES);
    const { verifier, challenge } = createPkce();
    const authorization = oauth.authorize(state, challenge);
    const path = composed || /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\/?$/.test(returnPath) ? returnPath : "/";
    transactions.start(state, { machineName, returnPath: path, verifier, clientId: authorization.clientId }, now());
    return redirect(authorization.url);
  }

  async function finishSignIn(query: URLSearchParams): Promise<Reply> {
    const state = uniqueParam(query, "state");
    const transaction = state && transactions.consume(state, now());
    const code = uniqueParam(query, "code");
    if (!transaction || !code || query.has("error")) return EXPIRED;
    try {
      const requestedAt = now();
      const tokens = await oauth.exchange(transaction.clientId, code, transaction.verifier);
      const { principalId } = await resolvePrincipal(config.platformOrigin, tokens.accessToken);
      const session = sessions.create({
        machineName: transaction.machineName, principalId, clientId: transaction.clientId, tokens, requestedAt,
      });
      const ticket = handoffs.issue(session, transaction.returnPath, now());
      return redirect(`https://${session.machineName}${suffix}${BROKER_HANDOFF_PATH}?ticket=${ticket}`);
    } catch (error) {
      return error instanceof PlatformUnavailable ? UNAVAILABLE : EXPIRED;
    }
  }

  function admissionRequest(query: URLSearchParams): { operation: string; intent: string } | undefined {
    const operation = uniqueParam(query, "operation");
    const intent = uniqueParam(query, "intent");
    if ([...query.keys()].length !== 2 || !operation || !intent) return;
    if (!ADMISSION_OPERATIONS.some((known) => known === operation) || !ADMISSION_INTENT_PATTERN.test(intent)) return;
    return { operation, intent };
  }

  async function admit(req: IncomingMessage, label: string, query: URLSearchParams): Promise<Reply> {
    const request = admissionRequest(query);
    if (!request) return EXPIRED;
    const session = sessions.get(sessionIdFromCookie(req.headers.cookie), label);
    const admitted = session && await sessions.renewIfDue(session, now());
    const registration = machines.get(label);
    if (!registration) return NOT_FOUND;
    if (registration.standing === "retired" && (!admitted || !admitsPrincipal(registration, session.principalId))) {
      return NOT_FOUND;
    }
    if (!admitted) {
      const params = new URLSearchParams({ operation: request.operation, intent: request.intent });
      return signIn(label, `${BROKER_ADMIT_PATH}?${params}`, true);
    }
    if (!admitsPrincipal(registration, session.principalId)) return WRONG_MEMBER;
    const code = admissions.issue({
      sessionId: session.id, machineName: label, principalId: session.principalId,
      operation: request.operation, intentDigest: request.intent,
    }, now());
    return redirect(`${consoleReturn}#${CONSOLE_ADMISSION_FRAGMENT}=${code}`);
  }

  async function confirmAdmission(req: IncomingMessage, label: string): Promise<Reply> {
    if (singleHeader(req, "origin") !== config.consoleOrigin) return { status: 403 };
    const refused: Reply = { status: 400, json: true, allowOrigin: config.consoleOrigin, body: JSON.stringify({ error: "admission-expired" }) };
    const form = await readForm(req);
    if (!form || [...form.keys()].length !== 2) return refused;
    const code = uniqueParam(form, "code");
    const intent = uniqueParam(form, "intent");
    if (!code || !intent) return refused;
    const admission = admissions.consume(code, label, now());
    if (!admission || !sameText(admission.intentDigest, intentDigest(intent))) return refused;
    const registration = machines.get(label);
    const session = sessions.get(admission.sessionId, label);
    if (!registration || registration.standing === "retired" || !session
      || session.principalId !== admission.principalId || !admitsPrincipal(registration, admission.principalId)) {
      return refused;
    }
    return {
      status: 200, json: true, allowOrigin: config.consoleOrigin,
      body: JSON.stringify({ machineName: label, principalId: admission.principalId, operation: admission.operation }),
    };
  }

  async function admitPreview(
    req: IncomingMessage, label: string, registration: MachineRegistration, upgrade: boolean,
  ): Promise<Reply> {
    const refused = (status: number): Reply => ({ status, allowOrigin: config.consoleOrigin, allowCredentials: true });
    if (upgrade || singleHeader(req, "origin") !== config.consoleOrigin) return { status: 403 };
    if (req.method === "OPTIONS") {
      if (singleHeader(req, "access-control-request-method") !== "POST") return { status: 403 };
      return { ...refused(204), preflight: { method: "POST", headers: "authorization" } };
    }
    if (req.method !== "POST") return refused(405);
    if (registration.standing === "retired") return refused(404);
    const token = bearerToken(req);
    if (!token) return refused(401);
    let principalId: string;
    try {
      ({ principalId } = await resolvePrincipal(config.platformOrigin, token));
    } catch (error) {
      return refused(error instanceof GrantEnded ? 401 : 503);
    }
    if (!admitsPrincipal(registration, principalId)) return refused(403);
    const expiresAt = now() + PREVIEW_ADMISSION_TTL_SECONDS * 1000;
    const current = sessions.get(sessionIdFromCookie(req.headers.cookie), label);
    if (current?.principalId === principalId && await sessions.renewIfDue(current, now())) {
      sessions.extend(current, expiresAt);
      return refused(204);
    }
    return { ...refused(204), cookie: sessionCookie(sessions.admit(label, principalId, expiresAt).id) };
  }

  async function decide(req: IncomingMessage, upgrade = false): Promise<Decision> {
    const origin = requestOrigin(config, req);
    const destination = requestPath(req);
    if (!origin || !destination) return NOT_FOUND;
    if (origin.host === apex.host) {
      if (!upgrade && req.method === "GET" && destination.path === BROKER_CALLBACK_PATH) {
        return finishSignIn(destination.query);
      }
      return NOT_FOUND;
    }

    const label = origin.hostname.endsWith(suffix) ? origin.hostname.slice(0, -suffix.length) : "";
    if (!MACHINE_NAME_PATTERN.test(label)) return NOT_FOUND;
    const preview = machines.get(label) ? undefined : previewOf(label);
    const machineName = preview ? preview.machineName : label;
    const registered = machines.get(machineName);
    if (!registered) return NOT_FOUND;

    if (preview && destination.path === BROKER_PREVIEW_ADMISSION_PATH) {
      return admitPreview(req, label, registered, upgrade);
    }
    if (!preview && destination.path === BROKER_ADMIT_PATH) {
      return !upgrade && req.method === "GET" ? admit(req, label, destination.query) : NOT_FOUND;
    }
    if (!preview && destination.path === BROKER_ADMISSION_PATH) {
      return !upgrade && req.method === "POST" && !destination.query.size ? confirmAdmission(req, label) : NOT_FOUND;
    }

    if (destination.path === BROKER_HANDOFF_PATH) {
      const ticket = !upgrade && req.method === "GET" ? uniqueParam(destination.query, "ticket") : undefined;
      const handoff = ticket ? handoffs.consume(ticket, label, now()) : undefined;
      const session = sessions.get(handoff?.sessionId, label);
      if (registered.standing === "retired" && !admitsPrincipal(registered, session?.principalId)) return NOT_FOUND;
      return session && handoff ? redirect(handoff.returnPath, sessionCookie(session.id)) : EXPIRED;
    }

    const preflight = !preview && !upgrade && req.method === "OPTIONS" ? preflightMethod(req, destination.path) : undefined;
    if (preflight) {
      if (singleHeader(req, "origin") !== config.consoleOrigin || registered.standing === "retired") return { status: 403 };
      return { status: 204, allowOrigin: config.consoleOrigin, preflight };
    }
    if (!preview && credentialed(req, destination.path, destination.query, upgrade)) {
      if (registered.standing === "retired") return NOT_FOUND;
      const unavailable: Reply = { status: 503, allowOrigin: upgrade ? undefined : config.consoleOrigin };
      if (registered.standing !== "running" || !registered.private) return unavailable;
      const edge = sessions.get(sessionIdFromCookie(req.headers.cookie), label);
      const edgeCredentials = edge ? [edge.id, edge.handoffTicket, edge.accessToken, edge.refreshToken] : [];
      return {
        target: targetFor(registered.private, destination.path),
        forward: {
          host: origin.host, protocol: origin.protocol, isCredential: (value) => edgeCredentials.includes(value),
          ...(upgrade ? {} : { allowOrigin: config.consoleOrigin }),
        },
        conveyance: unavailable,
      };
    }

    const session = sessions.get(sessionIdFromCookie(req.headers.cookie), label);
    if (registered.standing === "retired" && !admitsPrincipal(registered, session?.principalId)) {
      return NOT_FOUND;
    }
    const previousCredentials = session && [session.accessToken, session.refreshToken];
    const admitted = session && await sessions.renewIfDue(session, now());
    const registration = machines.get(machineName);
    if (!registration) return NOT_FOUND;
    if (registration.standing === "retired" && (!admitted || !admitsPrincipal(registration, session.principalId))) {
      return NOT_FOUND;
    }
    if (!admitted) {
      if (upgrade || (req.method !== "GET" && req.method !== "HEAD")) return UNAUTHORIZED;
      if (!preview && destination.path === ADE_PAIR_PATH) {
        const params = new URLSearchParams({ [CONSOLE_PAIRING_RESTART_FRAGMENT]: "restart", machine: label });
        return redirect(`${consoleReturn}#${params}`);
      }
      return signIn(label, destination.raw);
    }
    if (!admitsPrincipal(registration, session.principalId)) return WRONG_MEMBER;

    const conveyance = redirect(config.consoleMachineUrl.replaceAll("{machineName}", machineName));
    if (registration.standing !== "running" || !registration.private) return conveyance;
    if (preview && (preview.port === registration.private.adePort || preview.port === registration.private.relayPort)) {
      return NOT_FOUND;
    }
    return {
      session,
      target: preview
        ? { host: registration.private.host, port: preview.port }
        : targetFor(registration.private, destination.path),
      forward: {
        host: origin.host, protocol: origin.protocol,
        isCredential: (value) => value === session.id || value === session.handoffTicket
          || value === session.accessToken || value === session.refreshToken || previousCredentials?.includes(value) === true,
      },
      conveyance,
    };
  }

  const server = createServer((req, res) => {
    function reply(result: Reply) {
      if (res.destroyed) return;
      req.resume();
      res.writeHead(result.status, headers(result)).end(req.method === "HEAD" ? undefined : result.body);
    }
    void decide(req).then((result) => {
      if (res.destroyed) return;
      if ("status" in result) reply(result);
      else forwardHttp(req, res, result.target, result.forward, () => reply(result.conveyance));
    }).catch(() => reply(UNAVAILABLE));
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    socket.pause();
    function reply(result: Reply) {
      if (socket.destroyed) return;
      const body = result.body ?? "";
      const lines = [`HTTP/1.1 ${result.status} ${STATUS_CODES[result.status]}`];
      for (const [name, value] of Object.entries(headers(result))) lines.push(`${name}: ${value}`);
      lines.push("Connection: close", `Content-Length: ${Buffer.byteLength(body)}`, "", body);
      socket.end(lines.join("\r\n"));
    }
    void decide(req, true).then((result) => {
      if (socket.destroyed) return;
      if ("status" in result) reply(result);
      else if (req.method !== "GET" || singleHeader(req, "upgrade")?.toLowerCase() !== "websocket") reply({ status: 400 });
      else {
        if (result.session) socket.once("close", sessions.watch(result.session, () => socket.destroy()));
        if (!socket.destroyed) {
          forwardUpgrade(req, socket, head, result.target, result.forward, () => reply(result.conveyance));
        }
      }
    }).catch(() => reply(UNAVAILABLE));
  });
  return server;
}
