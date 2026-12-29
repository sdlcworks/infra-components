import { randomBytes, timingSafeEqual } from "node:crypto";
import { TRANSPORT_FAULT, type ActOutcome } from "../conductor/platform.ts";
import { ACT_NOT_GRANTED } from "../conductor/seam.ts";
import type { AvailableAct } from "../conductor/wire.ts";
import type { MountedSurface } from "../harness/face.ts";
import { projectActs, type ProjectedTool } from "./projection.ts";

export type Embody = (act: string, input: unknown) => Promise<ActOutcome>;

export const ACT_SURFACE_NAME = "acts";
export const ACT_RESULT_CHARACTER_LIMIT = 60_000;
const TRUNCATION_MARK = "\n[truncated]";
const LOOPBACK = "127.0.0.1";
const SURFACE_PATH = new RegExp(`^/${ACT_SURFACE_NAME}/([^/]+)$`);
const BEARER_BYTES = 32;
const BEARER_PREFIX = "Bearer ";
const PROTOCOL_VERSION = "2025-06-18";
const SURFACE_VERSION = "1.0.0";
const METHOD_NOT_FOUND = -32601;
const INVALID_REQUEST = -32600;
const PARSE_ERROR = -32700;

type Mount = {
  bearer: Buffer;
  tools: ProjectedTool[];
  acts: Map<string, string>;
  embody: Embody;
  elections: number;
};

type Call = { id?: string | number | null; method?: unknown; params?: Record<string, unknown> };

export const refusedAct = (kind: string, message: string): ActOutcome => ({
  text: JSON.stringify({ rejection_kind: kind, message }),
  refused: true,
});

const bounded = (text: string) =>
  text.length > ACT_RESULT_CHARACTER_LIMIT ? `${text.slice(0, ACT_RESULT_CHARACTER_LIMIT)}${TRUNCATION_MARK}` : text;

const empty = (status: number) => new Response(null, { status });
const answer = (id: Call["id"], result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
const failure = (id: Call["id"], code: number, message: string) =>
  Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

function admitted(request: Request, bearer: Buffer): boolean {
  const presented = Buffer.from((request.headers.get("authorization") ?? "").slice(BEARER_PREFIX.length));
  return presented.length === bearer.length && timingSafeEqual(presented, bearer);
}

export class ActBridge {
  private readonly mounts = new Map<string, Mount>();
  private server!: ReturnType<typeof Bun.serve>;

  private constructor(private readonly log: (line: string) => void) {}

  static async start(opts: { port: number; log(line: string): void }): Promise<ActBridge> {
    const bridge = new ActBridge(opts.log);
    bridge.server = Bun.serve({
      hostname: LOOPBACK,
      port: opts.port,
      idleTimeout: 0,
      fetch: (request) => bridge.serve(request),
    });
    return bridge;
  }

  mount(agentId: string, available: AvailableAct[], embody: Embody): MountedSurface {
    const { tools, acts, omitted } = projectActs(available);
    if (omitted.length > 0) this.log(`agent ${agentId} acts omitted from the surface: ${omitted.join(", ")}`);
    const bearer = randomBytes(BEARER_BYTES).toString("base64url");
    this.mounts.set(agentId, { bearer: Buffer.from(bearer), tools, acts, embody, elections: 0 });
    return {
      url: `http://${LOOPBACK}:${this.server.port}/${ACT_SURFACE_NAME}/${encodeURIComponent(agentId)}`,
      headers: { Authorization: `${BEARER_PREFIX}${bearer}` },
    };
  }

  elections(agentId: string): number {
    return this.mounts.get(agentId)?.elections ?? 0;
  }

  unmount(agentId: string): void {
    this.mounts.delete(agentId);
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  private async serve(request: Request): Promise<Response> {
    const path = SURFACE_PATH.exec(new URL(request.url).pathname);
    const mount = path === null ? undefined : this.mounts.get(decodeURIComponent(path[1]!));
    if (mount === undefined) return empty(404);
    if (!admitted(request, mount.bearer)) return empty(401);
    if (request.method !== "POST") return empty(405);
    let call: Call;
    try {
      call = await request.json() as Call;
    } catch {
      return failure(null, PARSE_ERROR, "undecodable request");
    }
    if (call === null || typeof call !== "object" || typeof call.method !== "string") {
      return failure(null, INVALID_REQUEST, "not a request");
    }
    if (call.id === undefined) return empty(202);
    switch (call.method) {
      case "initialize":
        return answer(call.id, {
          protocolVersion: call.params?.protocolVersion ?? PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: ACT_SURFACE_NAME, version: SURFACE_VERSION },
        });
      case "ping":
        return answer(call.id, {});
      case "tools/list":
        return answer(call.id, { tools: mount.tools });
      case "tools/call": {
        const outcome = await this.elect(mount, String(call.params?.name), call.params?.arguments ?? {});
        return answer(call.id, {
          content: [{ type: "text", text: bounded(outcome.text) }],
          ...(outcome.refused ? { isError: true } : {}),
        });
      }
      default:
        return failure(call.id, METHOD_NOT_FOUND, `unknown method ${call.method}`);
    }
  }

  private async elect(mount: Mount, tool: string, input: unknown): Promise<ActOutcome> {
    const act = mount.acts.get(tool);
    if (act === undefined) return refusedAct(ACT_NOT_GRANTED, tool);
    mount.elections += 1;
    try {
      return await mount.embody(act, input);
    } catch (error) {
      this.log(`act ${act} not embodied: ${String(error)}`);
      return refusedAct(TRANSPORT_FAULT, act);
    }
  }
}
