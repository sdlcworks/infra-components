// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRegistration } from "../../access-broker/src/machines.ts";
import { BrokerHttpRegistrar } from "../src/adapters/broker-http.ts";
import { converge, readWorld } from "../src/converge.ts";
import { READY_WITNESS_SECONDS, REGISTRATION_RETAIN_SECONDS } from "../src/constants.ts";
import { act, at, fakes, identity, key, listen, now, span, testimony, world } from "./fakes.ts";

test("registration standing follows custody and readiness and passes the actual broker parser", async () => {
  for (const [state, ready, standing] of [
    ["reserved", false, "waking"], ["dispatched", false, "waking"], ["provisioning", false, "waking"],
    ["executing", false, "waking"], ["executing", true, "running"], ["suspended", true, "resting"],
    ["disrupted", true, "resting"], ["terminal", false, "retired"],
  ] as const) {
    const current = span(state);
    const view = world({}, {
      spans: [current], testimony: ready ? testimony() : null, testimonyAgeSeconds: ready ? 0 : null,
      lastAddress: listen,
    });
    const fixture = fakes(view);
    await converge(fixture.ports, view);
    assert.deepEqual(parseRegistration(fixture.registrations[0]), {
      version: 1, machineName: "m-zx3bvev6wpk3komi2m", organizationId: "org", memberPrincipalId: "principal",
      epoch: 1, admittedPrincipalIds: ["principal"], standing, private: listen,
    });
  }
});

test("testimony older than three missed heartbeats stops reading as running and shows booting", async () => {
  const view = world({}, { spans: [span("executing")], testimony: testimony(), testimonyAgeSeconds: READY_WITNESS_SECONDS });
  const fixture = fakes(view);
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.published.map(item => [item.standing, item.wakingProgress]), [["running", "ready"]]);
  view.machines[key].testimonyAgeSeconds = READY_WITNESS_SECONDS + 1;
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.published.map(item => [item.standing, item.wakingProgress]), [
    ["running", "ready"], ["waking", "booting"],
  ]);
  assert.equal(fixture.registrations.at(-1)?.standing, "waking");
});

test("every tick republishes registration, retains the last address and deduplicates presence", async () => {
  const view = world({}, { spans: [span("executing")], testimony: testimony(), testimonyAgeSeconds: 0 });
  const fixture = fakes(view);
  await converge(fixture.ports, view);
  await converge(fixture.ports, view);
  assert.equal(fixture.published.length, 1);
  const machine = view.machines[key];
  machine.testimony = testimony({
    readiness: { state: "starting", ade: { kind: "t3-code", version: "0.1.13" }, listen: null },
  });
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.registrations.map(item => [item.standing, item.private]), [
    ["running", listen], ["running", listen], ["waking", listen],
  ]);
  assert.deepEqual(fixture.published.map(item => item.wakingProgress), ["ready", "booting"]);
});

test("waking without an address is only published as presence and terminal registration expires", async () => {
  const view = world({}, { spans: [span("provisioning")] });
  const fixture = fakes(view);
  await converge(fixture.ports, view);
  assert.equal(fixture.registrations.length, 0);
  assert.equal(fixture.published[0].standing, "waking");
  view.machines[key].spans = [span("terminal", { executingSince: at })];
  view.machines[key].lastAddress = listen;
  await converge(fixture.ports, view);
  view.nowMs = now + REGISTRATION_RETAIN_SECONDS * 1000;
  await converge(fixture.ports, view);
  assert.deepEqual(fixture.registrations.map(item => item.standing), ["retired"]);
  assert.deepEqual(fixture.calls, [["remove", fixture.registrations[0].machineName]]);
});

test("the bearer admin adapter republishes after broker restart and retries a failed registration", async () => {
  const view = world({}, { spans: [span("executing")], testimony: testimony() });
  const fixture = fakes(view);
  const registered = new Map<string, unknown>();
  const reports: string[] = [];
  let available = false;
  const request: typeof fetch = async (url, options) => {
    assert.equal(new Headers(options?.headers).get("authorization"), "Bearer admin-fixture");
    assert.match(String(url), /^http:\/\/broker\.invalid\/registrations\/m-[a-z2-7]+$/);
    if (!available) return new Response(null, { status: 503 });
    const name = new URL(String(url)).pathname.split("/").at(-1)!;
    if (options?.method === "PUT") registered.set(name, parseRegistration(JSON.parse(String(options.body))));
    else if (options?.method === "DELETE") registered.delete(name);
    return new Response(null, { status: 204 });
  };
  fixture.ports.broker = new BrokerHttpRegistrar("http://broker.invalid", "admin-fixture", request);
  await converge(fixture.ports, view, event => reports.push(event));
  assert.deepEqual(reports, ["custodian-action-retry:Register"]);
  assert.equal(fixture.published.length, 1);
  available = true;
  await converge(fixture.ports, view);
  assert.equal(registered.size, 1);
  const [name, registration] = [...registered][0];
  registered.clear();
  await converge(fixture.ports, view);
  assert.deepEqual(registered.get(name), registration);
  await fixture.ports.broker.remove(name);
  assert.equal(registered.size, 0);
});

test("changed effective admissions republish the full tuple at a durable higher epoch", async () => {
  const view = world({}, { spans: [span("executing")], testimony: testimony() });
  const current = view.allocations[0];
  current.admittedPrincipalIds = ["worker-a", "principal", "worker-b"];
  const fixture = fakes(view);
  const tick = async () => converge(fixture.ports, await readWorld(fixture.ports));
  await tick();
  const first = fixture.registrations[0];
  assert.deepEqual(first, {
    version: 1, machineName: "m-zx3bvev6wpk3komi2m", organizationId: "org", memberPrincipalId: "principal",
    admittedPrincipalIds: ["principal", "worker-a", "worker-b"], epoch: 1, standing: "running", private: listen,
  });
  current.admittedPrincipalIds.reverse();
  view.acts = [{ ...act("arrival"), principalId: "worker-a", machineReservation: current.allocationId }];
  await tick();
  assert.deepEqual(fixture.registrations.at(-1), first);
  assert.deepEqual(fixture.calls, []);

  current.admittedPrincipalIds = ["principal", "worker-b"];
  await tick();
  assert.deepEqual(fixture.registrations.at(-1), {
    ...first, admittedPrincipalIds: ["principal", "worker-b"], epoch: 2,
  });
  assert.deepEqual((await fixture.ports.state.read()).registrations[key]?.registration, fixture.registrations.at(-1));
  await tick();
  assert.equal(fixture.registrations.at(-1)?.epoch, 2);
});

test("a co-worker neither summons at rest nor mints a pairing after admission is lost", async () => {
  const view = world({}, { spans: [span("suspended")], testimony: testimony() });
  const allocation = view.allocations[0];
  allocation.admittedPrincipalIds = [identity.principalId, "worker"];
  view.acts = [{ ...act("arrival"), principalId: "worker", machineReservation: allocation.allocationId }];
  const fixture = fakes(view);
  const tick = async () => converge(fixture.ports, await readWorld(fixture.ports));
  await tick();
  assert.deepEqual(fixture.calls, []);
  assert.deepEqual(fixture.acknowledgements, [{ actId: "arrival", outcome: { kind: "refused", name: "machine-awaiting-holder" } }]);

  view.machines[key].spans = [span("executing")];
  const pair = { ...act("pairing"), principalId: "worker", machineReservation: allocation.allocationId };
  view.acts = [pair];
  await tick();
  const command = fixture.commands[0];
  assert.ok(command?.kind === "pairing-mint");
  assert.equal(command.principalId, "worker");
  allocation.admittedPrincipalIds = [identity.principalId];
  view.acts = [{ ...pair, actId: "later-pairing", sessionRef: "later" }];
  await tick();
  assert.equal(fixture.commands.length, 1);
  assert.deepEqual(fixture.acknowledgements.at(-1), {
    actId: "later-pairing", outcome: { kind: "refused", name: "not-entitled" },
  });
});

test("publishes a shared reservation before summon and withdraws it when no allocation remains", async () => {
  const view = world();
  const allocation = view.allocations[0];
  allocation.admittedPrincipalIds = [identity.principalId, "worker"];
  const fixture = fakes(view);
  const tick = async () => converge(fixture.ports, await readWorld(fixture.ports));
  await tick();
  assert.deepEqual(parseRegistration(fixture.registrations[0]), {
    version: 1, machineName: "m-zx3bvev6wpk3komi2m", organizationId: "org", memberPrincipalId: "principal",
    admittedPrincipalIds: ["principal", "worker"], epoch: 1, standing: "not-summoned", private: null,
  });
  view.acts = [{ ...act("arrival"), principalId: "worker", machineReservation: allocation.allocationId }];
  await tick();
  assert.deepEqual(fixture.calls, []);
  assert.deepEqual(fixture.acknowledgements.at(-1), {
    actId: "arrival", outcome: { kind: "refused", name: "machine-awaiting-holder" },
  });
  view.acts = [];
  view.allocations = [];
  await tick();
  await tick();
  assert.deepEqual(fixture.calls, [["remove", fixture.registrations[0].machineName]]);
  view.allocations = [allocation];
  await tick();
  assert.equal(fixture.registrations.at(-1)?.epoch, 2);
});
