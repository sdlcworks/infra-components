// sdlc:claim rel:ade-compositions/t3-code=resident-coordinate-registration=env:platform-intent-surface
import assert from "node:assert/strict";
import { test } from "node:test";
import { REGISTER_RETRY_MIN_MS, REGISTER_RETRY_MS } from "./main.ts";
import { PlatformRefused } from "./platform/cli.ts";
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
  const begun = world.now;
  const attempts: number[] = [];
  let refused = true;
  const resident = world.resident({
    lane: {
      pending: async () => [],
      deliver: async () => "delivered",
      register: async () => {
        attempts.push(world.now - begun);
        if (refused) throw new PlatformRefused("platform-unavailable");
      },
      attest: async () => {},
    },
  });
  await resident.tick();
  for (const due of [3000, 9000, 21_000, 45_000, 75_000]) {
    const made = attempts.length;
    world.now = begun + due - 1;
    await resident.tick();
    assert.equal(attempts.length, made);
    world.now = begun + due;
    await resident.tick();
  }
  assert.deepEqual(attempts, [0, 3000, 9000, 21_000, 45_000, 75_000]);
  refused = false;
  world.now = begun + 75_000 + REGISTER_RETRY_MS;
  await resident.tick();
  refused = true;
  world.address = { ...HTTP_ADDRESS, host: "10.0.0.9" };
  await resident.tick();
  assert.equal(attempts.length, 8);
  world.now += REGISTER_RETRY_MIN_MS - 1;
  await resident.tick();
  assert.equal(attempts.length, 8);
  world.now += 1;
  await resident.tick();
  assert.equal(attempts.length, 9);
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
