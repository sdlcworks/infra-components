// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { converge } from "../src/converge.ts";
import { COGNITION_ACK_WAIT_MS, COGNITION_RECHECK_MS } from "../src/decide.ts";
import { PortRefusal } from "../src/ports.ts";
import { fakes, key, span, testimony, world } from "./fakes.ts";

const environmentPublicKey = "environment-key";

function machine(refusal?: string) {
  const view = world({}, { spans: [span("executing")], testimony: testimony({ environmentPublicKey }) });
  const fixture = fakes(view);
  const requests: Array<{ conductionId: string; environmentPublicKey: string; commandId: string }> = [];
  fixture.ports.cognition.fetch = async request => {
    requests.push(request);
    if (refusal) throw new PortRefusal(refusal);
    return { sealed: { commandId: request.commandId } as never };
  };
  const facets = () => fixture.commands.filter(command => command.kind === "provided-cognition-facet");
  const tick = async (advance = 15_000) => {
    view.nowMs += advance;
    await converge(fixture.ports, view, assert.fail);
  };
  return { view, fixture, requests, facets, tick };
}

test("a running span with no provider instance receives the sealed facet for its environment key", async () => {
  const { facets, requests, tick } = machine();
  await tick();
  assert.equal(facets().length, 1);
  assert.equal(requests[0].environmentPublicKey, environmentPublicKey);
  assert.equal(facets()[0].commandId, requests[0].commandId);
});

test("a configured instance stops further deliveries", async () => {
  const { view, facets, tick } = machine();
  await tick();
  view.machines[key].testimony = testimony({
    environmentPublicKey,
    cognition: { observability: "unavailable", instances: [{ providerKey: "openrouter", instanceId: "provided-openrouter", status: "configured", detail: null, consumption: null }] },
  });
  for (let index = 0; index < 200; index += 1) await tick();
  assert.equal(facets().length, 1);
});

test("an unanswered facet is re-sent after the acknowledgement wait, not before", async () => {
  const { facets, tick } = machine();
  await tick();
  await tick();
  assert.equal(facets().length, 1);
  await tick(COGNITION_ACK_WAIT_MS);
  assert.equal(facets().length, 2);
});

test("a span that elects no provided cognition is asked again only after the recheck interval", async () => {
  const { facets, requests, tick } = machine("provided_cognition_not_elected");
  await tick();
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(facets().length, 0);
  await tick(COGNITION_RECHECK_MS);
  assert.equal(requests.length, 2);
});
