// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { foldUsage } from "../src/attest/usage.ts";
import { converge } from "../src/converge.ts";
import { at, fakes, identity, key, span, testimony, world } from "./fakes.ts";

const ids = { ...identity, machineTaskSpan: "task-1", reservationKey: span("executing").reservationKey };
function sample(sequence: number, requests: number, tokens: number) {
  return testimony({
    sequence, cognition: { observability: "per-instance", instances: [{
      providerKey: "xai", instanceId: "provided-xai", status: "configured", detail: null,
      consumption: { requests, tokens: { input: tokens, output: tokens, cache: 0 }, since: at },
    }] },
  });
}

test("attestation emits a material-free delta once per span, instance and watermark", () => {
  const first = foldUsage({}, sample(1, 5, 8), ids);
  const second = foldUsage(first.next, sample(2, 7, 11), ids);
  assert.deepEqual(second.facts, [{
    organizationId: "org", projectId: "project", provider: { specification: "provided_cognition", provider: "xai" },
    modelGroup: null, modelIdentity: null, machineTaskSpan: ids.machineTaskSpan, memberPrincipalId: "principal",
    instanceId: "provided-xai", witness: "ade-resident-supervisor", observedAt: at, watermark: 2,
    factors: { requests: 2, tokens: { input: 3, output: 3, cache: 0 } },
  }]);
  assert.deepEqual(foldUsage(second.next, sample(2, 7, 11), ids).facts, []);
  assert.deepEqual(foldUsage(second.next, sample(3, 7, 11), ids).facts, []);
});

test("a counter decrease resets the witness base without attesting that sample", () => {
  const first = foldUsage({}, sample(1, 7, 11), ids);
  const reset = foldUsage(first.next, sample(2, 1, 2), ids);
  assert.deepEqual(reset.facts, []);
  assert.deepEqual(foldUsage(reset.next, sample(3, 4, 6), ids).facts[0].factors, {
    requests: 3, tokens: { input: 4, output: 4, cache: 0 },
  });
});

test("a lost receipt replays the original usage before attesting a newer cumulative sample", async () => {
  const view = world({}, { spans: [span("executing")], testimony: sample(4, 3, 2), testimonyAgeSeconds: 0 });
  const fixture = fakes(view);
  const attest = fixture.ports.usage.attest;
  fixture.ports.usage.attest = async fact => {
    await attest(fact);
    throw new Error("receipt-lost");
  };
  await converge(fixture.ports, view);
  assert.deepEqual((await fixture.ports.state.read()).attested, {});
  fixture.ports.usage.attest = attest;
  view.state = await fixture.ports.state.read();
  view.machines[key].testimony = sample(5, 7, 8);
  await converge(fixture.ports, view);
  assert.equal(Object.values((await fixture.ports.state.read()).attested)[0].watermark, 4);
  await converge(fixture.ports, view);
  assert.equal(fixture.facts.length, 3);
  assert.deepEqual(fixture.facts[0], fixture.facts[1]);
  assert.equal(fixture.facts[2].machineTaskSpan, "task-1");
  assert.equal(fixture.facts[2].watermark, 5);
  assert.deepEqual(fixture.facts[2].factors, { requests: 4, tokens: { input: 6, output: 6, cache: 0 } });
  assert.deepEqual((await fixture.ports.state.read()).pendingUsage, {});
});
