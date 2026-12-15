import { CURSOR_REGRESSION, SUBSCRIPTION_NOT_STANDING, TRANSPORT_FAULT, type Answer } from "./platform.ts";
import type { CarriageFrame, ConductorEngagementKind, EngagementAssertionFrame } from "./wire.ts";

export const HORIZON_MS = 15_000;
export const RENEWAL_FRACTION = 0.6;
export const HEADLINE_LIMIT = 160;
const READ_KIND = "read";
const READING = "Reading";
const WORKING_ON = "Working on";

export type PresenceCarrier = {
  relay(frame: CarriageFrame): Promise<Answer<void>>;
  establish(threadId: string, afterPosition: number): Promise<Answer<void>>;
};

type Engaged = Extract<EngagementAssertionFrame, { state: "engaged" }>;

type ThreadPresence = {
  ackWanted: number;
  ackSent: number;
  engagementWanted?: EngagementAssertionFrame;
  engagedSent?: Engaged;
  issued?: EngagementAssertionFrame;
  known: number;
  renewal?: ReturnType<typeof setTimeout>;
  running: boolean;
  done?: Promise<void>;
};

const sameEngagement = (a: EngagementAssertionFrame | undefined, b: Engaged) =>
  a !== undefined && a.state === "engaged" && a.kind === b.kind && a.headline === b.headline &&
  a.anchor_position === b.anchor_position;

export class Presence {
  private readonly threads = new Map<string, ThreadPresence>();
  private readonly logged = new Set<string>();
  private readonly horizonMs: number;
  private readonly log: (line: string) => void;
  private closed = false;

  constructor(private readonly carrier: PresenceCarrier, options: { horizonMs?: number; log?: (line: string) => void } = {}) {
    this.horizonMs = options.horizonMs ?? HORIZON_MS;
    this.log = options.log ?? (() => undefined);
  }

  acknowledge(threadId: string, position: number): void {
    if (this.closed) return;
    const state = this.thread(threadId);
    if (position <= state.ackWanted) return;
    state.ackWanted = position;
    this.kick(threadId, state);
  }

  engage(threadId: string, kind: ConductorEngagementKind, opts: { headline?: string; anchor?: number } = {}): void {
    if (this.closed) return;
    const state = this.thread(threadId);
    const frame: Engaged = {
      type: "engagement",
      thread_id: threadId,
      state: "engaged",
      kind,
      ...(opts.headline !== undefined ? { headline: opts.headline } : {}),
      ...(opts.anchor !== undefined ? { anchor_position: opts.anchor } : {}),
      horizon_ms: this.horizonMs,
    };
    if (state.engagementWanted === undefined && sameEngagement(state.issued, frame)) return;
    this.cancelRenewal(state);
    if (opts.anchor !== undefined) state.known = Math.max(state.known, opts.anchor);
    state.engagementWanted = frame;
    this.kick(threadId, state);
  }

  end(threadId: string): void {
    if (this.closed) return;
    const state = this.thread(threadId);
    this.cancelRenewal(state);
    state.engagementWanted = { type: "engagement", thread_id: threadId, state: "ended" };
    this.kick(threadId, state);
  }

  async idle(): Promise<void> {
    while (true) {
      const running = [...this.threads.values()].filter((state) => state.running).map((state) => state.done);
      if (running.length === 0) return;
      await Promise.all(running);
    }
  }

  close(): void {
    this.closed = true;
    for (const state of this.threads.values()) this.cancelRenewal(state);
  }

  private thread(threadId: string): ThreadPresence {
    let state = this.threads.get(threadId);
    if (state === undefined) {
      state = { ackWanted: 0, ackSent: 0, known: 0, running: false };
      this.threads.set(threadId, state);
    }
    return state;
  }

  private cancelRenewal(state: ThreadPresence): void {
    if (state.renewal !== undefined) clearTimeout(state.renewal);
    state.renewal = undefined;
  }

  private kick(threadId: string, state: ThreadPresence): void {
    if (state.running || this.closed) return;
    state.running = true;
    state.done = this.drain(threadId, state);
  }

  private async drain(threadId: string, state: ThreadPresence): Promise<void> {
    try {
      while (!this.closed) {
        if (state.ackWanted > state.ackSent) {
          const position = state.ackWanted;
          const answer = await this.send(threadId, state, { type: "ack", thread_id: threadId, position });
          if (answer.ok || answer.refusal.kind === CURSOR_REGRESSION) {
            state.ackSent = Math.max(state.ackSent, position);
          } else {
            state.ackWanted = state.ackSent;
            this.logOnce("ack", answer.refusal.kind);
          }
          continue;
        }
        const frame = state.engagementWanted;
        if (frame !== undefined) {
          state.engagementWanted = undefined;
          if (frame.state === "ended" && state.engagedSent === undefined) {
            state.issued = undefined;
            continue;
          }
          state.issued = frame;
          const answer = await this.send(threadId, state, frame);
          if (answer.ok) {
            state.engagedSent = frame.state === "engaged" ? frame : undefined;
            if (frame.state === "engaged") this.scheduleRenewal(threadId, state, frame);
          } else {
            this.logOnce("engagement", answer.refusal.kind);
          }
          continue;
        }
        break;
      }
    } finally {
      state.running = false;
    }
  }

  private scheduleRenewal(threadId: string, state: ThreadPresence, frame: Engaged): void {
    this.cancelRenewal(state);
    if (this.closed) return;
    state.renewal = setTimeout(() => {
      state.renewal = undefined;
      if (this.closed || state.engagedSent !== frame || state.engagementWanted !== undefined) return;
      state.engagementWanted = frame;
      this.kick(threadId, state);
    }, this.horizonMs * RENEWAL_FRACTION);
  }

  private async send(threadId: string, state: ThreadPresence, frame: CarriageFrame): Promise<Answer<void>> {
    try {
      const answer = await this.carrier.relay(frame);
      if (answer.ok || answer.refusal.kind !== SUBSCRIPTION_NOT_STANDING) return answer;
      const established = await this.carrier.establish(threadId, Math.max(state.ackWanted, state.known, 0));
      if (!established.ok) {
        this.logOnce("standing", established.refusal.kind);
        return answer;
      }
      return await this.carrier.relay(frame);
    } catch (error) {
      return { ok: false, refusal: { kind: TRANSPORT_FAULT, message: String(error), status: 0 } };
    }
  }

  private logOnce(category: "ack" | "engagement" | "standing", kind: string): void {
    const key = `${category}:${kind}`;
    if (this.logged.has(key)) return;
    this.logged.add(key);
    this.log(`presence ${category} refused: ${kind}`);
  }
}

export function actHeadline(act: { name: string; kind: string }): string {
  const segments = act.name.split(".");
  const subject = (segments.length > 1 ? segments.slice(0, -1) : segments).join(" ").replace(/_/g, " ");
  const verb = act.kind === READ_KIND ? READING : WORKING_ON;
  return Array.from(`${verb} ${subject}`).slice(0, HEADLINE_LIMIT).join("");
}
