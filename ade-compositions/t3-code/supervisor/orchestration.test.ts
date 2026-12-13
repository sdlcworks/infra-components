// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_SNAPSHOT_BYTES } from "./config.ts";
import { readOrchestration, reduceOrchestration } from "./t3/orchestration.ts";

const now = Date.parse("2026-11-30T12:00:00Z");
const settled = {
  status: "completed", activeRunId: null, activityRunStatus: null, pendingRuntimeRequest: null,
  pendingBackgroundTasks: [], latestRunBackgroundWake: false, latestRunStopRequested: false,
};
const snapshot = (threads: unknown[] = [], archivedThreads: unknown[] = []) => ({
  schemaVersion: 2, snapshotSequence: 1, threads, archivedThreads,
});

test("complete empty and settled orchestration snapshots witness inactivity", () => {
  for (const value of [snapshot(), snapshot([settled], [settled])]) {
    assert.deepEqual(reduceOrchestration(value, now), { state: "inactive", reason: "t3-idle", lastActivityAt: null });
  }
});

test("every form of live orchestration work keeps the machine active", () => {
  for (const override of [
    { status: "running" }, { activityRunStatus: "waiting" }, { activeRunId: "run" },
    { pendingRuntimeRequest: { id: "req" } }, { pendingBackgroundTasks: [{ id: "child" }] },
  ]) {
    const signal = reduceOrchestration(snapshot([], [{ ...settled, ...override, latestRunStopRequested: true }]), now);
    assert.equal(signal.state, "active");
    assert.equal(signal.reason, "t3-work");
  }
});

test("historical wakes and stops contribute no current work", () => {
  const lastActivityAt = "2026-11-30T11:00:00.000Z";
  assert.deepEqual(reduceOrchestration(snapshot([{
    ...settled, latestRunBackgroundWake: true, latestRunStopRequested: true, updatedAt: lastActivityAt,
  }]), now), { state: "inactive", reason: "t3-idle", lastActivityAt });
});

test("partial and unrecognized orchestration schemas preserve uncertainty", () => {
  for (const value of [
    null, { ...snapshot(), schemaVersion: 1 }, { ...snapshot(), snapshotSequence: 1.5 },
    { ...snapshot(), archivedThreads: undefined }, snapshot([{ status: "idle" }]),
    snapshot([{ ...settled, activityRunStatus: "other" }]), snapshot([{ ...settled, status: "other" }]),
    snapshot([{ ...settled, pendingBackgroundTasks: {} }]), snapshot([{ ...settled, updatedAt: "invalid" }]),
  ]) {
    assert.equal(reduceOrchestration(value, now).reason, "t3-schema-unsupported");
  }
});

test("the orchestration reader scopes the token and refuses redirects and oversized snapshots", async () => {
  const deps = {
    host: "10.0.0.5", port: 6768,
    runT3: async (args: string[]) => {
      assert.deepEqual(args, ["auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "1m", "--label", "sdlc-supervisor-idle", "--token-only"]);
      return "fixture-token\n";
    },
    fetch: async (url: URL | Request | string, init?: RequestInit) => {
      assert.equal(String(url), "http://10.0.0.5:6768/api/orchestration/shell");
      assert.equal(init?.redirect, "manual");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("Authorization"), "Bearer fixture-token");
      assert.equal(headers.get("x-t3-orchestration-protocol"), "2");
      return Response.json(snapshot());
    },
  };
  assert.equal((await readOrchestration(deps, now)).state, "inactive");
  assert.equal((await readOrchestration({ ...deps, fetch: async () => Response.redirect("http://somewhere.example") }, now)).reason, "t3-unavailable");
  let cancelled = false;
  const oversized = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(MAX_SNAPSHOT_BYTES + 1)); },
    cancel() { cancelled = true; },
  });
  assert.equal((await readOrchestration({ ...deps, fetch: async () => new Response(oversized) }, now)).reason, "t3-unavailable");
  assert.equal(cancelled, true);
});
