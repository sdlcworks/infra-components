import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { ACT_SURFACE_NAME } from "../bridge/bridge.ts";
import type { StarterCapacity } from "../catalogue.ts";
import { TRANSCRIPT_FILE } from "../conductor/telling-text.ts";
import { endedInRefusal, readConsumption, SESSIONS_DIRECTORY } from "./consumption.ts";
import { ControlRefused, HarnessControl, type HarnessRun, type HarnessThread } from "./control.ts";
import type { EmbodimentHarness, Expression, Material, Telling, ThreadCharge } from "./face.ts";
import { seed, SUPPORTED_LABELS, type AgentPaths, type Seeded } from "./seeding.ts";
import { emptyDirectory, HarnessServer, type HarnessCharge } from "./server.ts";
import { HarnessSettings, ownedDirectory, writeOwned } from "./settings.ts";

export type HarnessLimits = {
  tellingCeilingMs: number;
  tellingConcurrency: number;
  snapshotPollMs: number;
  seedingRetryMs: number;
  seedingPatienceMs: number;
  homeByteLimit: number;
  establishBackoffMs: number;
};

export const TELLING_CEILING_MS = 1_800_000;
export const TELLING_CONCURRENCY = 4;
const LIMITS: HarnessLimits = {
  tellingCeilingMs: TELLING_CEILING_MS,
  tellingConcurrency: TELLING_CONCURRENCY,
  snapshotPollMs: 1_000,
  seedingRetryMs: 250,
  seedingPatienceMs: 30_000,
  homeByteLimit: 512 * 1024 * 1024,
  establishBackoffMs: 5_000,
};

export type ServerSeat = Pick<HarnessServer, "origin" | "establish" | "answers" | "bearer" | "onExit" | "stop">;
export type SealedHarnessOptions = HarnessCharge & {
  starterCognitionUrl: string;
  openrouterWireModel?: string;
  log(line: string): void;
  limits?: Partial<HarnessLimits>;
  server?(settings: HarnessSettings): ServerSeat;
};

const AGENTS_DIRECTORY = "agents";
const UNSEEDED_INSTANCE = "claudeAgent";
const UNSEEDED_MODEL = "unseeded";
const ALREADY_EXISTS = "already exists";
const NOT_LIVE_YET = ["is disabled for project", "No orchestration provider adapter is registered"];
const ACTIVE = new Set(["queued", "preparing", "starting", "running", "waiting"]);
const COMPLETED = "completed";
const ERROR_ITEM = "error";
const ANSWER_ITEM = "assistant_message";
const CREDENTIAL_REFUSALS = new Set(["api_error_401", "api_error_403"]);

const permissionsOf = (home: string) => ({
  permissions: {
    allow: [`mcp__${ACT_SURFACE_NAME}`, "Edit(./**)"],
    deny: [
      "Bash", "WebFetch", "WebSearch", "Task", "Agent", "mcp__t3-code",
      `Read(/${home}/**)`, "Read(//proc/**)", "Read(//var/**)", "Read(//etc/**)", "Read(//root/**)",
    ],
  },
});

function derivedId(kind: string, key: string, ordinal: number): string {
  const digest = createHash("sha256").update(JSON.stringify([kind, key, ordinal])).digest("hex");
  return [digest.slice(0, 8), digest.slice(8, 12), `8${digest.slice(13, 16)}`, `8${digest.slice(17, 20)}`, digest.slice(20, 32)].join("-");
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const settle = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", settle);
      resolve();
    };
    const timer = setTimeout(settle, ms);
    signal.addEventListener("abort", settle, { once: true });
  });
}

async function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abandon!: () => void;
  const abandoned = new Promise<never>((_resolve, reject) => {
    abandon = () => reject(signal.reason);
    signal.addEventListener("abort", abandon, { once: true });
  });
  try {
    return await Promise.race([work, abandoned]);
  } finally {
    signal.removeEventListener("abort", abandon);
  }
}

async function bytesUnder(directory: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(directory, { recursive: true }).catch(() => [])) {
    bytes += await lstat(path.join(directory, entry)).then((stat) => stat.size, () => 0);
  }
  return bytes;
}

class Slots {
  private readonly queue: (() => void)[] = [];
  private free: number;

  constructor(count: number) {
    this.free = count;
  }

  async take(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.free > 0) {
      this.free -= 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const granted = () => {
        signal.removeEventListener("abort", abandoned);
        resolve();
      };
      const abandoned = () => {
        this.queue.splice(this.queue.indexOf(granted), 1);
        reject(signal.reason);
      };
      this.queue.push(granted);
      signal.addEventListener("abort", abandoned, { once: true });
    });
  }

  give(): void {
    const next = this.queue.shift();
    if (next === undefined) this.free += 1;
    else next();
  }
}

export class SealedHarness implements EmbodimentHarness {
  private readonly limits: HarnessLimits;
  private readonly settings: HarnessSettings;
  private readonly server: ServerSeat;
  private readonly control: HarnessControl;
  private readonly slots: Slots;
  private readonly charges = new Map<string, ThreadCharge>();
  private readonly created = new Map<string, Promise<void>>();
  private readonly telling = new Map<string, Promise<unknown>>();
  private readonly stopping = new AbortController();
  private lost = new AbortController();
  private standing: Promise<void> = Promise.reject(new Error("harness not started"));
  private established = false;

  constructor(private readonly options: SealedHarnessOptions) {
    this.standing.catch(() => undefined);
    this.limits = { ...LIMITS, ...options.limits };
    this.settings = new HarnessSettings(options.home, options.uid);
    this.server = options.server?.(this.settings) ?? new HarnessServer(options, this.settings);
    this.control = new HarnessControl(this.server.origin, () => this.server.bearer());
    this.slots = new Slots(this.limits.tellingConcurrency);
    this.server.onExit(() => {
      this.options.log("harness exited");
      this.reestablish();
    });
  }

  async start(): Promise<void> {
    this.standing = this.server.establish();
    this.standing.catch(() => undefined);
    await this.standing;
    this.established = true;
  }

  async healthy(): Promise<boolean> {
    return this.established && await this.server.answers();
  }

  async stop(): Promise<void> {
    this.established = false;
    this.stopping.abort(new Error("harness stopped"));
    this.lost.abort(new Error("harness stopped"));
    await Promise.allSettled(this.telling.values());
    this.control.close();
    await this.server.stop();
  }

  supports(providerLabel: string): boolean {
    return SUPPORTED_LABELS.includes(providerLabel);
  }

  async charge(charge: ThreadCharge): Promise<void> {
    this.charges.set(charge.agentId, charge);
    await this.settings.mount(charge.agentId, charge.surface);
    await this.standing;
    await this.embody(charge.agentId)
      .catch((error) => this.options.log(`agent ${charge.agentId} thread: ${String(error)}`));
  }

  async retire(agentId: string): Promise<void> {
    if (!this.charges.delete(agentId)) return;
    await this.telling.get(agentId);
    this.created.delete(agentId);
    await this.settings.unmount(agentId);
    try {
      if (this.established) {
        await this.control.mutateProject({ type: "project.delete", commandId: randomUUID(), projectId: agentId, force: true });
      }
    } finally {
      for (const directory of [this.pathsOf(agentId).workspace, this.interiorOf(agentId)]) {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }

  async converse(agentId: string, material: Material, capacity: StarterCapacity, telling: Telling, signal: AbortSignal): Promise<Expression> {
    try {
      await this.slots.take(signal);
    } catch {
      return { outcome: "stopped" };
    }
    const told = this.told(agentId, material, capacity, telling, signal);
    this.telling.set(agentId, told);
    try {
      return await told;
    } finally {
      this.telling.delete(agentId);
      this.slots.give();
      void this.renewWhenGrown();
    }
  }

  private async told(agentId: string, material: Material, capacity: StarterCapacity, telling: Telling, signal: AbortSignal): Promise<Expression> {
    const ceiling = AbortSignal.timeout(this.limits.tellingCeilingMs);
    try {
      await within(this.standing, AbortSignal.any([signal, ceiling]));
      const ending = AbortSignal.any([signal, ceiling, this.lost.signal]);
      await within(this.embody(agentId), ending);
      return await this.tell(agentId, material, capacity, telling, ending);
    } catch (error) {
      if (signal.aborted) return { outcome: "stopped" };
      if (ceiling.aborted) return { outcome: "unavailable", detail: `telling ended at its ceiling of ${this.limits.tellingCeilingMs}ms` };
      return { outcome: "unavailable", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  private async tell(agentId: string, material: Material, capacity: StarterCapacity, telling: Telling, ending: AbortSignal): Promise<Expression> {
    const paths = this.pathsOf(agentId);
    const seeded = seed(agentId, material, capacity, {
      paths,
      starterCognitionUrl: this.options.starterCognitionUrl,
      ...(this.options.openrouterWireModel ? { openrouterWireModel: this.options.openrouterWireModel } : {}),
    });
    const place = await this.placeOf(agentId, telling.key);
    if (place.completed !== undefined) return this.expressed(place.thread, place.completed, seeded.model);
    await emptyDirectory(paths.workspace);
    await emptyDirectory(path.join(paths.configDir, SESSIONS_DIRECTORY));
    if (telling.transcript !== undefined) {
      await writeOwned(path.join(paths.workspace, TRANSCRIPT_FILE), telling.transcript, this.options.uid);
    }
    const messageId = derivedId("message", telling.key, place.ordinal);
    try {
      await this.settings.seed(seeded.instanceId, seeded.instance);
      await this.dispatch(agentId, telling, place.ordinal, seeded, capacity, ending);
      const expression = await this.follow(agentId, messageId, seeded.model, ending);
      if (expression.outcome === "unavailable" && await endedInRefusal(paths.configDir)) return { outcome: "refused-by-model" };
      if (expression.outcome !== "answered") return expression;
      const consumption = await readConsumption(paths.configDir);
      return { ...expression, ...(consumption ? { consumption } : {}) };
    } catch (error) {
      await this.interrupt(agentId, messageId);
      throw error;
    } finally {
      await this.settings.unseed(seeded.instanceId)
        .catch((error) => this.options.log(`agent ${agentId} unseeding: ${String(error)}`));
    }
  }

  private async placeOf(agentId: string, key: string): Promise<{ thread: HarnessThread; ordinal: number; completed?: HarnessRun }> {
    const thread = await this.control.thread(agentId);
    for (let ordinal = 0; ; ordinal += 1) {
      const messageId = derivedId("message", key, ordinal);
      const run = thread.runs.find(({ userMessageId }) => userMessageId === messageId);
      if (run === undefined) return { thread, ordinal };
      if (run.status === COMPLETED) return { thread, ordinal, completed: run };
    }
  }

  private async dispatch(
    agentId: string,
    telling: Telling,
    ordinal: number,
    { instanceId, model }: Seeded,
    capacity: StarterCapacity,
    ending: AbortSignal,
  ): Promise<void> {
    const command = {
      type: "message.dispatch",
      commandId: derivedId("command", telling.key, ordinal),
      messageId: derivedId("message", telling.key, ordinal),
      threadId: agentId,
      text: telling.text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      freshContext: true,
      dispatchMode: { type: "queue_after_active" },
      modelSelection: { instanceId, model, options: [{ id: "effort", value: capacity.effort }] },
    };
    const patience = Date.now() + this.limits.seedingPatienceMs;
    while (true) {
      try {
        await within(this.control.dispatch(command), ending);
        return;
      } catch (error) {
        ending.throwIfAborted();
        const notLiveYet = error instanceof ControlRefused && NOT_LIVE_YET.some((refusal) => error.message.includes(refusal));
        if (!notLiveYet || Date.now() > patience) throw error;
      }
      await pause(this.limits.seedingRetryMs, ending);
    }
  }

  private async follow(agentId: string, messageId: string, model: string, ending: AbortSignal): Promise<Expression> {
    while (true) {
      await pause(this.limits.snapshotPollMs, ending);
      ending.throwIfAborted();
      const thread = await this.control.thread(agentId);
      const run = thread.runs.find(({ userMessageId }) => userMessageId === messageId);
      if (run !== undefined && !ACTIVE.has(run.status)) return this.expressed(thread, run, model);
    }
  }

  private async interrupt(agentId: string, messageId: string): Promise<void> {
    if (this.lost.signal.aborted) return;
    try {
      const run = (await this.control.thread(agentId)).runs.find(({ userMessageId }) => userMessageId === messageId);
      if (run === undefined || !ACTIVE.has(run.status)) return;
      await this.control.dispatch({ type: "run.interrupt", commandId: randomUUID(), threadId: agentId, runId: run.id });
    } catch (error) {
      this.options.log(`agent ${agentId} interruption: ${String(error)}`);
    }
  }

  private expressed(thread: HarnessThread, run: HarnessRun, model: string): Expression {
    const items = thread.turnItems.filter(({ runId }) => runId === run.id);
    if (run.status === COMPLETED) {
      const answer = items.filter(({ type }) => type === ANSWER_ITEM).pop();
      return answer?.text === undefined
        ? { outcome: "unavailable", detail: "the run completed without an answer" }
        : { outcome: "answered", text: answer.text, model };
    }
    const failure = items.filter(({ type }) => type === ERROR_ITEM).pop()?.failure;
    if (failure?.code !== undefined && failure.code !== null && CREDENTIAL_REFUSALS.has(failure.code)) {
      return { outcome: "credential-refused" };
    }
    return { outcome: "unavailable", detail: failure?.message ?? `the run ended ${run.status}` };
  }

  private embody(agentId: string): Promise<void> {
    let creating = this.created.get(agentId);
    if (creating === undefined) {
      creating = this.create(agentId);
      this.created.set(agentId, creating);
      creating.catch(() => {
        if (this.created.get(agentId) === creating) this.created.delete(agentId);
      });
    }
    return creating;
  }

  private async create(agentId: string): Promise<void> {
    const charge = this.charges.get(agentId);
    if (charge === undefined) throw new Error(`agent ${agentId} is not charged`);
    const { uid, home } = this.options;
    const paths = this.pathsOf(agentId);
    for (const directory of [paths.workspace, path.join(home, AGENTS_DIRECTORY), this.interiorOf(agentId), paths.configDir]) {
      await ownedDirectory(directory, uid);
    }
    await writeOwned(paths.charterFile, charge.charter, uid);
    await writeOwned(paths.permissionsFile, JSON.stringify(permissionsOf(home)), uid);
    await this.unlessExisting(this.control.mutateProject({
      type: "project.create",
      commandId: randomUUID(),
      projectId: agentId,
      title: agentId,
      workspaceRoot: paths.workspace,
    }));
    await this.unlessExisting(this.control.dispatch({
      type: "thread.create",
      commandId: randomUUID(),
      threadId: agentId,
      projectId: agentId,
      title: agentId,
      createdBy: "user",
      creationSource: "web",
      modelSelection: { instanceId: UNSEEDED_INSTANCE, model: UNSEEDED_MODEL },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    }));
  }

  private async unlessExisting(creation: Promise<unknown>): Promise<void> {
    try {
      await creation;
    } catch (error) {
      if (!(error instanceof ControlRefused) || !error.message.includes(ALREADY_EXISTS)) throw error;
    }
  }

  private async renewWhenGrown(): Promise<void> {
    const bytes = await bytesUnder(this.options.home);
    if (bytes <= this.limits.homeByteLimit || this.telling.size > 0 || !this.established) return;
    this.options.log(`harness home holds ${bytes} bytes and is emptied`);
    this.reestablish();
  }

  private reestablish(): void {
    if (this.stopping.signal.aborted) return;
    this.established = false;
    this.lost.abort(new Error("the harness was established again"));
    this.lost = new AbortController();
    this.created.clear();
    this.control.close();
    this.standing = this.establishAgain();
    this.standing.catch(() => undefined);
  }

  private async establishAgain(): Promise<void> {
    while (true) {
      this.stopping.signal.throwIfAborted();
      try {
        await this.server.establish();
        this.established = true;
        break;
      } catch (error) {
        this.options.log(`harness establishment: ${String(error)}`);
        await pause(this.limits.establishBackoffMs, this.stopping.signal);
      }
    }
    for (const agentId of this.charges.keys()) {
      await this.embody(agentId).catch((error) => this.options.log(`agent ${agentId} thread: ${String(error)}`));
    }
  }

  private interiorOf(agentId: string): string {
    return path.join(this.options.home, AGENTS_DIRECTORY, agentId);
  }

  private pathsOf(agentId: string): AgentPaths {
    const interior = this.interiorOf(agentId);
    return {
      workspace: path.join(this.options.work, agentId),
      configDir: path.join(interior, "config"),
      charterFile: path.join(interior, "charter.md"),
      permissionsFile: path.join(interior, "permissions.json"),
    };
  }
}
