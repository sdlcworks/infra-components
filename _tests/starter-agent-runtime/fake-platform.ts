import { createHash } from "node:crypto";
import { ROUTES, type IntentName } from "../../organization-integrations/starter-agent-runtime/conductor/platform.ts";

export const RUNTIME = "starter-agent-runtime";
export const PROJECT_NAME = "acme";
export const PROJECT_ID = "p1";
export const AGENT_ID = "a1";
export const HELD_IDENTITY_ID = "hid-1";
export const BINDER_PRINCIPAL_ID = "principal-1";
export const STANDING_SUBJECT = "standing-principal";
export const STANDING_CLIENT = "standing-client";
export const EMBODIMENT_CLIENT = "embodiment-client";
export const RESOURCE = "https://platform.test/";
export const CONSOLE_STRUCTURE = "application/vnd.sdlc.console.conversation-message+json";

export type RecordedRequest = {
  intent: IntentName | "token" | "resource" | "act" | "observe" | "relay";
  bearer?: string;
  body: unknown;
  query: Record<string, string>;
  path: string;
  headers: Record<string, string>;
};

export type Message = {
  thread_id: string;
  position: number;
  author_agent_id: string;
  content: unknown;
  content_structure: string;
  created_at: string;
  append_key?: string;
  append_meaning_identity?: string;
};

export type Thread = {
  thread_id: string;
  project_id: string;
  participant_agent_ids: string[];
  messages: Message[];
  created_at?: string;
  last_activity_at?: string;
};

export type LedgerEvent = {
  cursor: string;
  event: {
    EventID: string;
    EventTypeRef: { scope: { Kind: string; ID: string }; Namespace: string; Name: string };
    Payload: Record<string, unknown>;
    Subjects: { role: string; kind: string; id: string }[];
    DispatchedAt: string;
  };
};

export type Refusal = { status: number; kind: string; message?: string };

export type ActAnswer =
  | { text: string; isError?: boolean }
  | { rpcError: { code: number; message: string } };

export type FakeWorld = {
  readsWithoutMessages?: boolean;
  deliversFromPresent?: boolean;
  resource: string;
  tokens: Map<string, { sub: string; next: string; chain: "standing" | "embodiment" }>;
  accessChains: Map<string, "standing" | "embodiment">;
  pending: { agent_id: string; definition: string; project_id: string; plane: string; admitted_at: string }[];
  envelopes: Map<string, Record<string, unknown>>;
  claimAnswer?: { claimed: false };
  scopeProvision: Record<string, unknown>;
  disclosure: { provider_label: string; revision: string; material: Record<string, unknown> | null; withdrawn: boolean };
  projects: Record<string, string>;
  threads: Map<string, Thread>;
  ledger: LedgerEvent[];
  refusals: Partial<Record<IntentName | "token", Refusal[]>>;
  streamError?: { kind: string; message: string };
  filters: Map<string, unknown>;
  attachments: Set<string>;
  standingIntervalMs: number;
  tokenTtlSeconds: number;
  acts: Map<string, (args: Record<string, unknown>) => ActAnswer>;
  actsAnswerJson?: boolean;
  actDelayMs?: number;
  actRefusal?: Refusal;
  subscriptions: Set<string>;
  carried: { subject: string; frame: Record<string, unknown> }[];
  acked: Map<string, number>;
  relayRefusals: Refusal[];
};

let sequence = 0;
const unique = (prefix: string) => `${prefix}-${++sequence}`;

export function accessToken(sub: string, ttlSeconds: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode({ sub, exp: Math.floor(Date.now() / 1000) + ttlSeconds, n: unique("n") })}.sig`;
}

export function messageEvent(cursor: string, thread: string, position: number, author: string, dispatchedAt = new Date().toISOString(), projectId = PROJECT_ID): LedgerEvent {
  return {
    cursor,
    event: {
      EventID: unique("ev"),
      EventTypeRef: { scope: { Kind: "platform", ID: "" }, Namespace: "conversation", Name: "message-accepted" },
      Payload: { project_id: projectId, thread_id: thread, author_id: author, position },
      Subjects: [
        { role: "project", kind: "project", id: projectId },
        { role: "thread", kind: "thread", id: thread },
        { role: "author", kind: "agent", id: author },
      ],
      DispatchedAt: dispatchedAt,
    },
  };
}

export function agentEvent(cursor: string, name: string, agentId = AGENT_ID): LedgerEvent {
  return {
    cursor,
    event: {
      EventID: unique("ev"),
      EventTypeRef: { scope: { Kind: "platform", ID: "" }, Namespace: "agent", Name: name },
      Payload: { agent_id: agentId },
      Subjects: [
        { role: "agent", kind: "agent", id: agentId },
        { role: "project", kind: "project", id: PROJECT_ID },
      ],
      DispatchedAt: new Date().toISOString(),
    },
  };
}

export function consoleMessage(thread: string, position: number, author: string, text: string, role = "operator"): Message {
  return {
    thread_id: thread,
    position,
    author_agent_id: author,
    content: { schema: CONSOLE_STRUCTURE, local_message_id: unique("m"), role, text, authored_at: Date.now() },
    content_structure: CONSOLE_STRUCTURE,
    created_at: new Date().toISOString(),
  };
}

export const ALL_ACTS = [
  "notification.filter_declare",
  "notification.attach",
  "notification.deliver",
  "conversation.read",
  "conversation.history",
  "conversation.append",
];

export function envelopeFor(refreshToken: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agent_id: AGENT_ID,
    organization_id: "o1",
    definition: { name: "ask-ai", charter: "You are the project's helpful assistant.", act_surface: { filter: "ask-ai-acts" } },
    configuration: {},
    project_id: PROJECT_ID,
    project_name: PROJECT_NAME,
    plane: "provided",
    credential: { refresh_token: refreshToken, client_id: EMBODIMENT_CLIENT, chain_root_id: "chain-1" },
    available_acts: ALL_ACTS.map((name) => ({ name, description: name, kind: "write", admission: "admitted" })),
    lease: { binding_name: "anthropic" },
    attest_bound_seconds: 30,
    binder_principal_id: BINDER_PRINCIPAL_ID,
    ...overrides,
  };
}

export function silentScopeProvision(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { integration: RUNTIME, revision_witness: "rw-1", admitted_meaning_witness: "amw-1", inert: false, branches: {}, members: {}, ...overrides };
}

export function newWorld(): FakeWorld & { standingSeed: { refresh_token: string; client_id: string }; embodimentRefresh: string } {
  const standingRefresh = unique("srt");
  const embodimentRefresh = unique("ert");
  const world: FakeWorld = {
    resource: RESOURCE,
    tokens: new Map([
      [standingRefresh, { sub: STANDING_SUBJECT, next: unique("srt"), chain: "standing" }],
      [embodimentRefresh, { sub: HELD_IDENTITY_ID, next: unique("ert"), chain: "embodiment" }],
    ]),
    accessChains: new Map(),
    pending: [{ agent_id: AGENT_ID, definition: "ask-ai", project_id: PROJECT_ID, plane: "provided", admitted_at: new Date(Date.now() - 60_000).toISOString() }],
    envelopes: new Map([[AGENT_ID, envelopeFor(embodimentRefresh)]]),
    scopeProvision: silentScopeProvision(),
    disclosure: { provider_label: "starter", revision: "r1", material: null, withdrawn: false },
    projects: { [PROJECT_NAME]: PROJECT_ID },
    threads: new Map([["t1", { thread_id: "t1", project_id: PROJECT_ID, participant_agent_ids: ["person-1", HELD_IDENTITY_ID], messages: [] }]]),
    ledger: [],
    refusals: {},
    filters: new Map(),
    attachments: new Set(),
    standingIntervalMs: 200,
    tokenTtlSeconds: 3600,
    acts: new Map(),
    subscriptions: new Set(),
    carried: [],
    acked: new Map(),
    relayRefusals: [],
  };
  return Object.assign(world, { standingSeed: { refresh_token: standingRefresh, client_id: STANDING_CLIENT }, embodimentRefresh });
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const rendered = (value: Record<string, unknown>, status = 200) => json({ ...value, interaction_id: unique("interaction") }, status);
const refuse = (refusal: Refusal) =>
  rendered({ message: refusal.message ?? refusal.kind, detail: { kind: refusal.kind } }, refusal.status);

function routeOf(method: string, pathname: string): { intent: IntentName; params: Record<string, string> } | null {
  for (const [intent, route] of Object.entries(ROUTES) as [IntentName, { verb: string; path: string }][]) {
    if (route.verb !== method) continue;
    const names: string[] = [];
    const pattern = new RegExp(`^${route.path.replace(/:([a-z_]+)/g, (_m, name) => {
      names.push(name);
      return "([^/]+)";
    })}$`);
    const match = pattern.exec(pathname);
    if (match) return { intent, params: Object.fromEntries(names.map((name, index) => [name, decodeURIComponent(match[index + 1]!)])) };
  }
  return null;
}

export function appendMessage(world: FakeWorld, threadId: string, message: Omit<Message, "position" | "thread_id">): Message {
  const thread = world.threads.get(threadId)!;
  const position = thread.messages.reduce((max, m) => Math.max(max, m.position), 0) + 1;
  const stored = { ...message, thread_id: threadId, position };
  thread.messages.push(stored);
  world.ledger.push(messageEvent(unique("c"), threadId, position, message.author_agent_id, new Date().toISOString(), thread.project_id));
  return stored;
}

export function seat(world: FakeWorld, threadId: string, participant: string): void {
  const thread = world.threads.get(threadId)!;
  thread.participant_agent_ids.push(participant);
  world.ledger.push({
    cursor: unique("c"),
    event: {
      EventID: unique("ev"),
      EventTypeRef: { scope: { Kind: "platform", ID: "" }, Namespace: "conversation", Name: "participant-enrolled" },
      Payload: { project_id: thread.project_id, thread_id: threadId, participant_id: participant },
      Subjects: [
        { role: "project", kind: "project", id: thread.project_id },
        { role: "thread", kind: "conversation-thread", id: threadId },
        { role: "participant", kind: "conversation-agent", id: participant },
      ],
      DispatchedAt: new Date().toISOString(),
    },
  });
}

export function startFakePlatform(world: FakeWorld): { address: string; requests: RecordedRequest[]; stop(): void } {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key] = value;
      });
      const bearer = headers.authorization?.replace(/^Bearer /, "");
      const query = Object.fromEntries(url.searchParams.entries());
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        requests.push({ intent: "resource", body: null, query, path: url.pathname, headers });
        return json({ resource: world.resource });
      }
      if (url.pathname === "/oauth/token") {
        const form = Object.fromEntries(new URLSearchParams(await request.text()).entries());
        requests.push({ intent: "token", body: form, query, path: url.pathname, headers });
        const injected = world.refusals.token?.shift();
        if (injected) return json({ error: injected.kind }, injected.status);
        const entry = world.tokens.get(form.refresh_token ?? "");
        if (form.grant_type !== "refresh_token" || form.resource !== world.resource || entry === undefined) {
          return json({ error: "invalid_grant" }, 400);
        }
        world.tokens.delete(form.refresh_token!);
        world.tokens.set(entry.next, { ...entry, next: unique("rt") });
        const access = accessToken(entry.sub, world.tokenTtlSeconds);
        world.accessChains.set(access, entry.chain);
        return json({ access_token: access, refresh_token: entry.next, expires_in: world.tokenTtlSeconds, token_type: "Bearer" });
      }
      if (url.pathname === "/mcp" && request.method === "POST") {
        const rpc = await request.json() as { id: string; method: string; params: { name: string; arguments: Record<string, unknown> } };
        requests.push({ intent: "act", bearer, body: rpc, query, path: url.pathname, headers });
        if (bearer === undefined || !world.accessChains.has(bearer)) return new Response(null, { status: 401 });
        await Bun.sleep(world.actDelayMs ?? 0);
        if (world.actRefusal) return refuse(world.actRefusal);
        return actReply(world, rpc);
      }
      if (url.pathname === "/realtime/observe" && request.method === "POST") {
        const body = await request.json() as { project_name: string; thread_id: string; after_position: number };
        requests.push({ intent: "observe", bearer, body, query, path: url.pathname, headers });
        if (bearer === undefined || !world.accessChains.has(bearer)) return refuse({ status: 401, kind: "identity_expired" });
        return observe(world, body.thread_id, subjectOf(bearer), request.signal);
      }
      if (url.pathname === "/realtime/observe/frames" && request.method === "POST") {
        const body = await request.json() as { project_name: string; frame: Record<string, unknown> };
        requests.push({ intent: "relay", bearer, body, query, path: url.pathname, headers });
        if (bearer === undefined || !world.accessChains.has(bearer)) return refuse({ status: 401, kind: "identity_expired" });
        const injected = world.relayRefusals.shift();
        if (injected) return refuse(injected);
        const subject = subjectOf(bearer);
        const key = `${String(body.frame.thread_id)}|${subject}`;
        if (!world.subscriptions.has(key)) return refuse({ status: 409, kind: "subscription_not_standing" });
        if (body.frame.type === "ack") {
          const position = Number(body.frame.position);
          if (position < (world.acked.get(key) ?? 0)) return refuse({ status: 409, kind: "cursor_regression" });
          world.acked.set(key, position);
        }
        world.carried.push({ subject, frame: body.frame });
        return new Response(null, { status: 204 });
      }
      const route = routeOf(request.method, url.pathname);
      if (route === null) return rendered({ message: "not found" }, 404);
      const body = request.method === "POST" ? await request.json() : null;
      requests.push({ intent: route.intent, bearer, body, query, path: url.pathname, headers });
      if (bearer === undefined || !world.accessChains.has(bearer)) return refuse({ status: 401, kind: "identity_absent" });
      const injected = world.refusals[route.intent]?.shift();
      if (injected) return refuse(injected);
      const inner = (body ?? {}) as Record<string, unknown>;
      switch (route.intent) {
        case "agent.conduction.pending":
          return rendered({ demands: world.pending });
        case "agent.conduction.claim": {
          if (world.claimAnswer) return rendered(world.claimAnswer);
          const envelope = world.envelopes.get(String(inner.agent_id));
          if (!envelope) return refuse({ status: 409, kind: "agent_not_claimable" });
          world.envelopes.delete(String(inner.agent_id));
          world.pending = world.pending.filter((demand) => demand.agent_id !== inner.agent_id);
          return rendered({ message: "claimed", data: { claimed: true, envelope } });
        }
        case "agent.conduction.attest":
          return rendered({ agent: { agent_id: inner.agent_id, witness: inner.witness } });
        case "agent.scope_provision.read":
          if (inner.runtime !== RUNTIME) return refuse({ status: 404, kind: "agent_runtime_not_found" });
          return rendered(world.scopeProvision);
        case "agent.custody.disclose":
          if (world.disclosure.withdrawn) return refuse({ status: 409, kind: "agent_lease_withdrawn" });
          return rendered({
            agent_id: inner.agent_id,
            binding_name: "anthropic",
            disclosure: {
              provider_label: world.disclosure.provider_label,
              material_revision_witness: world.disclosure.revision,
              credential_material: world.disclosure.material,
            },
          });
        case "notification.filter_declare": {
          const { name, criteria } = body as { name: string; criteria: unknown };
          const converged = JSON.stringify(world.filters.get(name)) === JSON.stringify(criteria);
          world.filters.set(name, criteria);
          return rendered({ filter: { name, criteria }, converged });
        }
        case "notification.attach": {
          const { filter, identity } = body as { filter: string; identity: string };
          const key = `${filter}|${identity}`;
          const converged = world.attachments.has(key);
          world.attachments.add(key);
          return rendered({ filter, identity, converged });
        }
        case "notification.deliver":
          return deliver(world, body as { cursor?: string; within?: { seconds: number } }, request.signal);
        case "conversation.list": {
          const projectId = world.projects[route.params.project_name!];
          if (projectId === undefined) return refuse({ status: 404, kind: "project_not_found" });
          const population = [...world.threads.values()].filter((t) => t.project_id === projectId);
          let start = 0;
          if (query.after_thread_id !== undefined) {
            const index = population.findIndex((t) => t.thread_id === query.after_thread_id);
            if (index < 0) return refuse({ status: 404, kind: "conversation_thread_not_found" });
            start = index + 1;
          }
          // 100 mirrors the platform's page cap for conversation.list.
          const rows = population.slice(start, start + 100);
          return rendered({
            threads: rows.map((t) => ({
              thread_id: t.thread_id,
              created_at: t.created_at ?? new Date().toISOString(),
              ...(t.last_activity_at !== undefined ? { last_activity_at: t.last_activity_at } : {}),
            })),
          });
        }
        case "conversation.read": {
          const thread = world.threads.get(route.params.thread_id!);
          if (!thread || world.projects[route.params.project_name!] !== thread.project_id) return refuse({ status: 404, kind: "conversation_not_found" });
          const after = Number(query.after_position ?? 0);
          const messages = world.readsWithoutMessages ? [] : thread.messages.filter((m) => m.position > after);
          const frontier = thread.messages.reduce((max, m) => Math.max(max, m.position), 0);
          return rendered({ thread: { thread_id: thread.thread_id, project_id: thread.project_id, created_at: new Date().toISOString(), context: {}, participant_agent_ids: thread.participant_agent_ids, messages, frontier } });
        }
        case "conversation.history": {
          const thread = world.threads.get(route.params.thread_id!)!;
          const before = Number(query.before_position ?? Number.MAX_SAFE_INTEGER);
          const limit = Number(query.limit ?? 50);
          const older = thread.messages.filter((m) => m.position < before);
          const items = older.slice(-limit);
          const frontier = thread.messages.reduce((max, m) => Math.max(max, m.position), 0);
          return rendered({ items, frontier, next_before: items[0]?.position ?? null, next_after: null, has_more: older.length > items.length });
        }
        case "conversation.append": {
          const thread = world.threads.get(route.params.thread_id!)!;
          const { content, content_structure, append_key, append_meaning_identity } = inner as {
            content: unknown; content_structure: string; append_key?: string; append_meaning_identity?: string;
          };
          if (append_key !== undefined) {
            const prior = thread.messages.find((m) => m.append_key === append_key);
            if (prior) {
              if (prior.append_meaning_identity !== append_meaning_identity) return refuse({ status: 409, kind: "conversation_append_key_conflict" });
              return rendered({ thread_id: thread.thread_id, position: prior.position, append_key, append_meaning_identity });
            }
          }
          const author = subjectOf(bearer);
          const stored = appendMessage(world, thread.thread_id, {
            author_agent_id: author,
            content,
            content_structure,
            created_at: new Date().toISOString(),
            append_key,
            append_meaning_identity,
          });
          return rendered({ thread_id: thread.thread_id, position: stored.position, append_key, append_meaning_identity });
        }
      }
    },
  });
  return { address: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}

function actReply(world: FakeWorld, rpc: { id: string; params: { name: string; arguments: Record<string, unknown> } }): Response {
  const handler = world.acts.get(rpc.params.name);
  const answer: ActAnswer = handler === undefined
    ? { rpcError: { code: -32602, message: `unknown tool "${rpc.params.name}"` } }
    : handler(rpc.params.arguments);
  const reply = "rpcError" in answer
    ? { jsonrpc: "2.0", id: rpc.id, error: answer.rpcError }
    : { jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: answer.text }], ...(answer.isError ? { isError: true } : {}) } };
  if (world.actsAnswerJson) return json(reply);
  const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } };
  const frames = [progress, reply].map((frame) => `event: message\ndata: ${JSON.stringify(frame)}\n\n`).join("");
  return new Response(frames, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function observe(world: FakeWorld, threadId: string, subject: string, signal: AbortSignal): Response {
  const encoder = new TextEncoder();
  const thread = world.threads.get(threadId);
  if (thread === undefined || !thread.participant_agent_ids.includes(subject)) {
    const rejection = { type: "rejection", thread_id: threadId, detail: { kind: "conversation_principal_not_participant", message: "m" } };
    return new Response(`data: ${JSON.stringify(rejection)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  world.subscriptions.add(`${threadId}|${subject}`);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "result", thread_id: threadId })}\n\n`));
      signal.addEventListener("abort", () => {
        try {
          controller.close();
        } catch {
          return;
        }
      }, { once: true });
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function subjectOf(access: string): string {
  return JSON.parse(Buffer.from(access.split(".")[1]!, "base64url").toString("utf8")).sub;
}

function deliver(world: FakeWorld, input: { cursor?: string; within?: { seconds: number } }, signal: AbortSignal): Response {
  let start = world.deliversFromPresent ? world.ledger.length : 0;
  if (input.cursor !== undefined) {
    const index = world.ledger.findIndex((entry) => entry.cursor === input.cursor);
    if (index < 0) return refuse({ status: 400, kind: "notification_cursor_invalid" });
    start = index + 1;
  }
  const encoder = new TextEncoder();
  const deadline = input.within ? Date.now() + input.within.seconds * 1000 : Number.POSITIVE_INFINITY;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let next = start;
      let lastStanding = 0;
      const send = (event: string, data: unknown) => controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      try {
        while (!signal.aborted && Date.now() < deadline) {
          while (next < world.ledger.length) send("event", world.ledger[next++]);
          if (world.streamError) {
            send("error", world.streamError);
            break;
          }
          if (Date.now() - lastStanding >= world.standingIntervalMs) {
            send("standing", {});
            lastStanding = Date.now();
          }
          await Bun.sleep(20);
        }
        controller.close();
      } catch {
        return;
      }
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
