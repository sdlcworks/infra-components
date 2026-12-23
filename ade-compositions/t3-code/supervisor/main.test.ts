// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PROJECT_RETRY_MS } from "./main.ts";
import { grounding, World } from "./resident-fixture.test.ts";
import { workspaceCheckouts } from "./t3/projects.ts";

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

test("a checkout appearing in the workspace is registered once, only while T3 is healthy and without restarting it", async t => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "resident-workspace-"));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const world = new World();
  const resident = world.resident({ grounding: { ...grounding, workspaceRoot }, checkouts: workspaceCheckouts });
  await resident.tick();
  assert.deepEqual(world.added, []);
  await mkdir(join(workspaceRoot, "web", ".git"), { recursive: true });
  world.healthy = false;
  await resident.tick();
  assert.deepEqual(world.added, []);
  world.healthy = true;
  await resident.tick();
  await resident.tick();
  assert.deepEqual(world.added, [join(workspaceRoot, "web")]);
  assert.equal(world.starts.length, 1);
});

test("a refused registration is retried after its delay", async () => {
  const world = new World();
  let attempts = 0;
  const resident = world.resident({
    grounding: { ...grounding, workspaceRoot: "/workspace" },
    checkouts: async () => ["/workspace/web"],
    addProject: async () => { attempts += 1; if (attempts === 1) throw new Error("project-add-failed"); },
  });
  await resident.tick();
  await resident.tick();
  assert.equal(attempts, 1);
  assert.deepEqual(world.reports, ["workspace-project-unregistered"]);
  world.now += PROJECT_RETRY_MS;
  await resident.tick();
  await resident.tick();
  assert.equal(attempts, 2);
});

test("without a workspace root nothing is looked for or registered", async () => {
  const world = new World();
  await world.resident({ checkouts: async () => assert.fail("workspace read") }).tick();
  assert.deepEqual(world.added, []);
  assert.deepEqual(world.reports, []);
});
