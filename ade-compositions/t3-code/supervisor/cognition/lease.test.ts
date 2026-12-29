// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { PlatformRefused } from "../platform/cli.ts";
import {
  CognitionLease, DELIVERY_GRACE_MS, REFUSED_RETRY_MS, RENEWAL_LEAD_MS, SUSPENSION_MS, UNAVAILABLE_RETRY_MS,
} from "./lease.ts";
import type { CanonicalFacet } from "./seed.ts";

const START = Date.parse("2026-12-22T00:00:00Z");
const LEASE_MS = 12 * 60 * 60_000;
const facet = (token: string, horizon: number): CanonicalFacet => ({ provider: "openrouter", access_token: token, expires_at_unix: horizon / 1000 });

function world(renewal: () => Promise<CanonicalFacet>) {
  const state = { now: START, demands: 0, reports: [] as string[], renewal };
  const lease = new CognitionLease({
    renew: () => { state.demands += 1; return state.renewal(); },
    now: () => state.now, report: reason => { state.reports.push(reason); }, patience: 5,
  });
  const awakeUntil = (instant: number): void => {
    for (; state.now < instant; state.now = Math.min(instant, state.now + SUSPENSION_MS)) lease.sustain();
    lease.sustain();
  };
  return { state, lease, awakeUntil };
}

test("a live machine renews once ahead of its horizon and stays met throughout", async () => {
  const horizon = START + LEASE_MS;
  const { state, lease, awakeUntil } = world(async () => facet("sk-2", state.now + LEASE_MS));
  assert.equal(lease.standing(), null);
  lease.deliver(facet("sk-1", horizon));
  assert.deepEqual(lease.standing(), { standing: "met", until: new Date(horizon).toISOString() });
  awakeUntil(horizon - RENEWAL_LEAD_MS - 1000);
  assert.equal(state.demands, 0);
  awakeUntil(horizon - RENEWAL_LEAD_MS);
  assert.equal(lease.standing()?.standing, "met");
  await settle();
  assert.equal(state.demands, 1);
  assert.equal(lease.token(), "sk-2");
  assert.deepEqual(lease.standing(), { standing: "met", until: new Date(state.now + LEASE_MS).toISOString() });
  awakeUntil(state.now + 10 * 60_000);
  assert.equal(state.demands, 1);
});

test("a short lease is renewed within the last fifth of its life", async () => {
  const { state, lease, awakeUntil } = world(async () => facet("sk-2", state.now + 60 * 60_000));
  lease.deliver(facet("sk-1", START + 60 * 60_000));
  awakeUntil(START + 48 * 60_000);
  assert.equal(state.demands, 0);
  awakeUntil(START + 50 * 60_000);
  assert.equal(state.demands, 1);
});

test("a refused renewal leaves the lease met to its horizon, then lapsed with the platform's cause, and is asked again", async () => {
  const horizon = START + LEASE_MS;
  const { state, lease, awakeUntil } = world(async () => { throw new PlatformRefused("provided_cognition_exhausted"); });
  lease.deliver(facet("sk-1", horizon));
  awakeUntil(horizon - RENEWAL_LEAD_MS);
  await settle();
  assert.equal(lease.standing()?.standing, "met");
  assert.deepEqual(state.reports, ["cognition-lease-unrenewed:provided_cognition_exhausted"]);
  lease.sustain();
  assert.equal(state.demands, 1);
  state.now += SUSPENSION_MS;
  lease.sustain();
  assert.equal(state.demands, 1);
  while (state.now < horizon) { state.now += SUSPENSION_MS; lease.sustain(); await settle(); }
  assert.deepEqual(lease.standing(), { standing: "lapsed", reason: "provided_cognition_exhausted" });
  state.renewal = async () => facet("sk-2", state.now + LEASE_MS);
  awakeUntil(state.now + REFUSED_RETRY_MS);
  await settle();
  assert.equal(lease.standing()?.standing, "met");
});

test("a witnessed refusal renews once for every caller and answers the new key", async () => {
  const { state, lease } = world(async () => facet("sk-2", START + LEASE_MS));
  lease.deliver(facet("sk-1", START + LEASE_MS));
  assert.deepEqual(await Promise.all([lease.refused("sk-1"), lease.refused("sk-1")]), ["sk-2", "sk-2"]);
  assert.equal(state.demands, 1);
  assert.equal(await lease.refused("sk-1"), "sk-2");
  assert.equal(state.demands, 1);
  assert.equal(lease.standing()?.standing, "met");
});

test("a witnessed refusal is renewing while the platform has not answered", async () => {
  const { lease } = world(() => new Promise(() => {}));
  lease.deliver(facet("sk-1", START + LEASE_MS));
  assert.equal(await lease.refused("sk-1"), null);
  assert.deepEqual(lease.standing(), { standing: "renewing" });
});

test("a refused demand is not repeated for every failing call, and an honoured key stands again", async () => {
  const { state, lease } = world(async () => { throw new Error("cli"); });
  lease.deliver(facet("sk-1", START + LEASE_MS));
  assert.equal(await lease.refused("sk-1"), null);
  assert.equal(await lease.refused("sk-1"), null);
  assert.equal(state.demands, 1);
  assert.deepEqual(lease.standing(), { standing: "lapsed", reason: "platform-unavailable" });
  state.now += UNAVAILABLE_RETRY_MS;
  assert.equal(await lease.refused("sk-1"), null);
  assert.equal(state.demands, 2);
  lease.honoured("sk-1");
  assert.equal(lease.standing()?.standing, "met");
});

test("a machine that slept past its horizon waits for its wake delivery before it demands", async () => {
  const { state, lease } = world(async () => facet("sk-renewed", state.now + LEASE_MS));
  lease.deliver(facet("sk-1", START + LEASE_MS));
  lease.sustain();
  state.now = START + 2 * LEASE_MS;
  lease.sustain();
  assert.equal(state.demands, 0);
  assert.deepEqual(lease.standing(), { standing: "renewing" });
  lease.deliver(facet("sk-wake", state.now + LEASE_MS));
  lease.sustain();
  assert.equal(state.demands, 0);
  assert.equal(lease.token(), "sk-wake");
});

test("without a wake delivery the woken machine demands for itself", async () => {
  const { state, lease } = world(async () => facet("sk-2", state.now + LEASE_MS));
  lease.deliver(facet("sk-1", START - 1000));
  lease.sustain();
  assert.equal(state.demands, 0);
  state.now += DELIVERY_GRACE_MS;
  lease.sustain();
  await settle();
  assert.equal(lease.token(), "sk-2");
});
