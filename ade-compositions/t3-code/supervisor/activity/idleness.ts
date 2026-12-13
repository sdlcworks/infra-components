import { DEFAULT_ACTIVITY_POLL_SECONDS } from "../config.ts";
import type { RestElection, Signal, SupervisorTestimony } from "../protocol.ts";

type Whole = SupervisorTestimony["activity"]["whole"];

export class IdlenessWindow {
  readonly #horizonSeconds: number;
  readonly #maxGapMs: number;
  #ready = false;
  #whole: Whole = "unknown";
  #lastObservation: number | null = null;
  #idleSince: number | null = null;
  #electedAt: number | null = null;

  constructor(horizonSeconds: number, activityPollSeconds = DEFAULT_ACTIVITY_POLL_SECONDS) {
    this.#horizonSeconds = horizonSeconds;
    this.#maxGapMs = 3 * activityPollSeconds * 1000;
  }

  setReady(ready: boolean): void {
    this.#ready = ready;
    if (!ready) this.reset();
  }

  observe(nowMs: number, ...signals: [Signal, Signal, ...Signal[]]): { whole: Whole; idleSince: string | null } {
    if (this.#lastObservation !== null &&
        (nowMs < this.#lastObservation || nowMs - this.#lastObservation > this.#maxGapMs)) {
      this.reset();
    }
    this.#lastObservation = nowMs;
    if (signals.some(signal => signal.state === "active")) this.#whole = "busy";
    else if (signals.every(signal => signal.state === "inactive")) this.#whole = "idle";
    else this.#whole = "unknown";

    if (this.#whole === "idle") this.#idleSince ??= nowMs;
    else {
      this.#idleSince = null;
      this.#electedAt = null;
    }
    return { whole: this.#whole, idleSince: this.#idleSince === null ? null : new Date(this.#idleSince).toISOString() };
  }

  election(nowMs: number): RestElection | null {
    if (!this.#ready || this.#whole !== "idle" || this.#idleSince === null ||
        nowMs - this.#idleSince < this.#horizonSeconds * 1000) return null;
    this.#electedAt ??= nowMs;
    return {
      electedAt: new Date(this.#electedAt).toISOString(),
      horizonSeconds: this.#horizonSeconds,
      idleSince: new Date(this.#idleSince).toISOString(),
    };
  }

  reset(): void {
    this.#whole = "unknown";
    this.#lastObservation = null;
    this.#idleSince = null;
    this.#electedAt = null;
  }
}
