import { createHash } from "node:crypto";
import { ORCHESTRATION_PROTOCOL_VERSION } from "../config.ts";
import { isRecord, isSeatCoordinate } from "../protocol.ts";
import { isRuntimeMode, runtimeModeAbove, servedCeiling, type RuntimeMode } from "../t3/policy.ts";

export type RpcSocket = {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "error" | "close", listener: (event: { data?: unknown }) => void): void;
};

export type SeatEditor = {
  origin(): string | null;
  healthy(origin: string): Promise<boolean>;
  t3(args: string[], timeout: number): Promise<string>;
  fetch: typeof fetch;
  socket(url: string): RpcSocket;
  remaining(): number;
  report?(reason: string): void;
};

export type SeatRegistration = { coordinate: string; projectId: string; threadId: string } | { refusal: "editor-unready" };

type ModelSelection = { instanceId: string; model: string };

const REQUEST_TIMEOUT_MS = 20_000;
const STATUS_RANK: Record<string, number> = { ready: 0, warning: 1, error: 2 };
const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

export class SeatEditorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeatEditorError";
  }
}

export function seatThreadId(seatId: string): string {
  const bytes = createHash("sha256").update("sdlc-workspace-seat-thread\0" + seatId).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function seatLaunchCommandId(seatId: string): string {
  return "sdlc-workspace-seat-" + seatId;
}

export function seatRuntimeCommandId(seatId: string, from: string, to: RuntimeMode): string {
  const digest = createHash("sha256").update(JSON.stringify(["sdlc-workspace-seat-runtime", seatId, from, to])).digest("hex").slice(0, 32);
  return "sdlc-workspace-seat-runtime-" + digest;
}

export function seatBranchCommandId(seatId: string, from: string | null, to: string): string {
  const digest = createHash("sha256").update(JSON.stringify(["sdlc-workspace-seat-branch", seatId, from, to])).digest("hex").slice(0, 32);
  return "sdlc-workspace-seat-branch-" + digest;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 512;
}

function selection(value: unknown): ModelSelection | null {
  return isRecord(value) && nonEmpty(value.instanceId) && nonEmpty(value.model)
    ? { instanceId: value.instanceId, model: value.model }
    : null;
}

export function chooseModelSelection(config: unknown): ModelSelection | null {
  if (!isRecord(config) || !Array.isArray(config.providers)) return null;
  const offered = config.providers.flatMap(provider => {
    if (!isRecord(provider) || provider.enabled !== true || !nonEmpty(provider.instanceId) || !Array.isArray(provider.models)) return [];
    const models = provider.models.filter(model => isRecord(model) && nonEmpty(model.slug)) as Array<Record<string, unknown> & { slug: string }>;
    if (!models.length || !(typeof provider.status === "string" && provider.status in STATUS_RANK)) return [];
    return [{ instanceId: provider.instanceId, rank: STATUS_RANK[provider.status], models }];
  });
  const preferred = selection(isRecord(config.settings) ? config.settings.defaultModelSelection : null);
  if (preferred && offered.some(provider => provider.instanceId === preferred.instanceId)) return preferred;
  const provider = offered.sort((left, right) => left.rank - right.rank)[0];
  if (!provider) return null;
  const model = provider.models.find(entry => entry.isDefault === true) ??
    provider.models.find(entry => entry.isLegacy !== true) ?? provider.models[0];
  return { instanceId: provider.instanceId, model: model.slug };
}

function launchRuntimeMode(config: unknown, ceiling: RuntimeMode): RuntimeMode {
  const mode = isRecord(config) && isRecord(config.settings) ? config.settings.defaultRuntimeMode : undefined;
  if (!isRuntimeMode(mode)) return "approval-required";
  return runtimeModeAbove(mode, ceiling) ? ceiling : mode;
}

function threadRuntimeMode(thread: Record<string, unknown>): RuntimeMode | null {
  return isRuntimeMode(thread.runtimeMode) ? thread.runtimeMode : null;
}

function deadline(editor: SeatEditor): number {
  const left = editor.remaining();
  if (left <= 0) throw new SeatEditorError("seat-deadline");
  return Math.min(REQUEST_TIMEOUT_MS, left);
}

async function readJson(editor: SeatEditor, url: string, init: RequestInit = {}): Promise<unknown> {
  const response = await editor.fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(deadline(editor)) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new SeatEditorError("t3-request-refused");
  }
  return response.json();
}

function frames(data: unknown): unknown[] {
  const text = typeof data === "string" ? data
    : data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? new TextDecoder().decode(data as ArrayBuffer) : null;
  if (text === null) return [];
  const value: unknown = JSON.parse(text);
  return Array.isArray(value) ? value : [value];
}

export class RpcSession {
  readonly #socket: RpcSocket;
  readonly #pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  readonly #opened: Promise<void>;
  #next = 0;
  #closed: Error | null = null;

  constructor(socket: RpcSocket) {
    this.#socket = socket;
    this.#opened = new Promise((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => this.#fail(new SeatEditorError("t3-socket-failed"), reject));
      socket.addEventListener("close", () => this.#fail(new SeatEditorError("t3-socket-closed"), reject));
    });
    this.#opened.catch(() => undefined);
    socket.addEventListener("message", event => {
      let messages: unknown[];
      try {
        messages = frames(event.data);
      } catch {
        this.#fail(new SeatEditorError("t3-rpc-malformed"));
        return;
      }
      for (const message of messages) {
        if (!isRecord(message)) continue;
        if (message._tag === "Defect") {
          this.#fail(new SeatEditorError("t3-rpc-defect"));
          return;
        }
        if (message._tag !== "Exit" || !isRecord(message.exit)) continue;
        const waiter = this.#pending.get(String(message.requestId));
        if (!waiter) continue;
        this.#pending.delete(String(message.requestId));
        if (message.exit._tag === "Success") waiter.resolve(message.exit.value);
        else waiter.reject(new SeatEditorError("t3-rpc-refused"));
      }
    });
  }

  #fail(error: Error, reject?: (error: Error) => void): void {
    this.#closed ??= error;
    reject?.(error);
    for (const waiter of this.#pending.values()) waiter.reject(error);
    this.#pending.clear();
  }

  async call(tag: string, payload: unknown, timeout: number): Promise<unknown> {
    await this.#opened;
    if (this.#closed) throw this.#closed;
    const id = String(++this.#next);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new SeatEditorError("t3-rpc-timeout"));
      }, timeout);
      this.#pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      this.#socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  }

  close(): void {
    this.#closed ??= new SeatEditorError("t3-socket-closed");
    try {
      this.#socket.close();
    } catch {
      return;
    }
  }
}

async function findProject(editor: SeatEditor, origin: string, token: string, root: string): Promise<string | null> {
  const snapshot = await readJson(editor, origin + "/api/projects", { headers: { Authorization: "Bearer " + token } });
  if (!isRecord(snapshot) || !Array.isArray(snapshot.projects)) throw new SeatEditorError("t3-projects-malformed");
  const project = snapshot.projects.find(row => isRecord(row) && row.workspaceRoot === root && row.deletedAt === null &&
    (row.archivedAt === undefined || row.archivedAt === null));
  return isRecord(project) && nonEmpty(project.id) ? project.id : null;
}

export async function register(
  editor: SeatEditor, seatId: string, projectRoot: string, title: string, branch: string | null = null,
): Promise<SeatRegistration> {
  const origin = editor.origin();
  if (origin === null || !await editor.healthy(origin)) return { refusal: "editor-unready" };
  const descriptor = await readJson(editor, origin + "/.well-known/t3/environment");
  const environmentId = isRecord(descriptor) ? descriptor.environmentId : null;
  if (typeof environmentId !== "string" || !SEGMENT.test(environmentId)) return { refusal: "editor-unready" };

  const token = (await editor.t3([
    "auth", "session", "issue", "--scope", "orchestration:read", "--scope", "orchestration:operate",
    "--ttl", "5m", "--label", "sdlc-supervisor-seat", "--token-only",
  ], deadline(editor))).trim();
  if (!token || /\s/.test(token) || token.length > 16384) throw new SeatEditorError("t3-token-malformed");

  let projectId = await findProject(editor, origin, token, projectRoot);
  if (projectId === null) {
    await editor.t3(["project", "add", projectRoot], deadline(editor)).catch(() => undefined);
    projectId = await findProject(editor, origin, token, projectRoot);
  }
  if (projectId === null) return { refusal: "editor-unready" };

  const ticket = await readJson(editor, origin + "/api/auth/websocket-ticket/rpc", {
    method: "POST", headers: { Authorization: "Bearer " + token },
  });
  if (!isRecord(ticket) || !nonEmpty(ticket.ticket)) throw new SeatEditorError("t3-ticket-malformed");
  const socketUrl = new URL("/ws", origin.replace(/^http/, "ws"));
  socketUrl.searchParams.set("orchestrationProtocol", ORCHESTRATION_PROTOCOL_VERSION);
  socketUrl.searchParams.set("wsTicket", ticket.ticket);
  const session = new RpcSession(editor.socket(socketUrl.href));
  try {
    const config = await session.call("server.getConfig", {}, deadline(editor));
    const ceiling = servedCeiling(config);
    if (ceiling === null) {
      editor.report?.("seat-runtime-unconstrained");
      return { refusal: "editor-unready" };
    }
    const modelSelection = chooseModelSelection(config);
    if (modelSelection === null) return { refusal: "editor-unready" };
    const threadId = seatThreadId(seatId);
    const lower = async (from: string): Promise<void> => {
      await session.call("orchestration.dispatchCommand", {
        type: "thread.runtime-mode.set", commandId: seatRuntimeCommandId(seatId, from, ceiling), threadId, runtimeMode: ceiling,
      }, deadline(editor));
    };
    const launch = () => session.call("orchestration.launchThread", {
      commandId: seatLaunchCommandId(seatId),
      threadId,
      projectId,
      title,
      modelSelection,
      runtimeMode: launchRuntimeMode(config, ceiling),
      interactionMode: "default",
      workspaceStrategy: branch === null ? { type: "root" } : { type: "root", branch },
    }, deadline(editor));
    let launched: unknown;
    try {
      launched = await launch();
    } catch (refused) {
      try {
        await lower("unknown");
      } catch {
        throw refused;
      }
      launched = await launch();
    }
    let thread = isRecord(launched) && isRecord(launched.projection) ? launched.projection.thread : null;
    if (!isRecord(launched) || launched.threadId !== threadId || !isRecord(thread) || thread.id !== threadId ||
        thread.projectId !== projectId || (thread.deletedAt ?? null) !== null || (thread.archivedAt ?? null) !== null) {
      return { refusal: "editor-unready" };
    }
    const mode = threadRuntimeMode(thread);
    if (mode === null || runtimeModeAbove(mode, ceiling)) {
      await lower(mode ?? "unknown");
      const reread = await session.call("orchestration.getThreadProjection", { threadId }, deadline(editor));
      thread = isRecord(reread) && isRecord(reread.thread) ? reread.thread : null;
      const lowered = isRecord(thread) ? threadRuntimeMode(thread) : null;
      if (!isRecord(thread) || lowered === null || runtimeModeAbove(lowered, ceiling)) {
        editor.report?.("seat-runtime-unconstrained");
        return { refusal: "editor-unready" };
      }
    }
    const recorded = typeof thread.branch === "string" ? thread.branch : null;
    if (branch !== null && recorded !== branch) {
      await session.call("orchestration.dispatchCommand", {
        type: "thread.metadata.update", commandId: seatBranchCommandId(seatId, recorded, branch), threadId,
        branch, expectedBranch: recorded,
      }, deadline(editor)).catch(() => undefined);
    }
    const coordinate = "/" + environmentId + "/" + threadId;
    return isSeatCoordinate(coordinate) ? { coordinate, projectId, threadId } : { refusal: "editor-unready" };
  } finally {
    session.close();
  }
}
