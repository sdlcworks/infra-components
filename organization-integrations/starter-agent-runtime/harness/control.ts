import { z } from "zod";

const PROTOCOL_VERSION = "2";
const PROTOCOL_HEADER = "x-t3-orchestration-protocol";
const CONTROL_PATH = `/ws?orchestrationProtocol=${PROTOCOL_VERSION}`;
const THREADS_PATH = "/api/orchestration/threads";
const DISPATCH_METHOD = "orchestration.dispatchCommand";
const PROJECT_METHOD = "projects.mutate";
const ANSWER_TIMEOUT_MS = 30_000;
const HTTP_UNAUTHORIZED = 401;
const DETAIL_LIMIT = 500;

const Run = z.object({ id: z.string(), userMessageId: z.string(), status: z.string() }).passthrough();
const TurnItem = z.object({
  type: z.string(),
  runId: z.string().nullable().optional(),
  text: z.string().optional(),
  failure: z.object({ code: z.string().nullable().optional(), message: z.string().optional() }).passthrough().optional(),
}).passthrough();
const ThreadSnapshot = z.object({
  projection: z.object({ runs: z.array(Run), turnItems: z.array(TurnItem) }).passthrough(),
}).passthrough();
export type HarnessRun = z.infer<typeof Run>;
export type HarnessTurnItem = z.infer<typeof TurnItem>;
export type HarnessThread = z.infer<typeof ThreadSnapshot>["projection"];

const Frame = z.object({
  _tag: z.string(),
  requestId: z.union([z.string(), z.number()]).optional(),
  exit: z.object({ _tag: z.string(), value: z.unknown().optional(), cause: z.unknown().optional() }).passthrough().optional(),
}).passthrough();
const Cause = z.array(z.object({ error: z.object({ message: z.string() }).passthrough() }).passthrough()).min(1);

export class ControlRefused extends Error {}

type Waiting = { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
type Connection = { socket: WebSocket; bearer: string };
type AuthorizedSocket = new (url: string, options: { headers: Record<string, string> }) => WebSocket;

function refusalOf(cause: unknown): ControlRefused {
  const parsed = Cause.safeParse(cause);
  return new ControlRefused(parsed.success
    ? parsed.data.map(({ error }) => error.message).join("; ")
    : JSON.stringify(cause ?? null).slice(0, DETAIL_LIMIT));
}

export class HarnessControl {
  private connecting: Promise<Connection> | undefined;
  private readonly waiting = new Map<string, Waiting>();
  private sequence = 0;

  constructor(private readonly origin: string, private readonly mint: () => Promise<string>) {}

  dispatch(command: Record<string, unknown>): Promise<unknown> {
    return this.request(DISPATCH_METHOD, command);
  }

  mutateProject(command: Record<string, unknown>): Promise<unknown> {
    return this.request(PROJECT_METHOD, command);
  }

  async thread(threadId: string): Promise<HarnessThread> {
    let response = await this.readThread(threadId);
    if (response.status === HTTP_UNAUTHORIZED) {
      this.close();
      response = await this.readThread(threadId);
    }
    if (!response.ok) throw new Error(`thread snapshot answered ${response.status}`);
    return ThreadSnapshot.parse(await response.json()).projection;
  }

  close(): void {
    const { connecting } = this;
    this.connecting = undefined;
    connecting?.then(({ socket }) => socket.close(), () => undefined);
    this.abandon(new Error("control connection closed"));
  }

  private async readThread(threadId: string): Promise<Response> {
    const { bearer } = await this.connection();
    return fetch(`${this.origin}${THREADS_PATH}/${encodeURIComponent(threadId)}`, {
      headers: { authorization: `Bearer ${bearer}`, [PROTOCOL_HEADER]: PROTOCOL_VERSION },
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    });
  }

  private async request(tag: string, payload: Record<string, unknown>): Promise<unknown> {
    const { socket } = await this.connection();
    const id = String(++this.sequence);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`${tag} was not answered in time`));
      }, ANSWER_TIMEOUT_MS);
      this.waiting.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  }

  private connection(): Promise<Connection> {
    if (this.connecting === undefined) {
      const connecting = this.connect(() => {
        if (this.connecting === connecting) this.close();
      });
      this.connecting = connecting;
      connecting.catch(() => {
        if (this.connecting === connecting) this.connecting = undefined;
      });
    }
    return this.connecting;
  }

  private async connect(lost: () => void): Promise<Connection> {
    const bearer = await this.mint();
    const address = `${this.origin.replace(/^http/, "ws")}${CONTROL_PATH}`;
    const socket = new (WebSocket as unknown as AuthorizedSocket)(address, { headers: { authorization: `Bearer ${bearer}` } });
    socket.addEventListener("message", (event) => this.hear(socket, String(event.data)));
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("close", (event) => {
        reject(new Error(`control connection refused: ${event.reason || event.code}`));
        lost();
      }, { once: true });
    });
    return { socket, bearer };
  }

  private hear(socket: WebSocket, data: string): void {
    const heard = Frame.safeParse(JSON.parse(data));
    if (!heard.success) return;
    const frame = heard.data;
    if (frame._tag === "Ping") {
      socket.send(JSON.stringify({ _tag: "Pong" }));
      return;
    }
    if (frame._tag !== "Exit" || frame.exit === undefined) return;
    const id = String(frame.requestId);
    const waiting = this.waiting.get(id);
    if (waiting === undefined) return;
    this.waiting.delete(id);
    clearTimeout(waiting.timer);
    if (frame.exit._tag === "Success") waiting.resolve(frame.exit.value);
    else waiting.reject(refusalOf(frame.exit.cause));
  }

  private abandon(error: Error): void {
    for (const { reject, timer } of [...this.waiting.values()]) {
      clearTimeout(timer);
      reject(error);
    }
    this.waiting.clear();
  }
}
