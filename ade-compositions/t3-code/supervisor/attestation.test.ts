// sdlc:claim rel:ade-compositions/t3-code=cognition-usage-attestation=env:platform-intent-surface
import assert from "node:assert/strict";
import { test } from "node:test";
import { foldAssistantMessages } from "./cognition/consumption.ts";
import { World } from "./resident-fixture.test.ts";

const row = (providerID: string, id: string, tokens: unknown) => ({ data: JSON.stringify({ type: "assistant", model: { providerID, id }, tokens }) });

test("the orchestrator's own assistant records are folded per provided model", () => {
  const tokens = { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } };
  assert.deepEqual(foldAssistantMessages([
    row("openrouter", "anthropic/claude", tokens),
    row("openrouter", "anthropic/claude", tokens),
    row("anthropic", "claude", tokens),
    { data: JSON.stringify({ type: "assistant", model: { providerID: "openrouter", id: "x" } }) },
    { data: "not json" },
  ], "openrouter"), { "anthropic/claude": { requests: 2, input: 20, output: 14, cache: 8 } });
});

test("attests only advanced consumption with a stable witness id", async () => {
  const world = new World();
  const resident = world.resident();
  world.consumption = { "anthropic/claude": { requests: 2, input: 20, output: 14, cache: 8 } };
  await resident.attest();
  await resident.attest();
  assert.equal(world.attestations.length, 1);
  assert.deepEqual(world.attestations[0], {
    witness_id: "boot:anthropic/claude:2", observed_at: new Date(world.now).toISOString(), provider: "openrouter",
    model: "anthropic/claude", factors: { requests: 2, tokens: { input: 20, output: 14, cache: 8 } },
  });
  world.consumption = { "anthropic/claude": { requests: 3, input: 25, output: 20, cache: 8 } };
  await resident.attest();
  assert.deepEqual(world.attestations[1]!.factors, { requests: 1, tokens: { input: 5, output: 6, cache: 0 } });
  assert.equal(world.attestations[1]!.witness_id, "boot:anthropic/claude:3");
});

test("a refused attestation is retried with the same witness id", async () => {
  const world = new World();
  const resident = world.resident();
  world.consumption = { m: { requests: 1, input: 1, output: 1, cache: 0 } };
  world.refuse.attest = "platform-unavailable";
  await resident.attest();
  delete world.refuse.attest;
  await resident.attest();
  assert.deepEqual(world.attestations.map(a => a.witness_id), ["boot:m:1"]);
});

test("attested consumption already recorded in the ledger is not attested again", async () => {
  const world = new World();
  world.ledger = { m: { requests: 4, input: 1, output: 1, cache: 0 } };
  world.consumption = { m: { requests: 4, input: 1, output: 1, cache: 0 } };
  await world.resident().attest();
  assert.equal(world.attestations.length, 0);
});
