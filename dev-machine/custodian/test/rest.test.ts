// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/decide.ts";
import { allocation, at, now, span, testimony, world } from "./fakes.ts";

test("the executing resident's election suspends with the election as basis", () => {
  const actions = decide(world({}, {
    spans: [span("executing")],
    testimony: testimony({ restElection: { electedAt: at, horizonSeconds: 900, idleSince: at } }),
    testimonyAgeSeconds: 0,
  }));
  assert.deepEqual(actions.filter(action => action.kind === "Suspend").map(action => action.basis), ["rest-election"]);
});

test("fresh unelected testimony leaves execution alone and lapsed testimony suspends without retirement", () => {
  for (const age of [0, 59, 60, 61]) {
    const actions = decide(world({}, { spans: [span("executing")], testimony: testimony(), testimonyAgeSeconds: age }));
    assert.deepEqual(actions.filter(action => action.kind === "Suspend").map(action => action.basis), age > 60 ? ["witness-lapse"] : []);
    assert.equal(actions.some(action => action.kind === "Retire"), false);
  }
});

test("a missing witness receives the whole startup grace interval", () => {
  for (const elapsed of [599, 600, 601]) {
    const actions = decide(world({ nowMs: now + elapsed * 1000 }, { spans: [span("executing")] }));
    assert.deepEqual(actions.filter(action => action.kind === "Suspend").map(action => action.basis), elapsed > 600 ? ["witness-lapse"] : []);
  }
});

test("a stale election waits for fresh testimony instead of suspending", () => {
  for (const [age, horizon, expected] of [
    [121, 900, []], [120, 900, ["rest-election"]], [901, 900, ["witness-lapse"]],
  ] as const) {
    const generous = structuredClone(allocation);
    (generous.configuration.power_policy as Record<string, number>).witness_horizon_seconds = horizon;
    const actions = decide(world({ allocations: [generous] }, {
      spans: [span("executing")],
      testimony: testimony({ restElection: { electedAt: at, horizonSeconds: 900, idleSince: at } }),
      testimonyAgeSeconds: age,
    }));
    assert.deepEqual(actions.filter(action => action.kind === "Suspend").map(action => action.basis), expected);
  }
});
