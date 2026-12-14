// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/decide.ts";
import { act, now, span, world } from "./fakes.ts";

test("retirement has a member-act cause", () => {
  const view = world({ acts: [act("retire")] }, { spans: [span("executing")] });
  assert.deepEqual(decide(view).filter(action => action.kind === "Retire").map(action => [action.taskId, action.cause]), [
    ["task-1", "member-act"],
  ]);
});

test("dormancy retention expiry concludes the resting conduction", () => {
  const expired = decide(world({ nowMs: now + 2 * 86_400_000 }, { spans: [span("suspended")] }));
  assert.deepEqual(expired.filter(action => action.kind === "Retire").map(action => [action.taskId, action.cause]), [
    ["task-1", "dormancy-expiry"],
  ]);
  const fresh = decide(world({ nowMs: now + 3_600_000 }, { spans: [span("suspended")] }));
  assert.equal(fresh.some(action => action.kind === "Retire"), false);
  const waking = decide(world({ nowMs: now + 2 * 86_400_000, acts: [act("start")] }, { spans: [span("suspended")] }));
  assert.equal(waking.some(action => action.kind === "Retire"), false);
  assert.equal(waking.some(action => action.kind === "Resume"), true);
});
