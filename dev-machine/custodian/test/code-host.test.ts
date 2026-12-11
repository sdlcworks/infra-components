// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { CODE_HOST_REFRESH_HORIZON_MS, CODE_HOST_STANDING_PROBE_MS } from "../src/code-host.ts";
import { converge } from "../src/converge.ts";
import { fakes, key, span, testimony, world } from "./fakes.ts";

const environmentPublicKey = "environment-key";

function machine() {
  const view = world({}, { spans: [span("executing")], testimony: testimony({ environmentPublicKey }) });
  const fixture = fakes(view);
  const fetches: number[] = [];
  fixture.ports.codeHost.fetch = async () => {
    fetches.push(view.nowMs);
    return { sealed: {} as never, expiresAt: new Date(view.nowMs + 60 * 60_000).toISOString() };
  };
  const facets = () => fixture.commands.filter(command => command.kind === "member-code-host-facet");
  const witness = () => {
    const last = facets().at(-1)!;
    const delivery = Object.values(view.state.codeHost).at(-1)!;
    view.machines[key].testimony = testimony({
      environmentPublicKey,
      codeHost: [{ principalId: "principal", status: "configured", commandId: last.commandId, expiresAt: delivery.expiresAt }],
    });
  };
  const tick = async (advance = 15_000) => {
    view.nowMs += advance;
    await converge(fixture.ports, view, assert.fail);
  };
  return { view, fixture, fetches, facets, witness, tick };
}

test("a configured credential is not re-sent every tick", async () => {
  const { facets, witness, tick, fetches } = machine();
  await tick();
  assert.equal(facets().length, 1);
  witness();
  for (let index = 0; index < 4 * 40; index += 1) await tick();
  assert.equal(facets().length, 1);
  assert.ok(fetches.length <= 1 + Math.ceil((40 * 60_000) / CODE_HOST_STANDING_PROBE_MS));
});

test("a credential is renewed once inside the refresh horizon", async () => {
  const { facets, witness, tick } = machine();
  await tick();
  witness();
  await tick(60 * 60_000 - CODE_HOST_REFRESH_HORIZON_MS + 1000);
  assert.equal(facets().length, 2);
  await tick();
  assert.equal(facets().length, 2);
  witness();
  await tick();
  assert.equal(facets().length, 2);
});

test("an unanswered delivery is retried after the acknowledgement wait, not before", async () => {
  const { facets, tick } = machine();
  await tick();
  await tick();
  await tick();
  assert.equal(facets().length, 1);
  await tick(45_000);
  assert.equal(facets().length, 2);
});

test("a changed sharing standing re-sends the credential", async () => {
  const { view, facets, witness, tick } = machine();
  await tick();
  witness();
  await tick();
  assert.equal(facets().length, 1);
  assert.equal(facets()[0].defaultForMachineUser, true);
  view.allocations[0].admittedPrincipalIds = ["principal", "worker"];
  await tick();
  assert.equal(facets().length, 2);
  assert.equal(facets()[1].defaultForMachineUser, undefined);
});

test("a withdrawn connection is retired at the next standing probe", async () => {
  const { fixture, facets, witness, tick } = machine();
  await tick();
  witness();
  fixture.ports.codeHost.fetch = async () => { throw new (await import("../src/ports.ts")).PortRefusal("connection-absent"); };
  await tick();
  assert.equal(fixture.commands.some(command => command.kind === "retire-code-host-facet"), false);
  await tick(CODE_HOST_STANDING_PROBE_MS);
  assert.equal(fixture.commands.at(-1)?.kind, "retire-code-host-facet");
  assert.equal(facets().length, 1);
});


