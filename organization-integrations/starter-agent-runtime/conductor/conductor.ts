import { createHash } from "node:crypto";
import { resolveCapacity, type StarterCapacity } from "../catalogue.ts";
import { actTools } from "./acting.ts";
import { ALLOCATED, allocationAttestation, clampCapacity, judgeAllocation, type AllocationVerdict } from "./allocation.ts";
import type { Charge } from "./charge.ts";
import { cognitionFor, openConversation, type Acting, type Cognition, type CognitionAnswer, type Material } from "./cognition.ts";
import { addressedAbove, composeTurn, CONSOLE_MESSAGE_STRUCTURE, occasionAbove, type ReasoningTurn } from "./context.ts";
import type { AgentInterior, InteriorStore } from "./interior.ts";
import { PACING, retryDelayMs, type Pacing } from "./pacing.ts";
import { actHeadline, Presence } from "./presence.ts";
import { TRANSPORT_FAULT, type ActOutcome, type Answer, type IntentName, type PlatformClient, type Refusal } from "./platform.ts";
import {
  ACT_NOT_GRANTED,
  ACT_SURFACE_LACKS_ATTENTION,
  Embodiment,
  EmbodimentRefused,
  heartbeatSeconds,
  IDENTITY_EXPIRED,
  performAttentionDuty,
  Standing,
  StandingRefused,
} from "./seam.ts";
import { judgeEvent, judgeParticipation } from "./telling.ts";
import {
  AppendAnswer,
  HistoryAnswer,
  ThreadListAnswer,
  ThreadProjection,
  type DeliveredEvent,
  type CarriageFrame,
  type ExecutionEnvelope,
  type MessageView,
  type PendingDemand,
} from "./wire.ts";

export const DELIVERY_WINDOW_SECONDS = 300;
export const LEASE_WITHDRAWN_NOTICE = "I can't answer right now: this organization's AI provider credential for me has been withdrawn.";
export const COGNITION_UNAVAILABLE_NOTICE = "I couldn't reach my AI provider just now. Please ask again in a moment.";
export const MODEL_REFUSAL_NOTICE = "I can't help with that request.";
export const STOP_KINDS = [
  "agent_terminal",
  "agent_not_found",
  "agent_foreign_runtime",
  "identity_lineage_revoked",
  "identity_grant_ended",
  "identity_lineage_displaced",
] as const;

const NOT_CLAIMABLE = "agent_not_claimable";
const LEASE_WITHDRAWN = "agent_lease_withdrawn";
const CURSOR_INVALID = "notification_cursor_invalid";
const NOTICE_MODEL = "notice";
const APPEND_KEY_PREFIX = "starter-agent-runtime";
const LOCAL_MESSAGE_PREFIX = "starter";
const CONCLUSION_DEMANDED = "conclusion-demanded";
const HISTORY_PAGE_LIMIT = 200;
const THREAD_LIST_PAGE_SIZE = 100;
const MS_PER_SECOND = 1000;
const DETAIL_LIMIT = 240;
const SLOW_SWEEP_MS = 10_000;
const PASSED_CURSOR_PERSIST_MS = 60_000;
const ELSEWHERE_HELD_MS = 600_000;
const SUBSCRIBE_ACT = "conversation.subscribe";

export type ThreadMessageContent = {
  schema: typeof CONSOLE_MESSAGE_STRUCTURE;
  local_message_id: string;
  role: "assistant";
  text: string;
  model: string;
  authored_at: number;
};

type Consumption = { provider_label: string; model: string; input_tokens: number; output_tokens: number };

export function replyContent(
  text: string,
  model: string,
  agentId: string,
  threadId: string,
  includedFrontier: number,
): ThreadMessageContent {
  return {
    schema: CONSOLE_MESSAGE_STRUCTURE,
    local_message_id: `${LOCAL_MESSAGE_PREFIX}-${agentId}-${threadId}-${includedFrontier}`,
    role: "assistant",
    text,
    model,
    authored_at: Date.now(),
  };
}

export function replyIdentity(
  agentId: string,
  threadId: string,
  includedFrontier: number,
): { append_key: string; append_meaning_identity: string } {
  const key = `${APPEND_KEY_PREFIX}:${agentId}:${threadId}:${includedFrontier}`;
  return { append_key: key, append_meaning_identity: createHash("sha256").update(key).digest("hex") };
}

const isStopKind = (kind: string) => (STOP_KINDS as readonly string[]).includes(kind);
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

class AgentStopped extends Error {}

type SweptRow = { thread_id: string; created_at?: string; last_activity_at?: string };

const recencyOf = (row: SweptRow) => {
  const stamp = Date.parse(row.last_activity_at ?? row.created_at ?? "");
  return Number.isNaN(stamp) ? Number.NEGATIVE_INFINITY : stamp;
};

export function sweepOrder(rows: SweptRow[]): string[] {
  return [...rows].reverse().sort((a, b) => recencyOf(b) - recencyOf(a)).map((row) => row.thread_id);
}

export function chargedCognition(charge: Charge, opts?: { anthropicFetch?: typeof fetch }): (label: string) => Cognition | null {
  return (label) => cognitionFor(label, { ...opts, ...(charge.openrouterWireModel ? { openrouterWireModel: charge.openrouterWireModel } : {}) });
}

type Deps = {
  charge: Charge;
  client: PlatformClient;
  store: InteriorStore;
  cognition?: (label: string) => Cognition | null;
  log?: (line: string) => void;
  pacing?: Partial<Pacing>;
};

type RunDeps = Required<Omit<Deps, "pacing">> & { pacing: Pacing };

class AgentRun {
  private readonly stop = new AbortController();
  private material: Material | undefined;
  private consumption: Consumption | undefined;
  private allocation: AllocationVerdict | undefined;
  private allocationPending: object | undefined;
  private embodiment!: Embodiment;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private passedCursor: string | undefined;
  private cursorPersistedAt = 0;
  private readonly elsewhere = new Map<string, number>();
  private presence: Presence | undefined;

  constructor(
    private readonly agentId: string,
    private readonly deps: RunDeps,
    private readonly standing: Standing,
    shutdown: AbortSignal,
  ) {
    shutdown.addEventListener("abort", () => this.stop.abort(), { once: true });
    if (shutdown.aborted) this.stop.abort();
  }

  private get agent(): AgentInterior {
    const agent = this.deps.store.read().agents[this.agentId];
    if (agent === undefined) throw new AgentStopped();
    return agent;
  }

  private get envelope(): ExecutionEnvelope {
    return this.agent.envelope;
  }

  async run(): Promise<void> {
    try {
      await this.embody();
      while (!this.stop.signal.aborted && !this.stopped) await this.deliverOnce();
    } catch (error) {
      if (!(error instanceof AgentStopped)) this.deps.log(`agent ${this.agentId} halted: ${String(error)}`);
    } finally {
      this.stopped = true;
      if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
      this.material = undefined;
      this.presence?.close();
    }
  }

  private async embody(): Promise<void> {
    const agent = this.agent;
    const redeemed = await Embodiment.redeem(this.deps.client, this.deps.store, agent.envelope, agent.admitted_at);
    if (!redeemed.ok) {
      if (!isStopKind(redeemed.refusal.kind)) {
        await this.standing.attest(this.agentId, "faulted", { fact: `embodiment-refused:${redeemed.refusal.kind}` });
      }
      return this.finish();
    }
    this.embodiment = redeemed.value;
    this.presence = this.carriedPresence();
    if (!agent.attention_attached) {
      const duty = await performAttentionDuty(this.deps.client, this.embodiment, this.envelope);
      if (!duty.ok) {
        if (duty.refusal.kind === ACT_SURFACE_LACKS_ATTENTION) return this.fault(ACT_SURFACE_LACKS_ATTENTION);
        return this.refused(duty.refusal);
      }
      await this.deps.store.update((draft) => {
        draft.agents[this.agentId]!.attention_attached = true;
      });
    }
    const verdict = await this.allocate();
    await this.beat();
    this.heartbeat = setInterval(() => {
      this.beat().catch((error) => this.deps.log(`agent ${this.agentId} heartbeat: ${String(error)}`));
    }, heartbeatSeconds(this.envelope.attest_bound_seconds) * MS_PER_SECOND);
    if (verdict?.verdict === ALLOCATED) {
      const began = Date.now();
      const swept = await this.sweep();
      const took = Date.now() - began;
      if (took > SLOW_SWEEP_MS) this.deps.log(`agent ${this.agentId} sweep took ${took}ms over ${swept} threads`);
    }
  }

  private carriedPresence(): Presence | undefined {
    if (!this.embodiment.allows(SUBSCRIBE_ACT)) {
      this.deps.log(`agent ${this.agentId} presence: withheld (${SUBSCRIBE_ACT} not granted)`);
      return undefined;
    }
    const carry = async (send: (bearer: string) => Promise<Answer<void>>): Promise<Answer<void>> => {
      try {
        return await this.embodiment.carry(send);
      } catch (error) {
        if (error instanceof EmbodimentRefused) return { ok: false, refusal: { kind: error.kind, message: "", status: 0 } };
        throw error;
      }
    };
    this.deps.log(`agent ${this.agentId} presence: carried`);
    return new Presence({
      relay: (frame: CarriageFrame) =>
        carry((bearer) => this.deps.client.relayFrame(this.envelope.project_name, frame, bearer)),
      establish: (threadId: string, after: number) =>
        carry((bearer) => this.deps.client.establishStanding(this.envelope.project_name, threadId, after, bearer, this.stop.signal)),
    }, { log: (line) => this.deps.log(`agent ${this.agentId} ${line}`) });
  }

  private async sweep(): Promise<number> {
    if (!this.embodiment.allows("conversation.read")) return 0;
    const agent = this.agent;
    const known = Object.keys(agent.frontier);
    if (agent.cursor !== undefined && known.length > 0) return this.sweepThreads(known);
    if (!this.embodiment.allows("conversation.list")) return 0;
    let after: string | undefined;
    const rows: SweptRow[] = [];
    while (!this.stop.signal.aborted && !this.stopped) {
      const page = await this.embodied<ThreadListAnswer>("conversation.list", {
        project_name: this.envelope.project_name,
        ...(after !== undefined ? { after_thread_id: after } : {}),
      }, ThreadListAnswer);
      if (!page.ok) {
        this.deps.log(`agent ${this.agentId} sweep list refused: ${page.refusal.kind}`);
        break;
      }
      const threads = page.value.threads ?? [];
      rows.push(...threads);
      if (threads.length < THREAD_LIST_PAGE_SIZE) break;
      after = threads[threads.length - 1]!.thread_id;
    }
    return this.sweepThreads(sweepOrder(rows));
  }

  private async sweepThreads(threadIds: string[]): Promise<number> {
    let swept = 0;
    for (const threadId of threadIds) {
      if (this.stop.signal.aborted || this.stopped) return swept;
      swept += 1;
      const answered = await this.reply(threadId);
      if (answered !== null) await this.persistFrontier(threadId, answered);
    }
    return swept;
  }

  private async beat(): Promise<void> {
    if (this.stopped) return;
    const consumption = this.consumption;
    const allocation = this.allocationPending;
    this.consumption = undefined;
    this.allocationPending = undefined;
    const extra = { ...(consumption ? { consumption } : {}), ...(allocation ? { allocation } : {}) };
    const answer = await this.standing.attest(this.agentId, "heartbeat", Object.keys(extra).length > 0 ? extra : undefined);
    if (!answer.ok) {
      if (allocation !== undefined && this.allocationPending === undefined) this.allocationPending = allocation;
      if (isStopKind(answer.refusal.kind)) await this.finish().catch(() => undefined);
    }
  }

  private async allocate(): Promise<AllocationVerdict | undefined> {
    const read = await this.standing.scopeProvisions();
    if (!read.ok) {
      if (isStopKind(read.refusal.kind)) return this.finish();
      this.deps.log(`agent ${this.agentId} scope provision read refused: ${read.refusal.kind}`);
      return this.allocation;
    }
    const envelope = this.envelope;
    const verdict = judgeAllocation(read.value, {
      projectId: envelope.project_id,
      ...(envelope.branch_id ? { systemBranchId: envelope.branch_id } : {}),
      ...(envelope.binder_principal_id ? { principalId: envelope.binder_principal_id } : {}),
    });
    const prior = this.allocation;
    if (prior === undefined || prior.verdict !== verdict.verdict || prior.revisionWitness !== verdict.revisionWitness) {
      this.allocationPending = allocationAttestation(verdict);
    }
    this.allocation = verdict;
    return verdict;
  }

  private async finish(): Promise<never> {
    this.stopped = true;
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    this.material = undefined;
    this.stop.abort();
    await this.deps.store.update((draft) => {
      delete draft.agents[this.agentId];
    });
    throw new AgentStopped();
  }

  private async fault(fact: string): Promise<never> {
    this.stopped = true;
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    await this.standing.attest(this.agentId, "faulted", { fact });
    return this.finish();
  }

  private async refused(refusal: Refusal): Promise<never> {
    if (isStopKind(refusal.kind)) return this.finish();
    throw new Error(`refused:${refusal.kind}:${refusal.message}`);
  }

  private async embodied<T>(intent: IntentName, input: Record<string, unknown>, schema: Parameters<Embodiment["act"]>[2]): Promise<Answer<T>> {
    if (!this.embodiment.allows(intent)) return this.fault(`act-not-granted:${intent}`);
    let answer: Answer<T>;
    try {
      answer = await this.embodiment.act<T>(intent, input, schema);
    } catch (error) {
      if (error instanceof EmbodimentRefused && isStopKind(error.kind)) return this.finish();
      throw error;
    }
    if (!answer.ok && isStopKind(answer.refusal.kind)) return this.finish();
    return answer;
  }

  private acting(threadId: string, anchor: number | undefined): Acting {
    const available = this.envelope.available_acts ?? [];
    const { tools, acts } = actTools(available);
    return {
      tools,
      act: async (tool, input) => {
        const actName = acts.get(tool);
        const granted = actName === undefined ? undefined : available.find((act) => act.name === actName);
        if (granted === undefined) return this.perform(actName ?? tool, input);
        this.presence?.engage(threadId, "acting", { headline: actHeadline(granted), anchor });
        try {
          return await this.perform(granted.name, input);
        } finally {
          this.presence?.engage(threadId, "thinking", { anchor });
        }
      },
    };
  }

  private async perform(act: string, input: unknown): Promise<ActOutcome> {
    let answer: Answer<ActOutcome>;
    try {
      answer = await this.embodiment.perform(act, input);
    } catch (error) {
      if (error instanceof EmbodimentRefused && isStopKind(error.kind)) return this.finish();
      throw error;
    }
    if (answer.ok) return answer.value;
    if (isStopKind(answer.refusal.kind)) return this.finish();
    if (answer.refusal.kind !== ACT_NOT_GRANTED) this.deps.log(`agent ${this.agentId} act ${act} refused: ${answer.refusal.kind}`);
    return { text: JSON.stringify({ rejection_kind: answer.refusal.kind, message: answer.refusal.message }), refused: true };
  }

  private async deliverOnce(): Promise<void> {
    if (!this.embodiment.allows("notification.deliver")) return this.fault("act-not-granted:notification.deliver");
    const { deliveryBackoffInitialMs, deliveryBackoffCeilingMs } = this.deps.pacing;
    let backoff = deliveryBackoffInitialMs;
    while (!this.stop.signal.aborted && !this.stopped) {
      const cursor = this.passedCursor ?? this.agent.cursor;
      let bearer: string;
      try {
        bearer = await this.embodiment.bearer();
      } catch (error) {
        if (error instanceof EmbodimentRefused && isStopKind(error.kind)) return this.finish();
        throw error;
      }
      const input = { ...(cursor !== undefined ? { cursor } : {}), within: { seconds: DELIVERY_WINDOW_SECONDS } };
      let faulted = false;
      for await (const frame of this.deps.client.deliver(input, bearer, this.stop.signal)) {
        if (frame.type === "standing") {
          backoff = deliveryBackoffInitialMs;
        } else if (frame.type === "event") {
          backoff = deliveryBackoffInitialMs;
          await this.handle(frame.delivered);
          if (this.stopped) return;
        } else if (frame.type === "refused") {
          const { kind } = frame.refusal;
          if (isStopKind(kind)) return this.finish();
          if (kind === CURSOR_INVALID) {
            this.passedCursor = undefined;
            await this.deps.store.update((draft) => {
              delete draft.agents[this.agentId]!.cursor;
            });
          } else if (kind === IDENTITY_EXPIRED) {
            this.embodiment.invalidate();
          } else {
            this.deps.log(`agent ${this.agentId} delivery refused: ${kind}`);
            faulted = true;
          }
        }
      }
      if (faulted) {
        await sleep(backoff, this.stop.signal);
        backoff = Math.min(backoff * 2, deliveryBackoffCeilingMs);
      }
    }
  }

  private passCursor(cursor: string): Promise<void> | void {
    this.passedCursor = cursor;
    if (Date.now() - this.cursorPersistedAt < PASSED_CURSOR_PERSIST_MS) return;
    return this.persistCursor(cursor);
  }

  private persistCursor(cursor: string, frontier?: { threadId: string; position: number }): Promise<void> {
    this.passedCursor = cursor;
    this.cursorPersistedAt = Date.now();
    return this.deps.store.update((draft) => {
      const agent = draft.agents[this.agentId];
      if (agent === undefined) return;
      agent.cursor = cursor;
      if (frontier !== undefined) agent.frontier[frontier.threadId] = frontier.position;
    });
  }

  private persistFrontier(threadId: string, position: number): Promise<void> {
    return this.deps.store.update((draft) => {
      const agent = draft.agents[this.agentId];
      if (agent === undefined) return;
      agent.frontier[threadId] = position;
    });
  }

  private async handle(delivered: DeliveredEvent): Promise<void> {
    const agent = this.agent;
    const judgment = judgeEvent(delivered.event, {
      agent_id: this.agentId,
      project_id: agent.envelope.project_id,
      held_identity_id: agent.embodiment.held_identity_id,
      admitted_at: agent.admitted_at,
      frontier: agent.frontier,
    });
    if (judgment.kind === "directive") {
      if (judgment.directive === CONCLUSION_DEMANDED) {
        this.stopped = true;
        if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
        await this.standing.attest(this.agentId, "concluded", { outcome: { reason: CONCLUSION_DEMANDED } });
        return this.finish();
      }
      if (judgment.directive === "revoked") return this.finish();
      this.material = undefined;
      return this.persistCursor(delivered.cursor);
    }
    if (judgment.kind === "ignore") return this.persistCursor(delivered.cursor);
    if ((this.elsewhere.get(judgment.threadId) ?? 0) > Date.now()) return this.passCursor(delivered.cursor);
    const answered = await this.reply(judgment.threadId);
    return this.persistCursor(delivered.cursor, answered === null ? undefined : { threadId: judgment.threadId, position: answered });
  }

  private async reply(threadId: string): Promise<number | null> {
    try {
      const told = await this.tell(threadId);
      if (told === null) return null;
      const appended = await this.embodied<AppendAnswer>("conversation.append", {
        project_name: this.envelope.project_name,
        thread_id: threadId,
        body: {
          content: replyContent(told.text, told.model, this.agentId, threadId, told.frontier),
          content_structure: CONSOLE_MESSAGE_STRUCTURE,
          ...replyIdentity(this.agentId, threadId, told.frontier),
        },
      }, AppendAnswer);
      if (!appended.ok) {
        this.deps.log(`agent ${this.agentId} reply refused: ${appended.refusal.kind}`);
        return null;
      }
      return told.frontier;
    } finally {
      this.presence?.end(threadId);
    }
  }

  private async readThread(threadId: string): Promise<{ thread: ThreadProjection; messages: MessageView[] } | null> {
    const projectName = this.envelope.project_name;
    const read = await this.embodied<ThreadProjection>("conversation.read", { project_name: projectName, thread_id: threadId }, ThreadProjection);
    if (!read.ok) {
      this.deps.log(`agent ${this.agentId} thread read refused: ${read.refusal.kind}`);
      return null;
    }
    const messages = [...(read.value.thread.messages ?? [])];
    const window = resolveCapacity(this.envelope.configuration);
    const limit = window.ok ? window.capacity.history_window_messages : HISTORY_PAGE_LIMIT;
    let lowest = messages.reduce((min, message) => Math.min(min, message.position), Number.POSITIVE_INFINITY);
    const highest = messages.reduce((max, message) => Math.max(max, message.position), 0);
    if (read.value.thread.frontier > highest) {
      let before = messages.length === 0 ? read.value.thread.frontier + 1 : lowest;
      while (messages.length < limit) {
        const page = await this.embodied<HistoryAnswer>("conversation.history", {
          project_name: projectName,
          thread_id: threadId,
          before_position: before,
          limit: HISTORY_PAGE_LIMIT,
        }, HistoryAnswer);
        if (!page.ok) break;
        const items = page.value.items ?? [];
        messages.push(...items);
        lowest = items.reduce((min, message) => Math.min(min, message.position), lowest);
        before = lowest;
        if (!page.value.has_more || items.length === 0) break;
      }
    }
    return { thread: read.value, messages };
  }

  private async tell(threadId: string): Promise<{ text: string; model: string; frontier: number } | null> {
    const truth = await this.readThread(threadId);
    if (truth === null) return null;
    const heldIdentityId = this.agent.embodiment.held_identity_id;
    if (!judgeParticipation(truth.thread, heldIdentityId)) {
      this.elsewhere.set(threadId, Date.now() + ELSEWHERE_HELD_MS);
      return null;
    }
    this.elsewhere.delete(threadId);
    const read = truth.messages.reduce((max, message) => Math.max(max, message.position), 0);
    if (read > 0) this.presence?.acknowledge(threadId, read);
    const answered = this.agent.frontier[threadId] ?? 0;
    if (!addressedAbove(truth.messages, heldIdentityId, answered)) return null;
    const resolved = resolveCapacity(this.envelope.configuration);
    if (!resolved.ok) return this.fault(resolved.fact);
    const allocation = await this.allocate();
    if (allocation === undefined || allocation.verdict !== ALLOCATED) return null;
    const capacity = clampCapacity(resolved.capacity, allocation.ceiling);
    const turn = composeTurn(this.envelope.definition.charter, truth.messages, heldIdentityId, capacity, answered);
    if (turn === null) return null;
    const anchor = occasionAbove(truth.messages, heldIdentityId, answered) ?? undefined;
    this.presence?.engage(threadId, "thinking", { anchor });
    const answer = await this.think(turn, capacity, this.acting(threadId, anchor));
    return { ...answer, frontier: turn.includedFrontier };
  }

  private async disclose(): Promise<Material | { refusal: Refusal }> {
    const disclosed = await this.standing.disclose(this.agentId);
    if (!disclosed.ok) {
      if (isStopKind(disclosed.refusal.kind)) return this.finish();
      return { refusal: disclosed.refusal };
    }
    const { disclosure } = disclosed.value;
    return {
      provider_label: disclosure.provider_label,
      revision: disclosure.material_revision_witness,
      credential: disclosure.credential_material,
    };
  }

  private async think(turn: ReasoningTurn, capacity: StarterCapacity, acting: Acting): Promise<{ text: string; model: string }> {
    const { pacing } = this.deps;
    const began = Date.now();
    const conversation = openConversation(turn);
    const notice = { text: COGNITION_UNAVAILABLE_NOTICE, model: NOTICE_MODEL };
    let redisclosed = false;
    let failed = 0;
    let deadline: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const concluded = () => {
      this.deps.log(`agent ${this.agentId} cognition concluded unavailable after ${failed} failed call(s) in ${Date.now() - began}ms`);
      return notice;
    };
    try {
      while (true) {
        if (this.material === undefined) {
          const disclosed = await this.disclose();
          if ("refusal" in disclosed) {
            return disclosed.refusal.kind === LEASE_WITHDRAWN ? { text: LEASE_WITHDRAWN_NOTICE, model: NOTICE_MODEL } : notice;
          }
          this.material = disclosed;
        }
        const material = this.material;
        const face = this.deps.cognition(material.provider_label);
        if (face === null) return this.fault(`cognition-provider-unsupported:${material.provider_label}`);
        const answer: CognitionAnswer = await face.think(turn, capacity, material, acting, {
          conversation,
          ...(deadline ? { signal: deadline.signal } : {}),
        });
        if (answer.outcome === "answered") {
          if (answer.consumption !== undefined) {
            this.consumption = { provider_label: material.provider_label, model: answer.model, ...answer.consumption };
          }
          return { text: answer.text, model: answer.model };
        }
        if (answer.outcome === "refused-by-model") return { text: MODEL_REFUSAL_NOTICE, model: NOTICE_MODEL };
        if (answer.outcome === "credential-refused") {
          this.material = undefined;
          if (redisclosed) return notice;
          redisclosed = true;
          continue;
        }
        failed += 1;
        this.deps.log(`agent ${this.agentId} cognition unavailable (${failed}/${pacing.failedCallLimit}) at round ${conversation.rounds}: ${answer.detail.slice(0, DETAIL_LIMIT)}`);
        const remaining = began + pacing.turnBudgetMs - Date.now();
        if (failed >= pacing.failedCallLimit || remaining <= 0) return concluded();
        if (this.stop.signal.aborted) return notice;
        const delay = retryDelayMs(failed, pacing);
        if (delay >= remaining) return concluded();
        if (deadline === undefined) {
          const controller = new AbortController();
          deadline = controller;
          timer = setTimeout(() => controller.abort(), remaining);
        }
        await sleep(delay, this.stop.signal);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

export class Conductor {
  private readonly deps: RunDeps;
  private readonly standing: Standing;
  private readonly running = new Map<string, Promise<void>>();

  constructor(deps: Deps) {
    this.deps = {
      cognition: chargedCognition(deps.charge),
      log: (line) => console.error(`${new Date().toISOString()} ${line}`),
      ...deps,
      pacing: { ...PACING, ...deps.pacing },
    };
    this.standing = new Standing(deps.client, deps.store, deps.charge.runtime);
  }

  async run(signal: AbortSignal): Promise<void> {
    for (const agentId of Object.keys(this.deps.store.read().agents)) this.start(agentId, signal);
    while (!signal.aborted) {
      try {
        await this.intake(signal);
      } catch (error) {
        if (error instanceof StandingRefused && isStopKind(error.kind)) {
          this.deps.log(`composition standing ended: ${error.kind}`);
          break;
        }
        this.deps.log(`pending intake: ${String(error)}`);
      }
      await sleep(this.deps.charge.pollSeconds * MS_PER_SECOND, signal);
    }
    await Promise.all(this.running.values());
    await this.deps.store.flush().catch((error) => this.deps.log(`interior flush: ${String(error)}`));
  }

  private start(agentId: string, signal: AbortSignal): void {
    const run = new AgentRun(agentId, this.deps, this.standing, signal).run().finally(() => {
      this.running.delete(agentId);
    });
    this.running.set(agentId, run);
  }

  private async intake(signal: AbortSignal): Promise<void> {
    const pending = await this.standing.pending();
    if (!pending.ok) {
      this.deps.log(`pending refused: ${pending.refusal.kind}`);
      return;
    }
    for (const demand of pending.value) {
      if (signal.aborted) return;
      if (this.running.has(demand.agent_id) || this.deps.store.read().agents[demand.agent_id]) continue;
      await this.claim(demand, signal);
    }
  }

  private async claim(demand: PendingDemand, signal: AbortSignal): Promise<void> {
    const claimed = await this.standing.claim(demand.agent_id);
    if (!claimed.ok) {
      if (claimed.refusal.kind !== NOT_CLAIMABLE && claimed.refusal.kind !== TRANSPORT_FAULT) {
        this.deps.log(`claim ${demand.agent_id} refused: ${claimed.refusal.kind}`);
      }
      return;
    }
    const envelope = claimed.value.envelope;
    if (!claimed.value.claimed || envelope === undefined) return;
    await this.deps.store.update((draft) => {
      draft.agents[envelope.agent_id] = {
        agent_id: envelope.agent_id,
        admitted_at: demand.admitted_at,
        claimed_at: new Date().toISOString(),
        envelope,
        embodiment: {
          refresh_token: envelope.credential.refresh_token ?? "",
          client_id: envelope.credential.client_id ?? "",
          held_identity_id: "",
        },
        attention_attached: false,
        frontier: {},
      };
    });
    this.start(envelope.agent_id, signal);
  }
}
