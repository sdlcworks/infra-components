// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/decide.ts";
import { act, identity, now, span, world } from "./fakes.ts";

test("retirement has member-act or entitlement-withdrawn cause", () => {
  const cases = [
    [world({ acts: [act("retire")] }, { spans: [span("executing")] }), "member-act"],
    [world({ withdrawnPrincipals: [identity.principalId], allocations: [] }, { spans: [span("executing")] }), "entitlement-withdrawn"],
  ] as const;
  for (const [view, cause] of cases) {
    assert.deepEqual(decide(view).filter(action => action.kind === "Retire").map(action => [action.taskId, action.cause]), [["task-1", cause]]);
  }
});

test("dormancy retention expiry is the platform's conclusion", () => {
  const actions = decide(world({ nowMs: now + 2 * 86_400_000 }, { spans: [span("suspended")] }));
  assert.equal(actions.some(action => action.kind === "Retire"), false);
});
