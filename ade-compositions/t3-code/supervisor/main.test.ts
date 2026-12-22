// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "./resident-fixture.test.ts";

const NOW_SECONDS = Date.parse("2026-12-22T00:00:00Z") / 1000;
const carriage = (token: string) => JSON.stringify({
  source: "provided-cognition", sourceIdentity: "i", expiresAt: "2026-12-22T01:00:00Z",
  value: JSON.stringify({ provider: "openrouter", access_token: token, expires_at_unix: NOW_SECONDS + 3600 }),
});

test("the facet is seeded before T3 first starts and a rotation restarts T3", async () => {
  const world = new World();
  let environment: Record<string, string> = {};
  const seeded: string[] = [];
  const resident = world.resident({
    seeder: {
      apply: async facet => { seeded.push(facet.access_token); environment = { OPENROUTER_API_KEY: facet.access_token }; return true; },
      environment: () => environment,
    },
  });
  world.facet = carriage("sk-1");
  await resident.tick();
  assert.deepEqual(world.starts.map(env => env.OPENROUTER_API_KEY), ["sk-1"]);
  await resident.tick();
  assert.equal(world.starts.length, 1);
  world.facet = carriage("sk-2");
  await resident.tick();
  assert.deepEqual(seeded, ["sk-1", "sk-2"]);
  assert.deepEqual(world.starts.map(env => env.OPENROUTER_API_KEY), ["sk-1", "sk-2"]);
});

test("a malformed facet leaves the orchestrator unseeded and the engine truthful", async () => {
  const world = new World();
  world.facet = JSON.stringify({ facets: [{ provider: "openrouter", api_key: "sk" }] });
  await world.resident().tick();
  assert.ok(world.reports.includes("facet-malformed"));
  assert.deepEqual(world.starts, [{ T3CODE_PORT: "6768" }]);
  assert.equal(world.latest()?.engine.standing, "met");
});

test("a T3 that exits is restarted with backoff", async () => {
  const world = new World();
  const resident = world.resident();
  world.healthy = false;
  await resident.tick();
  world.running = false;
  await resident.tick();
  assert.equal(world.starts.length, 1);
  world.now += 2000;
  await resident.tick();
  assert.equal(world.starts.length, 2);
  assert.deepEqual(world.latest(), { engine: { standing: "unmet", reason: "orchestrator-starting" } });
});
