// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { generateEnvironmentKey } from "../../../ade-compositions/t3-code/supervisor/pairing/seal.ts";
import { parseCommand, parseTestimony, type SupervisorTestimony } from "../../../ade-compositions/t3-code/supervisor/protocol.ts";
import { createPlatformPorts, platformConfig } from "../src/adapters/platform.ts";
import { converge, readWorld } from "../src/converge.ts";
import type { Allocation, SeatConveyance, SeatWitness, World } from "../src/model.ts";
import { machineKey } from "../src/names.ts";
import { observeSeat } from "../src/seats.ts";
import { PortRefusal, PortTransportFault } from "../src/ports.ts";
import { allocation, at, fakes, identity, key, now, span, testimony, world } from "./fakes.ts";
import { fakePlatform, rejection, success } from "./platform-server.ts";

const reservation = "machine:org:principal";
const seatId = "5f0c7a52-3c1e-4c55-9d8e-1a2b3c4d5e6f";
const workspaceId = "0d6f8f4e-7b1a-4d8c-9a3e-6f5e4d3c2b1a";
const revision = "a".repeat(40);
const expiresAt = new Date(now + 3_600_000).toISOString();
const environmentPublicKey = generateEnvironmentKey().publicKey;
const seatAllocation: Allocation = { ...structuredClone(allocation), machineReservation: reservation };

function conveyance(overrides: Partial<SeatConveyance> = {}): SeatConveyance {
  return {
    seatId, epoch: 1, workspaceId, principalId: "principal", machineReservation: reservation,
    selection: {
      workspaceId, branchName: "feat-coffee-subscription-" + workspaceId, title: "feat/coffee-subscription", preparationIdentity: "b".repeat(64),
      roots: [{ path: "app", provider: "github", owner: "acme", repository: "app", trackedBranch: "main", revision }],
    },
    ...overrides,
  };
}

function guest(seats: SeatWitness[] = [], overrides: Partial<SupervisorTestimony> = {}): SupervisorTestimony {
  return {
    ...testimony({
      environmentPublicKey,
      codeHost: [{ principalId: "principal", commandId: "facet-1", status: "configured", expiresAt }],
      ...overrides,
    }),
    ...(seats.length && { seats }),
  } as SupervisorTestimony;
}

function witness(stage: SeatWitness["stage"], overrides: Partial<SeatWitness> = {}): SeatWitness {
  return {
    seatId, epoch: 1, stage, at, coordinate: null, roots: [], refusal: null,
    ...(stage === "seated" && { coordinate: "/projects/p-1", roots: [{ path: "app", baseIdentity: revision, remote: "https://github.com/acme/app" }] }),
    ...overrides,
  };
}

function seated(seats: SeatConveyance[] = [conveyance()], machine: Partial<World["machines"][string]> = {}) {
  const view = world({ allocations: [structuredClone(seatAllocation)], seats }, {
    spans: [span("executing")], testimony: guest(), testimonyAgeSeconds: 0, ...machine,
  });
  const fixture = fakes(view);
  fixture.ports.codeHost.fetch = async () => ({ sealed: {} as never, expiresAt });
  const seatCommands = () => fixture.commands.filter(command => command.kind === "workspace-seat");
  return { view, fixture, seatCommands };
}

test("sends one workspace-seat command per seat epoch to the executing conduction's lane", async () => {
  const { view, fixture, seatCommands } = seated([conveyance(), conveyance()]);
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.deepEqual(seatCommands(), [{
    version: 1, commandId: seatId + "-1", kind: "workspace-seat", seatId, epoch: 1, principalId: "principal", workspaceId,
    roots: [{ path: "app", provider: "github", owner: "acme", repository: "app", revision, trackedBranch: "main" }], environmentPublicKey,
    branch: { title: "feat/coffee-subscription", system: "feat-coffee-subscription-" + workspaceId },
  }]);
  assert.match(seatCommands()[0].commandId, /^[A-Za-z0-9_-]{1,128}$/);
  assert.deepEqual(parseCommand(seatCommands()[0]), seatCommands()[0]);
  view.seats = [conveyance({ epoch: 2 })];
  await converge(fixture.ports, view);
  assert.deepEqual(seatCommands().map(command => command.commandId), [seatId + "-1", seatId + "-2"]);
  view.seats = [conveyance({ epoch: 1 })];
  await converge(fixture.ports, view);
  assert.equal(seatCommands().length, 2);
  assert.deepEqual(fixture.observations, []);
});

test("a selection from a platform that names no title still conveys the system branch", async () => {
  const untitled = conveyance();
  delete untitled.selection.title;
  const { view, fixture, seatCommands } = seated([untitled]);
  await converge(fixture.ports, view);
  const [command] = seatCommands();
  assert.deepEqual(command.kind === "workspace-seat" && command.branch, { title: "", system: "feat-coffee-subscription-" + workspaceId });
  assert.deepEqual(parseCommand(command), command);
});

test("workspace coordinates ride the seat command only toward a tooling-aware guest", async () => {
  const conveyed = conveyance({ organizationId: "org", projectName: "coffee", platformUrl: "https://platform.test" });
  const legacy = seated([conveyed]);
  await converge(legacy.fixture.ports, legacy.view);
  const [withheld] = legacy.seatCommands();
  assert.equal(withheld.kind === "workspace-seat" && withheld.organizationId, undefined);
  assert.deepEqual(parseCommand(withheld), withheld);

  const aware = seated([conveyed], {
    testimony: guest([], { tooling: { sdlcCli: "installed", session: "absent", mcp: "absent", gitIdentity: "absent" } }),
  });
  await converge(aware.fixture.ports, aware.view);
  const [carried] = aware.seatCommands();
  assert(carried.kind === "workspace-seat");
  assert.equal(carried.organizationId, "org");
  assert.equal(carried.projectName, "coffee");
  assert.equal(carried.platformUrl, "https://platform.test");
  assert.deepEqual(parseCommand(carried), carried);
});

test("an older guest that cannot read the seat command is named machine-upgrade-required once", async () => {
  const { view, fixture } = seated();
  await converge(fixture.ports, view);
  const refusedAck = { commandId: seatId + "-1", lane: "custodian" as const, acknowledgedAt: at, outcome: "refused" as const };
  view.machines[key].testimony = guest([], { acknowledgements: [{ ...refusedAck, kind: null, detail: "seat-conduction-mismatch" }] });
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations, []);
  view.machines[key].testimony = guest([], { acknowledgements: [{ ...refusedAck, kind: "workspace-seat", detail: "command-malformed" }] });
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations, [
    { seatId, epoch: 1, conductionId: "task-1", stage: "refused", at, refusal: "machine-upgrade-required" },
  ]);
});

test("waits while the machine rests and re-conveys to the woken conduction", async () => {
  const { view, fixture, seatCommands } = seated([conveyance()], { spans: [span("suspended")] });
  await converge(fixture.ports, view);
  assert.deepEqual(seatCommands(), []);
  assert.deepEqual(fixture.observations, []);
  view.machines[key].spans = [span("executing")];
  await converge(fixture.ports, view);
  assert.equal(seatCommands().length, 1);
  view.machines[key].spans = [span("terminal"), span("executing", { taskId: "task-2", spanIndex: 2 })];
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.equal(seatCommands().length, 2);
  assert.deepEqual(view.state.seats[seatId], { epoch: 1, machineKey: key, taskId: "task-2", environmentPublicKey });
});

test("relays guest witnesses bound to the current conduction once per stage", async () => {
  const { view, fixture } = seated();
  await converge(fixture.ports, view);
  view.machines[key].testimony = guest([witness("materializing")]);
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  view.seats = [];
  view.machines[key].testimony = guest([witness("seated")]);
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations, [
    { seatId, epoch: 1, conductionId: "task-1", stage: "materializing", at },
    {
      seatId, epoch: 1, conductionId: "task-1", stage: "seated", at, coordinate: "/projects/p-1",
      roots: [{ path: "app", baseIdentity: revision, remote: "https://github.com/acme/app" }],
    },
  ]);
});

test("retries an observation after a transport fault without losing the stage", async () => {
  const { view, fixture } = seated();
  await converge(fixture.ports, view);
  view.machines[key].testimony = guest([witness("conveying")]);
  const observe = fixture.ports.seatObserver.observe;
  let faults = 1;
  fixture.ports.seatObserver.observe = async (id, seen) => {
    if (faults-- > 0) throw new PortTransportFault(503);
    await observe(id, seen);
  };
  const events: string[] = [];
  await converge(fixture.ports, view, event => events.push(event));
  assert.ok(events.includes("custodian-action-retry:ObserveSeat"));
  assert.equal(view.state.seats[seatId].observed, undefined);
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations.map(seen => seen.stage), ["conveying"]);
});

test("treats seat-stale as settled without a retry loop", async () => {
  const { view, fixture, seatCommands } = seated();
  await converge(fixture.ports, view);
  view.machines[key].testimony = guest([witness("seated")]);
  let calls = 0;
  fixture.ports.seatObserver.observe = async () => {
    calls++;
    throw new PortRefusal("seat-stale");
  };
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.equal(calls, 1);
  assert.deepEqual(view.state.seats[seatId], { epoch: 1, machineKey: key, taskId: "task-1", environmentPublicKey, observed: "seated", settled: true });
  assert.equal(seatCommands().length, 1);
});

function replace(view: World) {
  view.machines[key].spans = [span("terminal"), span("executing", { taskId: "task-2", spanIndex: 2 })];
  view.machines[key].testimony = guest();
}

test("a seat-stale relay racing the conduction's replacement does not poison the epoch on the successor", async () => {
  const { view, fixture, seatCommands } = seated();
  await converge(fixture.ports, view);
  view.machines[key].testimony = guest([witness("seated")]);
  const observe = fixture.ports.seatObserver.observe;
  let stale = 0;
  fixture.ports.seatObserver.observe = async (id, seen) => {
    if (seen.conductionId === "task-1") {
      stale++;
      replace(view);
      throw new PortRefusal("seat-stale");
    }
    await observe(id, seen);
  };
  await converge(fixture.ports, view);
  assert.deepEqual(view.state.seats[seatId], { epoch: 1, machineKey: key, taskId: "task-1", environmentPublicKey, observed: "seated", settled: true });
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.equal(stale, 1);
  assert.deepEqual(seatCommands().map(command => command.commandId), [seatId + "-1", seatId + "-1"]);
  assert.deepEqual(view.state.seats[seatId], { epoch: 1, machineKey: key, taskId: "task-2", environmentPublicKey });
  view.machines[key].testimony = guest([witness("seated")]);
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations.map(seen => [seen.conductionId, seen.stage]), [["task-2", "seated"]]);
  assert.deepEqual(view.state.seats[seatId], { epoch: 1, machineKey: key, taskId: "task-2", environmentPublicKey, observed: "seated" });
});

test("relays a successor's testimony only once the seat was conveyed to that conduction", async () => {
  const { view, fixture, seatCommands } = seated();
  await converge(fixture.ports, view);
  view.seats = [];
  replace(view);
  view.machines[key].testimony = guest([witness("seated")]);
  await converge(fixture.ports, view);
  assert.equal(fixture.observations.length, 0);
  view.seats = [conveyance()];
  await converge(fixture.ports, view);
  assert.equal(seatCommands().length, 2);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations.map(seen => [seen.conductionId, seen.stage]), [["task-2", "seated"]]);
});

test("names a credential refusal against the successor after a closed seat on the replaced conduction", async () => {
  const { view, fixture, seatCommands } = seated();
  await converge(fixture.ports, view);
  view.machines[key].testimony = guest([witness("refused", { refusal: "source-unavailable" })]);
  await converge(fixture.ports, view);
  replace(view);
  view.machines[key].testimony = guest([], { codeHost: [] });
  fixture.ports.codeHost.fetch = async () => { throw new PortRefusal("connection-absent"); };
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.equal(seatCommands().length, 1);
  assert.deepEqual(fixture.observations.map(seen => [seen.conductionId, seen.stage, seen.refusal]), [
    ["task-1", "refused", "source-unavailable"], ["task-2", "refused", "source-credential-absent"],
  ]);
  assert.deepEqual(view.state.seats[seatId], { epoch: 1, machineKey: key, taskId: "task-2", environmentPublicKey, observed: "refused", settled: true });
});

test("a delayed observation of the replaced conduction never overwrites the successor's record", async () => {
  const { view, fixture } = seated();
  replace(view);
  const successor = { epoch: 1, machineKey: key, taskId: "task-2" };
  const old = { epoch: 1, machineKey: key, taskId: "task-1" };
  const seen = { seatId, epoch: 1, conductionId: "task-1", stage: "seated" as const, at };
  const save = async (patch: Partial<World["state"]>) => { Object.assign(view.state, patch); };
  view.state.seats = { [seatId]: successor };
  await observeSeat(fixture.ports, view, save, { machineKey: key, kind: "ObserveSeat", record: old, observation: seen }, () => {});
  assert.deepEqual(fixture.observations, []);
  assert.deepEqual(view.state.seats[seatId], successor);

  for (const outcome of ["accepted", "seat-stale"] as const) {
    view.state.seats = { [seatId]: old };
    fixture.ports.seatObserver.observe = async () => {
      view.state.seats = { [seatId]: successor };
      if (outcome === "seat-stale") throw new PortRefusal("seat-stale");
    };
    await observeSeat(fixture.ports, view, save, { machineKey: key, kind: "ObserveSeat", record: old, observation: seen }, () => {});
    assert.deepEqual(view.state.seats[seatId], successor);
  }
});

test("names missing code-host connection without sending the lane command", async () => {
  const { view, fixture, seatCommands } = seated([conveyance()], { testimony: guest([], { codeHost: [] }) });
  fixture.ports.codeHost.fetch = async () => { throw new PortRefusal("connection-absent"); };
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.deepEqual(seatCommands(), []);
  assert.deepEqual(fixture.observations, [{
    seatId, epoch: 1, conductionId: "task-1", stage: "refused", at, refusal: "source-credential-absent",
  }]);
});

test("names an expired code-host connection and serves the next epoch once it is renewed", async () => {
  const expired = [{ principalId: "principal", commandId: "facet-1", status: "expired" as const, expiresAt: at }];
  const { view, fixture, seatCommands } = seated([conveyance()], { testimony: guest([], { codeHost: expired }) });
  fixture.ports.codeHost.fetch = async () => { throw new PortRefusal("connection-expired"); };
  await converge(fixture.ports, view);
  assert.deepEqual(seatCommands(), []);
  assert.deepEqual(fixture.observations.map(seen => [seen.stage, seen.refusal]), [["refused", "source-credential-absent"]]);
  fixture.ports.codeHost.fetch = async () => ({ sealed: {} as never, expiresAt });
  view.state.codeHost = {};
  view.machines[key].testimony = guest();
  view.seats = [conveyance({ epoch: 2 })];
  await converge(fixture.ports, view);
  assert.deepEqual(seatCommands().map(command => command.commandId), [seatId + "-2"]);
});

test("waits while the code-host facet is in flight", async () => {
  const { view, fixture, seatCommands } = seated([conveyance()], { testimony: guest([], { codeHost: [] }) });
  await converge(fixture.ports, view);
  assert.deepEqual(seatCommands(), []);
  assert.deepEqual(fixture.observations, []);
});

test("does not relay a witness for a seat conveyed to another machine", async () => {
  const otherKey = machineKey("org", "project", "intruder");
  const { view, fixture } = seated();
  view.machines[otherKey] = {
    allocation: null, identity: { ...identity, principalId: "intruder", machineReservation: "machine:org:intruder" },
    spans: [span("executing", { taskId: "task-9" })], address: { bucket: "b", runPrefix: "other" },
    testimony: guest([witness("seated")]), testimonyAgeSeconds: 0, lastAddress: null,
  };
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations, []);
  view.machines[key].testimony = guest([witness("seated", { epoch: 7 })]);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations, []);
});

test("refuses a seat whose reservation names another holder's machine and ignores an unknown reservation", async () => {
  const { view, fixture, seatCommands } = seated([
    conveyance({ principalId: "someone-else" }),
    conveyance({ seatId: "6f0c7a52-3c1e-4c55-9d8e-1a2b3c4d5e6f", machineReservation: "machine:org:absent" }),
  ]);
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.deepEqual(seatCommands(), []);
  assert.deepEqual(fixture.observations, [{
    seatId, epoch: 1, conductionId: "task-1", stage: "refused", at, refusal: "machine-unavailable",
  }]);
});

test("concludes recorded seats when the machine retires, but not across an upgrade", async () => {
  const { view, fixture } = seated();
  await converge(fixture.ports, view);
  view.seats = [];
  view.machines[key].spans = [span("terminal")];
  view.state.upgrades = { [key]: { actId: "upgrade", predecessor: "task-1", input: {} as never } };
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations, []);
  view.state.upgrades = {};
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations, [{ seatId, epoch: 1, conductionId: "task-1", stage: "concluded", at: new Date(now).toISOString() }]);
});

test("an unavailable seat read is named and never blocks machine lifecycle", async () => {
  const { view, fixture } = seated();
  fixture.ports.seats.pending = async () => { throw new PortRefusal("platform-http-404"); };
  const read = await readWorld(fixture.ports);
  assert.deepEqual(read.seats, []);
  assert.equal(read.seatsUnavailable, "platform-http-404");
  const events: string[] = [];
  await converge(fixture.ports, read, event => events.push(event));
  assert.ok(events.includes("custodian-seats-unavailable:platform-http-404"));
  assert.ok(fixture.published.length > 0);
  assert.equal(view.seats?.length, 1);
});

test("reads pending seats and posts observations on the offering's scoped paths", async t => {
  const offeringPath = "/organizations/customer-1/dev-environment/offerings/machine";
  const observation = {
    seatId, epoch: 1, conductionId: "span-1", stage: "seated" as const, at, coordinate: "/projects/p-1",
    roots: [{ path: "app", baseIdentity: revision, remote: "https://github.com/acme/app" }],
  };
  const origin = await fakePlatform(t, [
    { method: "GET", path: offeringPath + "/seats/pending", response: success({ seats: [conveyance()] }) },
    {
      method: "GET", path: offeringPath + "/seats/pending",
      response: success({
        seats: [{
          ...conveyance(), organizationId: "customer-1", projectName: "coffee", platformUrl: "https://platform.test", futureField: true,
        }],
      }),
    },
    { method: "GET", path: offeringPath + "/seats/pending", response: success({ seats: [{ ...conveyance(), epoch: 0 }] }) },
    { method: "POST", path: offeringPath + "/seats/" + seatId + "/observe", body: observation, response: success({}) },
    {
      method: "POST", path: offeringPath + "/seats/" + seatId + "/observe", body: observation,
      status: 409, response: rejection("seat-stale"),
    },
  ]);
  const ports = createPlatformPorts(platformConfig({
    CUSTODIAN_PLATFORM_URL: origin, CUSTODIAN_PLATFORM_API_SECRET: "operator-test",
    CUSTODIAN_ORGANIZATION_ID: "customer-1", CUSTODIAN_OFFERING_COMPONENT: "machine",
    CUSTODIAN_ANCHOR_PROJECT: "origin", CUSTODIAN_ANCHOR_PROJECT_ID: "project-1",
    CUSTODIAN_COMPOSITION_PACKAGE: "composition-package-t3-code", CUSTODIAN_WITNESS_HORIZON_SECONDS: "90",
  }));
  assert.deepEqual(await ports.seats.pending(), [conveyance()]);
  assert.deepEqual(await ports.seats.pending(), [
    conveyance({ organizationId: "customer-1", projectName: "coffee", platformUrl: "https://platform.test" }),
  ]);
  await assert.rejects(ports.seats.pending(), { name: "PortRefusal", kind: "platform-response-invalid" });
  await ports.seatObserver.observe(seatId, observation);
  await assert.rejects(ports.seatObserver.observe(seatId, observation), { name: "PortRefusal", kind: "seat-stale" });
});

test("relays a successor's witness only from testimony bearing the key the command was conveyed to", async () => {
  const successorKey = generateEnvironmentKey().publicKey;
  const { view, fixture, seatCommands } = seated();
  await converge(fixture.ports, view);
  view.machines[key].testimony = guest([witness("seated")]);
  await converge(fixture.ports, view);
  view.machines[key].spans = [span("terminal"), span("executing", { taskId: "task-2", spanIndex: 2 })];
  view.machines[key].testimony = guest([witness("seated")], { environmentPublicKey: successorKey });
  await converge(fixture.ports, view);
  assert.deepEqual(seatCommands().map(command => [command.commandId, (command as { environmentPublicKey?: string }).environmentPublicKey]), [
    [seatId + "-1", environmentPublicKey], [seatId + "-1", successorKey],
  ]);
  assert.deepEqual(view.state.seats[seatId], { epoch: 1, machineKey: key, taskId: "task-2", environmentPublicKey: successorKey });
  view.machines[key].testimony = guest([witness("seated", { at: "2026-12-04T12:00:00.000Z" })]);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations.map(seen => seen.conductionId), ["task-1"]);
  view.machines[key].testimony = guest([witness("seated", { at: "2026-12-04T12:00:00.000Z" })], { environmentPublicKey: successorKey });
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.observations.map(seen => [seen.conductionId, seen.at]), [["task-1", at], ["task-2", "2026-12-04T12:00:00.000Z"]]);
  for (const command of seatCommands()) assert.deepEqual(parseCommand(command), command);
  assert.deepEqual(parseTestimony(guest([witness("seated")]), 0).seats?.map(seen => seen.stage), ["seated"]);
  assert.equal(Object.hasOwn(parseTestimony(guest(), 0), "seats"), false);
});
