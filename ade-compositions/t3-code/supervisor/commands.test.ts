// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { test } from "node:test";
import { IdlenessWindow } from "./activity/idleness.ts";
import { CommandConsumer, dispatch, type CommandContext } from "./commands.ts";
import { UndiscoveredSeeder } from "./cognition/seed.ts";
import { generateEnvironmentKey } from "./pairing/seal.ts";
import type { Command } from "./protocol.ts";
import { TestimonyState } from "./testimony.ts";

const now = Date.parse("2026-11-30T12:00:00Z");
const fixedKey = generateEnvironmentKey();
const idle = { state: "inactive", reason: "fixture", lastActivityAt: null } as const;

function context(calls: string[]): CommandContext {
  const testimony = new TestimonyState("boot", "test-version", fixedKey.publicKey);
  const idleness = new IdlenessWindow(5);
  idleness.setReady(true);
  testimony.activity = { orchestration: idle, terminal: idle, ...idleness.observe(now - 5000, idle, idle) };
  testimony.restElection = idleness.election(now);
  let paused = false;
  return {
    testimony, idleness, now: () => now, privateKey: fixedKey.privateKey,
    seeder: new UndiscoveredSeeder(),
    setPaused: next => {
      const previous = paused;
      paused = next;
      calls.push(next ? "paused" : "sampling");
      return previous;
    },
    sync: async () => { calls.push("sync"); },
    writeTestimony: async () => { calls.push("write"); },
    resume: async () => { calls.push("recheck-address"); },
    startCancel: () => { calls.push("deadline"); },
    stopService: async () => { calls.push("stop-service"); },
    mint: async () => Buffer.from("t3code://test"),
    writePairingObject: async () => { calls.push("pairing-object"); },
  };
}

test("pause retains the rest election and acknowledges after sync and testimony publication", async () => {
  const calls: string[] = [];
  const ctx = context(calls);
  const expectedElection = ctx.testimony.restElection;
  ctx.writeTestimony = async () => {
    assert.deepEqual(ctx.testimony.restElection, expectedElection);
    assert.deepEqual(ctx.testimony.acknowledgements, []);
    calls.push("write");
  };
  const command: Command = { version: 1, kind: "pause", graceMilliseconds: 1000, commandId: "pause-command" };
  const ack = await dispatch(command, "realization", ctx);
  calls.push(ack.outcome);
  assert.deepEqual(calls, ["paused", "sync", "write", "accepted"]);

  ctx.sync = async () => { throw new TypeError("external failure"); };
  const refused = await dispatch(command, "realization", ctx);
  assert.deepEqual({ outcome: refused.outcome, detail: refused.detail }, { outcome: "refused", detail: "TypeError" });
});

test("resume clears old idleness before checking the new private address", async () => {
  const calls: string[] = [];
  const ctx = context(calls);
  assert(ctx.idleness.election(now));
  ctx.resume = async () => {
    assert.equal(ctx.idleness.election(now), null);
    assert.equal(ctx.testimony.restElection, null);
    calls.push("recheck-address");
  };
  const ack = await dispatch({ version: 1, kind: "resume", commandId: "resume-command" }, "realization", ctx);
  assert.equal(ack.outcome, "accepted");
  assert.deepEqual(calls, ["recheck-address", "sampling"]);
});

test("retirement reflects an absent provided instance and cancel flushes after stopping T3", async () => {
  const calls: string[] = [];
  const ctx = context(calls);
  ctx.seeder.retire = async providerKey => {
    calls.push(providerKey);
    return { instanceId: "provider-instance", retired: true };
  };
  const retired = await dispatch({
    version: 1, kind: "retire-provider-instance", commandId: "retire-command", providerKey: "openrouter",
  }, "custodian", ctx);
  assert.equal(retired.outcome, "accepted");
  assert.equal(ctx.testimony.cognition.instances[0].status, "retired");

  const cancelled = await dispatch({ version: 1, kind: "cancel", graceMilliseconds: 1000, commandId: "cancel" }, "realization", ctx);
  assert.equal(cancelled.outcome, "accepted");
  assert.deepEqual(calls, ["openrouter", "deadline", "paused", "stop-service", "sync", "write"]);

  calls.length = 0;
  ctx.stopService = async () => { throw new Error("stop failed"); };
  const refused = await dispatch({ version: 1, kind: "cancel", graceMilliseconds: 1000, commandId: "cancel-again" }, "realization", ctx);
  assert.equal(refused.outcome, "refused");
  assert.deepEqual(calls, ["deadline", "paused", "sync", "write"]);
});

test("command replays return the stored acknowledgement and malformed objects carry a bounded refusal", async () => {
  const ctx = context([]);
  const inbox = new CommandConsumer();
  const delivery = { lane: "realization", sequence: 1, command: { version: 1, kind: "resume", commandId: "replay" } } as const;
  let reconfigures = 0;
  ctx.resume = async () => { reconfigures++; };
  const [first, sameSequence, nextSequence] = await Promise.all([
    inbox.consume(delivery, ctx),
    inbox.consume(delivery, ctx),
    inbox.consume({ ...delivery, sequence: 2 }, ctx),
  ]);
  assert.deepEqual(sameSequence, first);
  assert.deepEqual(nextSequence, first);
  assert.equal(reconfigures, 1);
  assert.deepEqual(inbox.afterSequence, { realization: 2, custodian: 0 });
  const refused = await inbox.consume({
    lane: "custodian", sequence: 1, command: null, commandId: "broken", kind: null,
  }, ctx);
  assert.equal(refused?.outcome, "refused");
  assert.equal(refused?.detail, "command-malformed");
  assert.equal(ctx.testimony.acknowledgements.length, 2);
});
