// sdlc:claim rel:ade-compositions/t3-code=environment-status-testimony=env:platform-intent-surface
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HTTP_ADDRESS, World } from "./resident-fixture.test.ts";
import { removeTestimony, writeTestimony } from "./testimony.ts";

test("the registration stands only after T3 health", async () => {
  const world = new World();
  world.healthy = false;
  const resident = world.resident();
  await resident.tick();
  assert.equal(world.standing, null);
  assert.equal(world.registrations.length, 0);
  world.healthy = true;
  await resident.tick();
  assert.deepEqual(world.standing, { position: 1, address: HTTP_ADDRESS });
});

test("nothing is registered and the cause is reported while IMDS is unreachable", async () => {
  const world = new World();
  world.address = new Error("imds-token-unavailable");
  const resident = world.resident();
  await resident.tick();
  await resident.tick();
  assert.equal(world.standing, null);
  assert.deepEqual(world.reports, ["edge-unregistered", "edge-unregistered"]);
  assert.equal(world.registrations.length, 0);
  world.address = HTTP_ADDRESS;
  await resident.tick();
  assert.deepEqual(world.standing, { position: 1, address: HTTP_ADDRESS });
});

test("an ended machine session is reported and withdraws nothing", async () => {
  const world = new World();
  const resident = world.resident();
  await resident.tick();
  world.refuse.pending = "machine-session-ended";
  await resident.tick();
  assert.deepEqual(world.reports, ["pairing-pending-refused:machine-session-ended"]);
  assert.deepEqual(world.withdrawals, []);
  assert.deepEqual(world.standing, { position: 1, address: HTTP_ADDRESS });
});

test("an unconfigured edge is reported by name", async () => {
  const world = new World();
  world.refuse.register = "edge-unconfigured";
  await world.resident().tick();
  assert.equal(world.standing, null);
  assert.deepEqual(world.reports, ["registration-refused:edge-unconfigured"]);
});

test("a machine without a delivered lease writes no testimony", async () => {
  const world = new World();
  const resident = world.resident();
  await resident.tick();
  await resident.tick();
  assert.deepEqual(world.testimonies, []);
});

test("the testimony file is written atomically, private, and removed on exit", async t => {
  const root = await mkdtemp(join(tmpdir(), "testimony-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, ".sdlc", "resident-testimony.json");
  await writeTestimony(path, { cognition: { standing: "renewing" } });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { cognition: { standing: "renewing" } });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(root, ".sdlc")), ["resident-testimony.json"]);
  await removeTestimony(path);
  assert.deepEqual(await readdir(join(root, ".sdlc")), []);
});

test("a terminated resident removes its testimony and stops T3", async () => {
  const world = new World();
  const controller = new AbortController();
  await world.resident().run(controller.signal, async () => { controller.abort(); });
  assert.equal(world.removed, true);
  assert.equal(world.running, false);
});
