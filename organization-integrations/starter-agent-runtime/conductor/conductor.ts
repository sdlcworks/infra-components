import { createHash } from "node:crypto";
import { refusedAct, type ActBridge } from "../bridge/bridge.ts";
import { resolveCapacity, type StarterCapacity } from "../catalogue.ts";
import type { EmbodimentHarness, Material, ThreadCharge } from "../harness/face.ts";
import { ALLOCATED, allocationAttestation, clampCapacity, judgeAllocation, type AllocationVerdict } from "./allocation.ts";
import type { Charge } from "./charge.ts";
import {
  addressedAbove,
  answeredFrontier,
  composeTurn,
  CONSOLE_MESSAGE_STRUCTURE,
  occasionAbove,
  replyMessageId,
  type ReasoningTurn,
} from "./context.ts";
import type { AgentInterior, InteriorStore } from "./interior.ts";
import { PACING, type Pacing } from "./pacing.ts";
import { actHeadline, Presence } from "./presence.ts";
import { TRANSPORT_FAULT, type ActOutcome, type Answer, type DeliveryFrame, type IntentName, type PlatformClient, type Refusal } from "./platform.ts";
import {
  ACT_NOT_GRANTED,
  ACT_SURFACE_LACKS_ATTENTION,
  Embodiment,
  EmbodimentRefused,
  heartbeatSeconds,
  IDENTITY_EXPIRED,
  INVALID_GRANT,
  performAttentionDuty,
  Standing,
  StandingRefused,
} from "./seam.ts";
import { judgeEvent, judgeParticipation } from "./telling.ts";
import { tellingText } from "./telling-text.ts";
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
const AGENT_TERMINAL = "agent_terminal";
export const STOP_KINDS = [
  AGENT_TERMINAL,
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
const CONCLUSION_DEMANDED = "conclusion-demanded";
const REVOKED = "revoked";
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
    local_message_id: replyMessageId(agentId, threadId, includedFrontier),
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

async function* resumed(first: Promise<IteratorResult<DeliveryFrame>>, rest: AsyncGenerator<DeliveryFrame>): AsyncGenerator<DeliveryFrame> {
  const opening = await first;
  if (opening.done) return;
  yield opening.value;
  yield* rest;
}

type SweptRow = { thread_id: string; created_at?: string; last_activity_at?: string };

const recencyOf = (row: SweptRow) => {
  const stamp = Date.parse(row.last_activity_at ?? row.created_at ?? "");
  return Number.isNaN(stamp) ? Number.NEGATIVE_INFINITY : stamp;
};

export function sweepOrder(rows: SweptRow[]): string[] {
  return [...rows].reverse().sort((a, b) => recencyOf(b) - recencyOf(a)).map((row) => row.thread_id);
}

type Deps = {
  charge: Pick<Charge, "runtime" | "pollSeconds">;
  client: PlatformClient;
  store: InteriorStore;
  harness: EmbodimentHarness;
  bridge: ActBridge;
  log?: (line: string) => void;
  pacing?: Partial<Pacing>;
};

type RunDeps = Required<Omit<Deps, "pacing">> & { pacing: Pacing };

class AgentRun {
  private readonly stop = new AbortController();
  private consumption: Consumption | undefined;
  private allocation: AllocationVerdict | undefined;
  private allocationPending: object | undefined;
  private embodiment!: Embodiment;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private retired = false;
  private ended = false;
  private opened: AsyncGenerator<DeliveryFrame> | undefined;
  private passedCursor: string | undefined;
  private cursorPersistedAt = 0;
  private readonly elsewhere = new Map<string, number>();
  private presence: Presence | undefined;
  private current: { threadId: string; anchor: number | undefined } | undefined;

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
      if (error instanceof EmbodimentRefused && error.kind === INVALID_GRANT) {
        await this.fault(`embodiment-refused:${error.kind}`).catch((failure) => this.halted(failure));
      } else {
        this.halted(error);
      }
    } finally {
      this.stopped = true;
      this.stop.abort();
      if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
      this.presence?.close();
    }
  }

  private halted(error: unknown): void {
    if (!(error instanceof AgentStopped)) this.deps.log(`agent ${this.agentId} halted: ${String(error)}`);
  }

  private async embody(): Promise<void> {
    const agent = this.agent;
    const redeemed = await Embodiment.redeem(this.deps.client, this.deps.store, agent.envelope, agent.admitted_at);
    if (!redeemed.ok) {
      if (!isStopKind(redeemed.refusal.kind)) {
        await this.standing.attest(this.agentId, "faulted", { fact: `embodiment-refused:${redeemed.refusal.kind}` });
      }
      return this.finish(redeemed.refusal.kind);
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
    await this.deps.harness.charge(this.threadCharge());
    const verdict = await this.allocate();
    await this.beat();
    this.heartbeat = setInterval(() => {
      this.beat().catch((error) => this.deps.log(`agent ${this.agentId} heartbeat: ${String(error)}`));
    }, heartbeatSeconds(this.envelope.attest_bound_seconds) * MS_PER_SECOND);
    if (verdict?.verdict === ALLOCATED) {
      // A cursorless delivery begins at the present: opened after the sweep, it would miss what landed during it.
      this.opened = await this.openDelivery();
      const began = Date.now();
      const swept = await this.sweep();
      const took = Date.now() - began;
      if (took > SLOW_SWEEP_MS) this.deps.log(`agent ${this.agentId} sweep took ${took}ms over ${swept} threads`);
    }
  }

  private threadCharge(): ThreadCharge {
    return {
      agentId: this.agentId,
      charter: this.envelope.definition.charter,
      surface: this.deps.bridge.mount(
        this.agentId,
        this.envelope.available_acts ?? [],
        (act, input) => this.embodyElection(act, input),
      ),
    };
  }

  private async retire(): Promise<void> {
    if (this.retired) return;
    this.retired = true;
    await this.deps.harness.retire(this.agentId)
      .catch((error) => this.deps.log(`agent ${this.agentId} retirement: ${String(error)}`));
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
      if (isStopKind(answer.refusal.kind)) await this.finish(answer.refusal.kind).catch(() => undefined);
      else this.deps.log(`agent ${this.agentId} heartbeat refused: ${answer.refusal.kind}`);
    }
  }

  private async allocate(): Promise<AllocationVerdict | undefined> {
    const read = await this.standing.scopeProvisions();
    if (!read.ok) {
      if (isStopKind(read.refusal.kind)) return this.finish(read.refusal.kind);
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

  private async finish(reason: string): Promise<never> {
    if (!this.ended) this.deps.log(`agent ${this.agentId} ended: ${reason}`);
    this.ended = true;
    this.stopped = true;
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    this.stop.abort();
    await this.retire();
    this.deps.bridge.unmount(this.agentId);
    await this.deps.store.update((draft) => {
      delete draft.agents[this.agentId];
    });
    throw new AgentStopped();
  }

  private async fault(fact: string): Promise<never> {
    this.stopped = true;
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    await this.retire();
    await this.standing.attest(this.agentId, "faulted", { fact });
    return this.finish(fact);
  }

  private async refused(refusal: Refusal): Promise<never> {
    if (isStopKind(refusal.kind)) return this.finish(refusal.kind);
    throw new Error(`refused:${refusal.kind}:${refusal.message}`);
  }

  private async embodied<T>(intent: IntentName, input: Record<string, unknown>, schema: Parameters<Embodiment["act"]>[2]): Promise<Answer<T>> {
    if (!this.embodiment.allows(intent)) return this.fault(`act-not-granted:${intent}`);
    let answer: Answer<T>;
    try {
      answer = await this.embodiment.act<T>(intent, input, schema);
    } catch (error) {
      if (error instanceof EmbodimentRefused && isStopKind(error.kind)) return this.finish(error.kind);
      throw error;
    }
    if (!answer.ok && isStopKind(answer.refusal.kind)) return this.finish(answer.refusal.kind);
    return answer;
  }

  private async embodyElection(act: string, input: unknown): Promise<ActOutcome> {
    const { current } = this;
    const granted = (this.deps.store.read().agents[this.agentId]?.envelope.available_acts ?? []).find(({ name }) => name === act);
    if (current === undefined || granted === undefined) return refusedAct(ACT_NOT_GRANTED, act);
    this.presence?.engage(current.threadId, "acting", { headline: actHeadline(granted), anchor: current.anchor });
    try {
      return await this.perform(act, input);
    } catch (error) {
      if (error instanceof AgentStopped) return refusedAct(AGENT_TERMINAL, act);
      if (error instanceof EmbodimentRefused) return refusedAct(error.kind, act);
      throw error;
    } finally {
      if (this.current === current) this.presence?.engage(current.threadId, "thinking", { anchor: current.anchor });
    }
  }

  private async perform(act: string, input: unknown): Promise<ActOutcome> {
    let answer: Answer<ActOutcome>;
    try {
      answer = await this.embodiment.perform(act, input);
    } catch (error) {
      if (error instanceof EmbodimentRefused && isStopKind(error.kind)) return this.finish(error.kind);
      throw error;
    }
    if (answer.ok) return answer.value;
    if (isStopKind(answer.refusal.kind)) return this.finish(answer.refusal.kind);
    if (answer.refusal.kind !== ACT_NOT_GRANTED) this.deps.log(`agent ${this.agentId} act ${act} refused: ${answer.refusal.kind}`);
    return refusedAct(answer.refusal.kind, answer.refusal.message);
  }

  private async openDelivery(): Promise<AsyncGenerator<DeliveryFrame>> {
    if (!this.embodiment.allows("notification.deliver")) return this.fault("act-not-granted:notification.deliver");
    const cursor = this.passedCursor ?? this.agent.cursor;
    let bearer: string;
    try {
      bearer = await this.embodiment.bearer();
    } catch (error) {
      if (error instanceof EmbodimentRefused && isStopKind(error.kind)) return this.finish(error.kind);
      throw error;
    }
    const input = { ...(cursor !== undefined ? { cursor } : {}), within: { seconds: DELIVERY_WINDOW_SECONDS } };
    const frames = this.deps.client.deliver(input, bearer, this.stop.signal);
    const first = frames.next();
    first.catch(() => undefined);
    return resumed(first, frames);
  }

  private async deliverOnce(): Promise<void> {
    const { deliveryBackoffInitialMs, deliveryBackoffCeilingMs } = this.deps.pacing;
    let backoff = deliveryBackoffInitialMs;
    while (!this.stop.signal.aborted && !this.stopped) {
      const frames = this.opened ?? await this.openDelivery();
      this.opened = undefined;
      let faulted = false;
      for await (const frame of frames) {
        if (frame.type === "standing") {
          backoff = deliveryBackoffInitialMs;
        } else if (frame.type === "event") {
          backoff = deliveryBackoffInitialMs;
          await this.handle(frame.delivered);
          if (this.stopped || this.stop.signal.aborted) return;
        } else if (frame.type === "refused") {
          const { kind } = frame.refusal;
          if (isStopKind(kind)) return this.finish(kind);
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
        await this.retire();
        await this.standing.attest(this.agentId, "concluded", { outcome: { reason: CONCLUSION_DEMANDED } });
        return this.finish(CONCLUSION_DEMANDED);
      }
      if (judgment.directive === REVOKED) return this.finish(REVOKED);
      return this.persistCursor(delivered.cursor);
    }
    if (judgment.kind === "ignore") return this.persistCursor(delivered.cursor);
    const { threadId } = judgment;
    if (judgment.kind === "seated") this.release(threadId);
    const held = () => (this.elsewhere.get(threadId) ?? 0) > Date.now();
    const passed = held();
    const answered = passed ? null : await this.reply(threadId);
    if (judgment.kind === "telling" && held()) {
      this.deps.log(`agent ${this.agentId} message held: not seated thread=${threadId} position=${judgment.position}`);
    }
    if (passed) return this.passCursor(delivered.cursor);
    if (answered === null && this.stop.signal.aborted) return;
    return this.persistCursor(delivered.cursor, answered === null ? undefined : { threadId, position: answered });
  }

  private release(threadId: string): void {
    if (this.elsewhere.delete(threadId)) this.deps.log(`agent ${this.agentId} hold cleared: seated thread=${threadId}`);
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
    this.release(threadId);
    const read = truth.messages.reduce((max, message) => Math.max(max, message.position), 0);
    if (read > 0) this.presence?.acknowledge(threadId, read);
    const answered = answeredFrontier(truth.messages);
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
    this.current = { threadId, anchor };
    try {
      const answer = await this.converse(turn, capacity, threadId, turn.includedFrontier);
      return answer === null ? null : { ...answer, frontier: turn.includedFrontier };
    } finally {
      this.current = undefined;
    }
  }

  private async disclose(): Promise<Material | { refusal: Refusal }> {
    const disclosed = await this.standing.disclose(this.agentId);
    if (!disclosed.ok) {
      if (isStopKind(disclosed.refusal.kind)) return this.finish(disclosed.refusal.kind);
      return { refusal: disclosed.refusal };
    }
    const { disclosure } = disclosed.value;
    return {
      provider_label: disclosure.provider_label,
      revision: disclosure.material_revision_witness,
      credential: disclosure.credential_material,
    };
  }

  private async converse(
    turn: ReasoningTurn,
    capacity: StarterCapacity,
    threadId: string,
    frontier: number,
  ): Promise<{ text: string; model: string } | null> {
    const unavailable = { text: COGNITION_UNAVAILABLE_NOTICE, model: NOTICE_MODEL };
    const telling = {
      key: replyIdentity(this.agentId, threadId, frontier).append_key,
      ...tellingText(turn),
    };
    const electedBefore = this.deps.bridge.elections(this.agentId);
    let retold = false;
    while (true) {
      const material = await this.disclose();
      if ("refusal" in material) {
        return material.refusal.kind === LEASE_WITHDRAWN ? { text: LEASE_WITHDRAWN_NOTICE, model: NOTICE_MODEL } : unavailable;
      }
      if (!this.deps.harness.supports(material.provider_label)) {
        return this.fault(`cognition-provider-unsupported:${material.provider_label}`);
      }
      const began = Date.now();
      const expression = await this.deps.harness.converse(this.agentId, material, capacity, telling, this.stop.signal);
      const model = expression.outcome === "answered" ? expression.model : NOTICE_MODEL;
      this.deps.log(`agent ${this.agentId} telling concluded outcome=${expression.outcome} model=${model} ms=${Date.now() - began}`);
      switch (expression.outcome) {
        case "answered":
          if (expression.consumption !== undefined) {
            this.consumption = { provider_label: material.provider_label, model: expression.model, ...expression.consumption };
          }
          return { text: expression.text, model: expression.model };
        case "refused-by-model":
          return { text: MODEL_REFUSAL_NOTICE, model: NOTICE_MODEL };
        case "unavailable":
          this.deps.log(`agent ${this.agentId} cognition unavailable: ${expression.detail.slice(0, DETAIL_LIMIT)}`);
          return unavailable;
        case "stopped":
          return null;
        case "credential-refused":
          if (retold || this.deps.bridge.elections(this.agentId) > electedBefore) return unavailable;
          retold = true;
      }
    }
  }
}

export class Conductor {
  private readonly deps: RunDeps;
  private readonly standing: Standing;
  private readonly running = new Map<string, Promise<void>>();
  private pendingOkAt: number | undefined;

  constructor(deps: Deps) {
    this.deps = {
      log: (line) => console.error(`${new Date().toISOString()} ${line}`),
      ...deps,
      pacing: { ...PACING, ...deps.pacing },
    };
    this.standing = new Standing(deps.client, deps.store, deps.charge.runtime);
  }

  get lastPendingOkAt(): number | undefined {
    return this.pendingOkAt;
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
    this.pendingOkAt = Date.now();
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
    this.deps.log(`claimed ${envelope.agent_id}`);
    this.start(envelope.agent_id, signal);
  }
}
