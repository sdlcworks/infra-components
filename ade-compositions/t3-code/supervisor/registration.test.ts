// sdlc:claim rel:ade-compositions/t3-code=resident-coordinate-registration=env:platform-intent-surface
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT_WITHDRAW_ATTEMPTS, REGISTER_RETRY_MIN_MS, REGISTER_RETRY_MS, type Resident, T3_RESTART_BACKOFF_MS } from "./main.ts";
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
        return attempts.length;
      },
      withdraw: async () => true,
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

async function exit(world: World, resident: Resident): Promise<void> {
  const controller = new AbortController();
  await resident.run(controller.signal, async () => { controller.abort(); });
  assert.equal(world.running, false);
  assert.equal(world.removed, true);
}

test("a stopping resident withdraws the registration it last made", async () => {
  const world = new World();
  const resident = world.resident();
  await resident.tick();
  world.address = { ...HTTP_ADDRESS, host: "10.0.0.9" };
  await exit(world, resident);
  assert.equal(world.registrations.length, 2);
  assert.deepEqual(world.withdrawals, [2]);
  assert.equal(world.standing, null);
  assert.deepEqual(world.events.slice(-2), ["withdraw", "stop"]);
});

test("a platform that does not answer never holds up the exit", async () => {
  const world = new World();
  world.refuse.withdraw = "platform-unavailable";
  await exit(world, world.resident());
  assert.deepEqual(world.withdrawals, [1, 1]);
  assert.equal(EXIT_WITHDRAW_ATTEMPTS, 2);
  assert.deepEqual(world.reports, ["withdrawal-unanswered:platform-unavailable"]);
});

test("a withdrawal refused for want of a live run is not repeated", async () => {
  const world = new World();
  world.refuse.withdraw = "pairing-not-machine-session";
  await exit(world, world.resident());
  assert.deepEqual(world.withdrawals, [1]);
  assert.deepEqual(world.reports, ["withdrawal-unanswered:pairing-not-machine-session"]);
});

test("a resident that never registered withdraws nothing", async () => {
  const world = new World();
  world.healthy = false;
  await exit(world, world.resident());
  assert.deepEqual(world.withdrawals, []);
});

test("a changed address replaces the registration without withdrawing it", async () => {
  const world = new World();
  const resident = world.resident();
  await resident.tick();
  world.address = { ...HTTP_ADDRESS, host: "10.0.0.9" };
  await resident.tick();
  assert.deepEqual(world.withdrawals, []);
  assert.equal(world.standing?.position, 2);
});

test("an engine that exits is withdrawn before it is started again, and registered anew", async () => {
  const world = new World();
  const resident = world.resident();
  await resident.tick();
  world.events = [];
  world.running = false;
  world.now += T3_RESTART_BACKOFF_MS;
  await resident.tick();
  assert.deepEqual(world.events, ["withdraw", "start", "register"]);
  assert.deepEqual(world.withdrawals, [1]);
  assert.equal(world.standing?.position, 3);
});

test("an engine restarted for new provider settings is withdrawn first", async () => {
  const world = new World();
  const resident = world.resident();
  await resident.tick();
  world.events = [];
  world.facet = JSON.stringify({
    source: "provided-cognition", sourceIdentity: "i", expiresAt: "2026-12-22T01:00:00Z",
    value: JSON.stringify({ provider: "openrouter", access_token: "sk-1", expires_at_unix: world.now / 1000 + 3600 }),
  });
  await resident.tick();
  assert.deepEqual(world.events, ["withdraw", "stop", "start", "register"]);
  assert.equal(world.standing?.position, 3);
});

test("a failed probe of a living engine withdraws nothing", async () => {
  const world = new World();
  const resident = world.resident();
  await resident.tick();
  world.healthy = false;
  await resident.tick();
  assert.deepEqual(world.withdrawals, []);
  assert.equal(world.standing?.position, 1);
});
