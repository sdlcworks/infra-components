import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DeliveredEvent, ObservationFrame, TokenAnswer, type CarriageFrame } from "./wire.ts";

export type IntentName =
  | "agent.conduction.pending"
  | "agent.conduction.claim"
  | "agent.conduction.attest"
  | "agent.custody.disclose"
  | "agent.scope_provision.read"
  | "notification.filter_declare"
  | "notification.attach"
  | "notification.deliver"
  | "conversation.list"
  | "conversation.read"
  | "conversation.history"
  | "conversation.append";

export type Refusal = { kind: string; message: string; status: number };
export type Answer<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };
export type ActOutcome = { text: string; refused: boolean };

export const TRANSPORT_FAULT = "transport-fault";
export const ANSWER_NONCONFORMING = "answer-nonconforming";
export const IDENTITY_EXPIRED = "identity_expired";
export const ACT_CALL_REFUSED = "act-call-refused";
export const OBSERVE_PATH = "/realtime/observe";
export const CARRIAGE_RELAY_PATH = "/realtime/observe/frames";
export const SUBSCRIPTION_NOT_STANDING = "subscription_not_standing";
export const CURSOR_REGRESSION = "cursor_regression";
export const ESTABLISH_TIMEOUT_MS = 10_000;
const OBSERVATION_RESULT = "result";
const OBSERVATION_REJECTION = "rejection";
const ACT_PATH = "/mcp";
const ACT_METHOD = "tools/call";
const ACT_ACCEPT = "application/json, text/event-stream";
const SSE_CONTENT_TYPE = "text/event-stream";
const HTTP_UNAUTHORIZED = 401;
const TEXT_CONTENT = "text";
const TRANSPORT_FAULT_STATUS = 0;
const HTTP_SERVER_ERROR = 500;
const TOKEN_PATH = "/oauth/token";
const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const REFRESH_GRANT = "refresh_token";
const JSON_CONTENT_TYPE = "application/json";
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const SSE_EVENT = "event";
const SSE_STANDING = "standing";
const SSE_ERROR = "error";

export const ROUTES: Record<IntentName, { verb: "GET" | "POST"; path: string }> = {
  "agent.conduction.pending": { verb: "POST", path: "/agents/conduction/pending" },
  "agent.conduction.claim": { verb: "POST", path: "/agents/conduction/claim" },
  "agent.conduction.attest": { verb: "POST", path: "/agents/conduction/attest" },
  "agent.custody.disclose": { verb: "POST", path: "/agents/custody/disclose" },
  "agent.scope_provision.read": { verb: "POST", path: "/agents/scope-provision/read" },
  "notification.filter_declare": { verb: "POST", path: "/notifications/filters/declare" },
  "notification.attach": { verb: "POST", path: "/notifications/attachments/attach" },
  "notification.deliver": { verb: "POST", path: "/notifications/deliver" },
  "conversation.list": { verb: "GET", path: "/projects/:project_name/conversations" },
  "conversation.read": { verb: "GET", path: "/projects/:project_name/conversations/:thread_id/read" },
  "conversation.history": { verb: "GET", path: "/projects/:project_name/conversations/:thread_id/history" },
  "conversation.append": { verb: "POST", path: "/projects/:project_name/conversations/:thread_id/messages" },
};

const WHOLE_INPUT_BODY = new Set<IntentName>([
  "notification.filter_declare",
  "notification.attach",
  "notification.deliver",
]);

export type DeliveryFrame =
  | { type: "event"; delivered: DeliveredEvent }
  | { type: "standing" }
  | { type: "ended" }
  | { type: "refused"; refusal: Refusal };

const RefusalBody = z.object({
  message: z.string().optional(),
  detail: z.object({ kind: z.string().optional() }).passthrough().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
}).passthrough();

const ActResult = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()).nullable().optional(),
  isError: z.boolean().optional(),
}).passthrough();

const ActReply = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  result: ActResult.optional(),
  error: z.object({ code: z.number().optional(), message: z.string().optional() }).passthrough().optional(),
}).passthrough();

export const actToolName = (act: string) => act.replace(/\./g, "_");

function actReplies(body: string, streamed: boolean): unknown[] {
  if (!streamed) return [JSON.parse(body)];
  return body.replace(/\r\n/g, "\n").split("\n\n").flatMap((block) => {
    const frame = parseFrame(block);
    return frame === null || frame.data.length === 0 ? [] : [JSON.parse(frame.data)];
  });
}

const ProtectedResource = z.object({ resource: z.string() }).passthrough();
const StreamError = z.object({ kind: z.string().optional(), message: z.string().optional() }).passthrough();

function fault(message: string, kind = TRANSPORT_FAULT, status = TRANSPORT_FAULT_STATUS): Refusal {
  return { kind, message, status };
}

async function refusalOf(response: Response): Promise<Refusal> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return fault(`undecodable refusal ${response.status}`, TRANSPORT_FAULT, response.status);
  }
  const parsed = RefusalBody.safeParse(body);
  const kind = parsed.success ? parsed.data.detail?.kind ?? parsed.data.error : undefined;
  const message = parsed.success ? parsed.data.message ?? parsed.data.error_description ?? "" : "";
  if (kind === undefined) {
    return response.status >= HTTP_SERVER_ERROR
      ? fault(message, TRANSPORT_FAULT, response.status)
      : { kind: `refused-${response.status}`, message, status: response.status };
  }
  return { kind, message, status: response.status };
}

function unwrap(value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    const data = (value as Record<string, unknown>).data;
    if (keys.length === 2 && keys.includes("message") && keys.includes("data") &&
        data !== null && typeof data === "object" && !Array.isArray(data)) {
      return data;
    }
  }
  return value;
}

function decodeSegment(segment: string): Record<string, unknown> {
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(Buffer.from(normalized, "base64").toString("utf8"));
}

export function jwtSubject(accessToken: string): string {
  return String(decodeSegment(accessToken.split(".")[1] ?? "").sub);
}

export function jwtExpiry(accessToken: string): number {
  return Number(decodeSegment(accessToken.split(".")[1] ?? "").exp) * 1000;
}

function parseFrame(block: string): { event: string; data: string } | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice("event:".length).trim();
    else if (line.startsWith("data:")) data.push(line.slice("data:".length).replace(/^ /, ""));
  }
  return data.length === 0 && event === "message" ? null : { event, data: data.join("\n") };
}

export class PlatformClient {
  private readonly address: string;
  private readonly fetcher: typeof fetch;

  constructor(opts: { address: string; fetch?: typeof fetch }) {
    this.address = opts.address.replace(/\/+$/, "");
    this.fetcher = opts.fetch ?? fetch;
  }

  async discoverResource(): Promise<string> {
    const response = await this.fetcher(`${this.address}${PROTECTED_RESOURCE_PATH}`);
    if (!response.ok) throw new Error(`protected-resource-discovery-failed-${response.status}`);
    return ProtectedResource.parse(await response.json()).resource;
  }

  async redeem(refreshToken: string, clientId: string, resource: string): Promise<Answer<TokenAnswer>> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.address}${TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": FORM_CONTENT_TYPE },
        body: new URLSearchParams({
          grant_type: REFRESH_GRANT,
          refresh_token: refreshToken,
          client_id: clientId,
          resource,
        }).toString(),
      });
    } catch (error) {
      return { ok: false, refusal: fault(String(error)) };
    }
    return this.answer(response, TokenAnswer);
  }

  async invoke<T>(
    intent: IntentName,
    input: Record<string, unknown>,
    bearer: string,
    schema: z.ZodType<T>,
  ): Promise<Answer<T>> {
    const route = ROUTES[intent];
    const remaining: Record<string, unknown> = { ...input };
    const path = route.path.replace(/:([a-z_]+)/g, (_match, name: string) => {
      const value = remaining[name];
      delete remaining[name];
      return encodeURIComponent(String(value));
    });
    let url = `${this.address}${path}`;
    const init: RequestInit = { method: route.verb, headers: { authorization: `Bearer ${bearer}` } };
    if (route.verb === "GET") {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(remaining)) {
        if (value !== undefined) query.set(key, String(value));
      }
      const encoded = query.toString();
      if (encoded.length > 0) url = `${url}?${encoded}`;
    } else {
      init.headers = { ...init.headers, "content-type": JSON_CONTENT_TYPE };
      init.body = JSON.stringify(WHOLE_INPUT_BODY.has(intent) ? remaining : remaining.body ?? {});
    }
    let response: Response;
    try {
      response = await this.fetcher(url, init);
    } catch (error) {
      return { ok: false, refusal: fault(String(error)) };
    }
    return this.answer(response, schema);
  }

  async perform(act: string, input: unknown, bearer: string): Promise<Answer<ActOutcome>> {
    const id = randomUUID();
    let response: Response;
    let body: string;
    try {
      response = await this.fetcher(`${this.address}${ACT_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": JSON_CONTENT_TYPE, accept: ACT_ACCEPT },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: ACT_METHOD, params: { name: actToolName(act), arguments: input ?? {} } }),
      });
      if (response.status === HTTP_UNAUTHORIZED) {
        return { ok: false, refusal: { kind: IDENTITY_EXPIRED, message: act, status: response.status } };
      }
      if (!response.ok) return { ok: false, refusal: await refusalOf(response) };
      body = await response.text();
    } catch (error) {
      return { ok: false, refusal: fault(String(error)) };
    }
    let replies: unknown[];
    try {
      replies = actReplies(body, (response.headers.get("content-type") ?? "").includes(SSE_CONTENT_TYPE));
    } catch (error) {
      return { ok: false, refusal: fault(String(error), ANSWER_NONCONFORMING, response.status) };
    }
    for (const candidate of replies) {
      const reply = ActReply.safeParse(candidate);
      if (!reply.success || reply.data.id !== id) continue;
      if (reply.data.error !== undefined) {
        return { ok: false, refusal: { kind: ACT_CALL_REFUSED, message: reply.data.error.message ?? "", status: response.status } };
      }
      const content = reply.data.result?.content ?? [];
      const text = content.map((item) => item.type === TEXT_CONTENT && item.text !== undefined ? item.text : JSON.stringify(item)).join("\n");
      return { ok: true, value: { text, refused: reply.data.result?.isError === true } };
    }
    return { ok: false, refusal: fault(`no reply to ${act}`, ANSWER_NONCONFORMING, response.status) };
  }

  async relayFrame(projectName: string, frame: CarriageFrame, bearer: string): Promise<Answer<void>> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.address}${CARRIAGE_RELAY_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": JSON_CONTENT_TYPE },
        body: JSON.stringify({ project_name: projectName, frame }),
      });
    } catch (error) {
      return { ok: false, refusal: fault(String(error)) };
    }
    if (response.ok) return { ok: true, value: undefined };
    return { ok: false, refusal: await refusalOf(response) };
  }

  async establishStanding(
    projectName: string,
    threadId: string,
    afterPosition: number,
    bearer: string,
    signal?: AbortSignal,
  ): Promise<Answer<void>> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(abort, ESTABLISH_TIMEOUT_MS);
    let reader: ReadableStreamDefaultReader<string> | undefined;
    try {
      const response = await this.fetcher(`${this.address}${OBSERVE_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": JSON_CONTENT_TYPE, accept: SSE_CONTENT_TYPE },
        body: JSON.stringify({ project_name: projectName, thread_id: threadId, after_position: afterPosition }),
        signal: controller.signal,
      });
      if (!response.ok || response.body === null) return { ok: false, refusal: await refusalOf(response) };
      reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) return { ok: false, refusal: fault("observation ended before result") };
        buffer = (buffer + chunk.value).replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const block = parseFrame(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
          if (block === null || block.data.length === 0) continue;
          const parsed = ObservationFrame.safeParse(JSON.parse(block.data));
          if (!parsed.success) return { ok: false, refusal: fault(parsed.error.message) };
          if (parsed.data.type === OBSERVATION_RESULT) return { ok: true, value: undefined };
          if (parsed.data.type === OBSERVATION_REJECTION) {
            return {
              ok: false,
              refusal: {
                kind: parsed.data.detail?.kind ?? TRANSPORT_FAULT,
                message: parsed.data.detail?.message ?? "",
                status: response.status,
              },
            };
          }
          if (parsed.data.type === SSE_ERROR) return { ok: false, refusal: fault(block.data) };
        }
      }
    } catch (error) {
      return { ok: false, refusal: fault(String(error)) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reader?.cancel().catch(() => undefined);
      controller.abort();
    }
  }

  async *deliver(
    input: { cursor?: string; within: { seconds: number } },
    bearer: string,
    signal: AbortSignal,
  ): AsyncGenerator<DeliveryFrame> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.address}${ROUTES["notification.deliver"].path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": JSON_CONTENT_TYPE },
        body: JSON.stringify(input),
        signal,
      });
    } catch (error) {
      if (signal.aborted) return;
      yield { type: "refused", refusal: fault(String(error)) };
      return;
    }
    if (!response.ok || response.body === null) {
      yield { type: "refused", refusal: await refusalOf(response) };
      return;
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const cancel = () => {
      reader.cancel().catch(() => undefined);
    };
    signal.addEventListener("abort", cancel, { once: true });
    let buffer = "";
    try {
      while (true) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (error) {
          if (signal.aborted) return;
          yield { type: "refused", refusal: fault(String(error)) };
          return;
        }
        if (chunk.done) break;
        buffer = (buffer + chunk.value).replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = parseFrame(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
          if (frame === null) continue;
          if (frame.event === SSE_STANDING) {
            yield { type: "standing" };
          } else if (frame.event === SSE_EVENT) {
            const delivered = DeliveredEvent.safeParse(JSON.parse(frame.data));
            if (!delivered.success) {
              yield { type: "refused", refusal: fault(delivered.error.message, ANSWER_NONCONFORMING) };
              return;
            }
            yield { type: "event", delivered: delivered.data };
          } else if (frame.event === SSE_ERROR) {
            const parsed = StreamError.safeParse(JSON.parse(frame.data));
            yield {
              type: "refused",
              refusal: {
                kind: parsed.success ? parsed.data.kind ?? TRANSPORT_FAULT : TRANSPORT_FAULT,
                message: parsed.success ? parsed.data.message ?? "" : frame.data,
                status: response.status,
              },
            };
            return;
          }
        }
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      reader.releaseLock();
    }
    if (signal.aborted) return;
    yield { type: "ended" };
  }

  private async answer<T>(response: Response, schema: z.ZodType<T>): Promise<Answer<T>> {
    if (!response.ok) return { ok: false, refusal: await refusalOf(response) };
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      return { ok: false, refusal: fault(String(error), TRANSPORT_FAULT, response.status) };
    }
    const parsed = schema.safeParse(unwrap(body));
    if (!parsed.success) {
      return { ok: false, refusal: fault(parsed.error.message, ANSWER_NONCONFORMING, response.status) };
    }
    return { ok: true, value: parsed.data };
  }
}
