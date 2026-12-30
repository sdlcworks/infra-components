// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { DELIVERY_GRACE_MS } from "./cognition/lease.ts";
import { PAIRING_POLL_INTERVAL, PROJECT_RETRY_MS, STARTING_POLL_INTERVAL } from "./main.ts";
import { demandFor, grounding, World } from "./resident-fixture.test.ts";
import { workspaceCheckouts } from "./t3/projects.ts";

const NOW_SECONDS = Date.parse("2026-12-22T00:00:00Z") / 1000;
const facet = (token: string, seconds = 3600) => ({ provider: "openrouter" as const, access_token: token, expires_at_unix: NOW_SECONDS + seconds });
const carriage = (token: string, seconds?: number) => JSON.stringify({
  source: "provided-cognition", sourceIdentity: "i", expiresAt: "2026-12-22T01:00:00Z", value: JSON.stringify(facet(token, seconds)),
});

test("the facet is seeded before T3 first starts and a change to what T3 was started with restarts it", async () => {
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

test("a renewed lease is adopted without restarting T3 and testified to its new horizon", async () => {
  const world = new World();
  const resident = world.resident({ seeder: { apply: async () => false, environment: () => ({}) } });
  world.facet = carriage("sk-1", 30);
  world.renewal = facet("sk-2", 7200);
  await resident.tick();
  assert.deepEqual(world.latest()?.cognition, { standing: "met", until: "2026-12-22T00:00:30.000Z" });
  world.now += DELIVERY_GRACE_MS;
  await resident.tick();
  await settle();
  await resident.tick();
  assert.equal(world.renewals, 1);
  assert.deepEqual(world.latest()?.cognition, { standing: "met", until: "2026-12-22T02:00:00.000Z" });
  assert.equal(world.latest()?.engine.standing, "met");
  assert.equal(world.starts.length, 1);
});

test("a lease that lapsed is testified with its cause and leaves the engine standing", async () => {
  const world = new World();
  const resident = world.resident({ seeder: { apply: async () => false, environment: () => ({}) } });
  world.facet = carriage("sk-1", 30);
  world.refuse.renew = "provided_cognition_exhausted";
  await resident.tick();
  world.now += DELIVERY_GRACE_MS;
  await resident.tick();
  await settle();
  await resident.tick();
  assert.deepEqual(world.latest()?.cognition, { standing: "lapsed", reason: "provided_cognition_exhausted" });
  assert.equal(world.latest()?.engine.standing, "met");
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

test("the browser aide begins only after registration, once, and holds up neither pairing nor the next tick", async () => {
  const world = new World();
  let begun = 0;
  const resident = world.resident({ prepareBrowser: () => { begun += 1; return new Promise(() => {}); } });
  world.healthy = false;
  await resident.tick();
  assert.equal(begun, 0);
  world.healthy = true;
  await resident.tick();
  assert.equal(world.registrations.length, 1);
  assert.equal(begun, 1);
  world.demands = [demandFor("s".repeat(43)).demand];
  await resident.tick();
  assert.equal(world.deliveries.length, 1);
  assert.equal(begun, 1);
});

test("a browser aide that fails is reported once and leaves the machine serving", async () => {
  const world = new World();
  const resident = world.resident({ prepareBrowser: async () => { throw new Error("apt"); } });
  await resident.tick();
  await settle();
  await resident.tick();
  assert.deepEqual(world.reports, ["browser-host-unprepared"]);
  assert.equal(world.registrations.length, 1);
});

test("a pending demand is answered before projects are added", async () => {
  const world = new World();
  world.demands = [demandFor("s".repeat(43)).demand];
  let answered = -1;
  await world.resident({
    grounding: { ...grounding, workspaceRoot: "/workspace" }, checkouts: async () => ["/workspace/web"],
    addProject: async () => { answered = world.deliveries.length; },
  }).tick();
  assert.equal(answered, 1);
});

test("a starting engine is looked at every half second, a serving one every three", async () => {
  const world = new World();
  world.healthy = false;
  const controller = new AbortController();
  const waits: number[] = [];
  await world.resident().run(controller.signal, async milliseconds => {
    waits.push(milliseconds);
    if (waits.length === 2) world.healthy = true;
    if (waits.length === 3) controller.abort();
  });
  assert.deepEqual(waits, [STARTING_POLL_INTERVAL, STARTING_POLL_INTERVAL, PAIRING_POLL_INTERVAL]);
});
