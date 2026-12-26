// sdlc:claim rel:ade-compositions/t3-code=resident-coordinate-registration=env:platform-intent-surface
import assert from "node:assert/strict";
import { test } from "node:test";
import { REGISTER_RETRY_MS } from "./main.ts";
import { COORDINATE, HTTP_ADDRESS, World } from "./resident-fixture.test.ts";

test("the resident registers its private address and coordinate once per boot", async () => {
  const world = new World();
  const resident = world.resident();
  await resident.tick();
  await resident.tick();
  assert.deepEqual(world.registrations, [[HTTP_ADDRESS, COORDINATE]]);
});

test("re-registers after the private address changes", async () => {
  const world = new World();
  const resident = world.resident();
  await resident.tick();
  world.address = { ...HTTP_ADDRESS, host: "10.0.0.9" };
  await resident.tick();
  assert.deepEqual(world.registrations, [[HTTP_ADDRESS, COORDINATE], [{ ...HTTP_ADDRESS, host: "10.0.0.9" }, COORDINATE]]);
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

test("a grounded https coordinate is registered once and re-registered when it changes", async () => {
  const world = new World();
  const first = { scheme: "https" as const, host: "6768-sbx1.e2b.app", port: 443 };
  const second = { ...first, host: "6768-sbx2.e2b.app" };
  world.address = first;
  const resident = world.resident();
  await resident.tick();
  await resident.tick();
  assert.deepEqual(world.registrations, [[first, COORDINATE]]);
  world.address = second;
  await resident.tick();
  assert.deepEqual(world.registrations, [[first, COORDINATE], [second, COORDINATE]]);
  assert.deepEqual(world.latest(), { engine: { standing: "met" }, attach: COORDINATE });
});
