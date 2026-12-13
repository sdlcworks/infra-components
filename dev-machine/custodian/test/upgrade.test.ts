// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { converge } from "../src/converge.ts";
import { decide } from "../src/decide.ts";
import { act, allocation, fakes, key, release, span, testimony, world } from "./fakes.ts";

const previous = { ...release, releaseId: "previous-release" };
const interrupted = () => span("suspended", { composition: previous });

test("the default uses the existing span and a pin-hold is honored with upgrades enabled", () => {
  for (const view of [
    world({ acts: [act("start")] }, { spans: [interrupted()] }),
    world({ upgradeEnabled: true, acts: [act("start")], allocations: [{
      ...allocation, configuration: { ...allocation.configuration, ade_composition: { release: previous.releaseId } },
    }] }, { spans: [interrupted()] }),
  ]) {
    const actions = decide(view);
    assert.equal(actions.some(action => action.kind === "Resume"), true);
    assert.equal(actions.some(action => action.kind === "Retire" || action.kind === "OpenAndDispatch"), false);
  }
});

test("a wake or explicit upgrade opens a successor after terminal retirement is witnessed", async () => {
  for (const kind of ["start", "upgrade"] as const) {
    const view = world({ upgradeEnabled: true, acts: [act(kind)] }, { spans: [interrupted()] });
    const fixture = fakes(view);
    const retire = fixture.ports.tasks.retire;
    fixture.ports.tasks.retire = async () => {};
    await converge(fixture.ports, view);
    assert.deepEqual(fixture.calls, []);
    assert.deepEqual(fixture.acknowledgements, []);
    fixture.ports.tasks.retire = retire;
    await converge(fixture.ports, view);
    assert.deepEqual(fixture.calls[0], ["retire", "task-1", "upgrade"]);
    assert.equal(fixture.calls[1][0], "open");
    assert.equal(view.machines[Object.keys(view.machines)[0]].spans[1].composition?.releaseId, release.releaseId);
    const opening = decide(world({ upgradeEnabled: true, acts: [act(kind)] }, { spans: [interrupted()] }))
      .find(action => action.kind === "OpenAndDispatch");
    assert.equal(opening?.input.continuationOf, "task-1");
  }
});

test("an upgrade wake reports upgrading until the successor is ready", () => {
  const start = act("start");
  const opening = decide(world({ upgradeEnabled: true, acts: [start] }, { spans: [interrupted()] }))
    .find(action => action.kind === "OpenAndDispatch");
  assert.ok(opening?.upgradeFrom);

  const predecessor = span("terminal", { composition: null });
  const successor = span("provisioning", {
    taskId: "task-2", spanIndex: 2, reservationKey: opening.input.reservationKey,
  });
  const view = world({}, { spans: [predecessor, successor] });
  view.state.upgrades[key] = { actId: start.actId, predecessor: opening.upgradeFrom, input: opening.input };
  const presence = () => decide(view).find(action => action.kind === "PublishPresence")?.presence;
  assert.equal(presence()?.wakingProgress, "upgrading");

  predecessor.composition = previous;
  delete view.state.upgrades[key];
  assert.equal(presence()?.wakingProgress, "upgrading");
  successor.state = "executing";
  assert.equal(presence()?.wakingProgress, "upgrading");

  view.machines[key].testimony = testimony();
  view.machines[key].testimonyAgeSeconds = 0;
  assert.equal(presence()?.wakingProgress, "ready");

  view.state.presence[key] = decide(view).find(action => action.kind === "PublishPresence")!.presence;
  view.machines[key].testimony = null;
  view.machines[key].testimonyAgeSeconds = null;
  successor.state = "suspended";
  view.state.presence[key] = decide(view).find(action => action.kind === "PublishPresence")!.presence;
  successor.state = "executing";
  assert.equal(presence()?.wakingProgress, "booting");
  view.state.presence[key] = presence()!;
  assert.equal(decide(view).some(action => action.kind === "PublishPresence"), false);
  successor.state = "dispatched";
  assert.equal(presence()?.wakingProgress, "provisioning");
});

test("a plain resume of an upgrade-born span never reads as upgrading across ticks", () => {
  const predecessor = span("terminal", { composition: previous });
  const successor = span("suspended", { taskId: "task-2", spanIndex: 2 });
  const view = world({}, { spans: [predecessor, successor] });
  const tick = () => {
    const published = decide(view).find(action => action.kind === "PublishPresence")?.presence;
    if (published) view.state.presence[key] = published;
    return view.state.presence[key];
  };
  view.state.presence[key] = { ...tick(), standing: "running", wakingProgress: "ready" };
  assert.equal(tick().standing, "resting");
  successor.state = "executing";
  for (let index = 0; index < 4; index += 1) assert.equal(tick().wakingProgress, "booting");
  view.machines[key].testimony = testimony();
  view.machines[key].testimonyAgeSeconds = 0;
  assert.equal(tick().wakingProgress, "ready");
});

test("the successor's first wake stays upgrading across ticks until ready", () => {
  const predecessor = span("terminal", { composition: previous });
  const successor = span("provisioning", { taskId: "task-2", spanIndex: 2 });
  const view = world({}, { spans: [predecessor, successor] });
  view.state.presence[key] = { ...decide(view).find(action => action.kind === "PublishPresence")!.presence, conductionId: "task-1" };
  const tick = () => {
    const published = decide(view).find(action => action.kind === "PublishPresence")?.presence;
    if (published) view.state.presence[key] = published;
    return view.state.presence[key];
  };
  assert.equal(tick().wakingProgress, "upgrading");
  successor.state = "executing";
  assert.equal(tick().wakingProgress, "upgrading");
  assert.equal(tick().wakingProgress, "upgrading");
  view.machines[key].testimony = testimony();
  view.machines[key].testimonyAgeSeconds = 0;
  assert.equal(tick().wakingProgress, "ready");
});
