// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { converge } from "../src/converge.ts";
import { decide } from "../src/decide.ts";
import { PortRefusal } from "../src/ports.ts";
import { act, fakes, key, now, span, world } from "./fakes.ts";

test("an interrupted span resumes under its remaining horizon", () => {
  const start = act("start");
  const actions = decide(world({ acts: [start] }, { spans: [span("suspended")] }));
  assert.deepEqual(actions.filter(action => action.kind === "Resume").map(action => [action.taskId, action.act]), [["task-1", start]]);
  assert.equal(actions.some(action => action.kind === "RenewAndResume"), false);
});

test("exhausted authority is renewed only with the witnessed member act and configured ceiling", () => {
  const actions = decide(world({ acts: [act("arrival", "wake-act")] }, {
    spans: [span("disrupted", { horizonRemainingSeconds: 0 })],
  }));
  assert.deepEqual(actions.filter(action => action.kind === "RenewAndResume").map(action => [action.demand, action.grantSeconds]), [
    [{ kind: "member-machine-act", coordinate: "wake-act" }, 7200],
  ]);
});

test("time and broker information do not summon a parked machine", () => {
  const actions = decide(world({ nowMs: now + 100_000_000, brokerAddress: "https://broker.example" }, {
    spans: [span("suspended", { horizonRemainingSeconds: 0 })],
  }));
  assert.equal(actions.some(action => ["Resume", "RenewAndResume", "OpenAndDispatch", "Retire"].includes(action.kind)), false);
});

test("an unwitnessed horizon renews authority on arrival instead of refusing", () => {
  const wake = act("arrival", "wake-null-act");
  const actions = decide(world({ acts: [wake] }, {
    spans: [span("suspended", { horizonRemainingSeconds: null })],
  }));
  assert.deepEqual(actions.filter(action => action.kind === "RenewAndResume").map(action => [action.taskId, action.demand, action.grantSeconds]), [
    ["task-1", { kind: "member-machine-act", coordinate: "wake-null-act" }, 7200],
  ]);
  assert.equal(actions.some(action => action.kind === "Resume"), false);
});

function published(spans: ReturnType<typeof span>[]) {
  return decide(world({}, { spans })).find(action => action.kind === "PublishPresence")!.presence;
}

test("a resumed machine is published waking before its act is acknowledged", async () => {
  const view = world({ acts: [act("start")] }, { spans: [span("suspended")] });
  view.state.presence[key] = published([span("suspended")]);
  const kinds = decide(view).map(action => action.kind);
  assert.ok(kinds.indexOf("Resume") < kinds.indexOf("PublishPresence"));
  assert.ok(kinds.indexOf("PublishPresence") < kinds.indexOf("AckAct"));
  const fixture = fakes(view);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.published.map(presence => [presence.standing, presence.wakingProgress]), [["waking", "provisioning"]]);
  assert.deepEqual(fixture.acknowledgements, [{ actId: "start", outcome: { kind: "served" } }]);
});

test("a refused resume is not projected as waking", async () => {
  const view = world({ acts: [act("start")] }, { spans: [span("suspended")] });
  view.state.presence[key] = published([span("suspended")]);
  const fixture = fakes(view);
  fixture.ports.tasks.resume = async () => { throw new PortRefusal("kind-inadmissible-in-state"); };
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.published, []);
  assert.deepEqual(fixture.acknowledgements, [{ actId: "start", outcome: { kind: "refused", name: "kind-inadmissible-in-state" } }]);
});

test("a machine opened after retirement is acknowledged only once its new span is published", async () => {
  const view = world({ acts: [act("start")] }, { spans: [span("terminal")] });
  view.state.presence[key] = published([span("terminal")]);
  const fixture = fakes(view);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.published, []);
  assert.deepEqual(fixture.acknowledgements, []);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.published.map(presence => [presence.conductionId, presence.standing]), [["task-2", "waking"]]);
  assert.deepEqual(fixture.acknowledgements, [{ actId: "start", outcome: { kind: "served" } }]);
});
