// sdlc:claim rel:ade-compositions/t3-code=resident-coordinate-registration=env:platform-intent-surface
import assert from "node:assert/strict";
import { test } from "node:test";
import { REGISTER_RETRY_MS } from "./main.ts";
import { COORDINATE, World } from "./resident-fixture.test.ts";

test("the resident registers its private address and coordinate once per boot", async () => {
  const world = new World();
  const resident = world.resident();
  await resident.tick();
  await resident.tick();
  assert.deepEqual(world.registrations, [["10.0.0.5", 6768, COORDINATE]]);
});

test("re-registers after the private address changes", async () => {
  const world = new World();
  const resident = world.resident();
  await resident.tick();
  world.address = "10.0.0.9";
  await resident.tick();
  assert.deepEqual(world.registrations, [["10.0.0.5", 6768, COORDINATE], ["10.0.0.9", 6768, COORDINATE]]);
  assert.deepEqual(world.latest(), { engine: { standing: "met" }, attach: COORDINATE });
});

test("a refused registration is retried after its interval", async () => {
  const world = new World();
  world.refuse.register = "platform-unavailable";
  const resident = world.resident();
  await resident.tick();
  delete world.refuse.register;
  await resident.tick();
  assert.equal(world.registrations.length, 0);
  assert.deepEqual(world.latest(), { engine: { standing: "unmet", reason: "edge-unregistered" } });
  world.now += REGISTER_RETRY_MS;
  await resident.tick();
  assert.equal(world.registrations.length, 1);
});
