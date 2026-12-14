// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/decide.ts";
import { converge } from "../src/converge.ts";
import { act, allocation, fakes, key, release, span, world } from "./fakes.ts";

test("first arrival opens one reservation and names the confidential input without assigning it", () => {
  const actions = decide(world({ acts: [act("arrival"), act("arrival", "second")] }));
  const openings = actions.filter(action => action.kind === "OpenAndDispatch");
  assert.equal(openings.length, 1);
  assert.deepEqual(openings[0].input, {
    reservationKey: "dev-machine:1c5dbbb60336dc5358f33cfb1f6149d3209956a27a3a1cd1f3b998a18230c15a:1",
    continuationOf: null, composition: release, inputAssignment: { machine_key: key, rest_horizon_seconds: 900 },
    confidentialInputNames: ["PROVIDED_COGNITION_FACET"], recoveryGrade: "resumable",
  });
});

test("arrivals converge on an in-flight or executing span and replay is a no-op", async () => {
  for (const stance of ["reserved", "dispatched", "provisioning", "executing"] as const) {
    const view = world({ acts: [act("arrival")] }, { spans: [span(stance)] });
    const fixture = fakes(view);
    await converge(fixture.ports, view);
    await converge(fixture.ports, view);
    assert.equal(fixture.calls.length, 0);
    assert.deepEqual(fixture.acknowledgements, [{ actId: "arrival", outcome: { kind: "served" } }]);
  }
});

test("missing allocation or power policy refuses without opening a task", () => {
  for (const [allocations, name] of [
    [[], "not-entitled"],
    [[{ ...allocation, configuration: {} }], "policy-incomplete:rest_horizon_seconds"],
  ] as const) {
    const actions = decide(world({ acts: [act("start")], allocations: [...allocations] }));
    assert.deepEqual(actions, [{ machineKey: key, kind: "AckAct", actId: "start", outcome: { kind: "refused", name } }]);
  }
});
