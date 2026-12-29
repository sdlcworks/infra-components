import { setTimeout as delay } from "node:timers/promises";
import { PLATFORM_UNAVAILABLE, PlatformRefused } from "../platform/cli.ts";
import type { CanonicalFacet } from "./seed.ts";

export const RENEWAL_LEAD_MS = 60 * 60_000;
// The platform admits a renewal only within the last fifth of a lease.
export const RENEWAL_LEAD_SHARE = 1 / 6;
export const REFUSED_RETRY_MS = 5 * 60_000;
export const UNAVAILABLE_RETRY_MS = 30_000;
export const SUSPENSION_MS = 60_000;
export const DELIVERY_GRACE_MS = 60_000;
export const RENEWAL_PATIENCE_MS = 20_000;

export type LeaseStanding =
  | { standing: "met"; until: string }
  | { standing: "renewing" }
  | { standing: "lapsed"; reason: string };

export type LeaseDependencies = {
  renew: () => Promise<CanonicalFacet>;
  now: () => number;
  report: (reason: string) => void;
  patience?: number;
};

export class CognitionLease {
  readonly #deps: LeaseDependencies;
  #held: CanonicalFacet | null = null;
  #renewAt = 0;
  #demandAt = 0;
  #sustainedAt: number | null = null;
  #witnessedRefused = false;
  #cause: string | null = null;
  #demand: Promise<void> | null = null;

  constructor(deps: LeaseDependencies) {
    this.#deps = deps;
  }

  token(): string | null {
    return this.#held?.access_token ?? null;
  }

  standing(): LeaseStanding | null {
    if (this.#held === null) return null;
    const horizon = this.#held.expires_at_unix * 1000;
    if (!this.#witnessedRefused && this.#deps.now() < horizon) return { standing: "met", until: new Date(horizon).toISOString() };
    return this.#cause === null ? { standing: "renewing" } : { standing: "lapsed", reason: this.#cause };
  }

  deliver(facet: CanonicalFacet): void {
    if (facet.access_token !== this.token()) this.#hold(facet);
  }

  sustain(): void {
    const now = this.#deps.now();
    if (this.#sustainedAt === null || now - this.#sustainedAt > SUSPENSION_MS) {
      this.#demandAt = now + DELIVERY_GRACE_MS;
      this.#cause = null;
    }
    this.#sustainedAt = now;
    if (this.#held === null || now < this.#demandAt) return;
    if (this.#witnessedRefused || now >= this.#renewAt) void this.#renew();
  }

  async refused(token: string): Promise<string | null> {
    if (token !== this.token()) return this.token();
    this.#witnessedRefused = true;
    if (this.#demand === null && this.#deps.now() < this.#demandAt) return null;
    const settled = new AbortController();
    await Promise.race([
      this.#renew().finally(() => settled.abort()),
      delay(this.#deps.patience ?? RENEWAL_PATIENCE_MS, undefined, { signal: settled.signal }).catch(() => {}),
    ]);
    const current = this.token();
    return current === token ? null : current;
  }

  honoured(token: string): void {
    if (token === this.token()) this.#witnessedRefused = false;
  }

  #hold(facet: CanonicalFacet): void {
    const horizon = facet.expires_at_unix * 1000;
    const remaining = Math.max(0, horizon - this.#deps.now());
    this.#held = facet;
    this.#renewAt = horizon - Math.min(RENEWAL_LEAD_MS, remaining * RENEWAL_LEAD_SHARE);
    this.#demandAt = 0;
    this.#witnessedRefused = false;
    this.#cause = null;
  }

  #renew(): Promise<void> {
    this.#demand ??= this.#ask().finally(() => { this.#demand = null; });
    return this.#demand;
  }

  async #ask(): Promise<void> {
    const superseded = this.#held;
    try {
      const facet = await this.#deps.renew();
      if (facet.expires_at_unix * 1000 <= this.#deps.now()) throw new PlatformRefused(PLATFORM_UNAVAILABLE);
      if (this.#held === null || facet.expires_at_unix >= this.#held.expires_at_unix) this.#hold(facet);
    } catch (error) {
      if (this.#held !== superseded) return;
      this.#cause = error instanceof PlatformRefused ? error.kind : PLATFORM_UNAVAILABLE;
      this.#demandAt = this.#deps.now() + (this.#cause === PLATFORM_UNAVAILABLE ? UNAVAILABLE_RETRY_MS : REFUSED_RETRY_MS);
      this.#deps.report("cognition-lease-unrenewed:" + this.#cause);
    }
  }
}
