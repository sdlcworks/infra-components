// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { test } from "node:test";
import { IdlenessWindow } from "./activity/idleness.ts";
import type { Signal } from "./protocol.ts";

const signal = (state: Signal["state"]): Signal => ({ state, reason: "fixture", lastActivityAt: null });
const idle = signal("inactive");
const active = signal("active");
const unknown = signal("unknown");

test("continuous whole idleness elects rest at the horizon and retains its first election instant", () => {
  const window = new IdlenessWindow(30, 10);
  window.setReady(true);
  window.observe(0, idle, idle);
  assert.equal(window.election(29_999), null);
  window.observe(30_000, idle, idle);
  const election = window.election(30_000);
  assert.deepEqual(election, {
    electedAt: new Date(30_000).toISOString(), idleSince: new Date(0).toISOString(), horizonSeconds: 30,
  });
  window.observe(40_000, idle, idle);
  assert.deepEqual(window.election(40_000), election);
});

test("busy or unknown observations withdraw and reset the idle interval", () => {
  for (const interrupt of [active, unknown]) {
    const window = new IdlenessWindow(20, 10);
    window.setReady(true);
    window.observe(0, idle, idle);
    window.observe(20_000, idle, idle);
    assert(window.election(20_000));
    assert.equal(window.observe(21_000, interrupt, idle).idleSince, null);
    assert.equal(window.election(21_000), null);
    window.observe(25_000, idle, idle);
    assert.equal(window.election(44_999), null);
    assert(window.election(45_000));
  }
  const window = new IdlenessWindow(20, 10);
  window.setReady(true);
  for (const now of [0, 10_000, 20_000, 30_000]) {
    assert.deepEqual(window.observe(now, unknown, idle), { whole: "unknown", idleSince: null });
    assert.equal(window.election(now), null);
  }
  assert.equal(window.observe(35_000, unknown, active).whole, "busy");
});

test("an active harness signal keeps the machine busy when t3 and terminal are idle", () => {
  const window = new IdlenessWindow(20, 10);
  window.setReady(true);
  window.observe(0, idle, idle, active);
  assert.equal(window.election(20_000), null);
  assert.equal(window.observe(10_000, idle, idle, active).whole, "busy");
  window.observe(20_000, idle, idle, idle);
  assert.equal(window.election(39_999), null);
  window.observe(40_000, idle, idle, idle);
  assert(window.election(40_000));
});

test("a gap larger than three sampling periods restarts the horizon", () => {
  const window = new IdlenessWindow(10, 5);
  window.setReady(true);
  window.observe(0, idle, idle);
  window.observe(15_000, idle, idle);
  assert(window.election(15_000));
  assert.equal(window.observe(30_001, idle, idle).idleSince, new Date(30_001).toISOString());
  assert.equal(window.election(30_001), null);
});

test("readiness and resume reset gate rest elections", () => {
  const window = new IdlenessWindow(10, 5);
  window.observe(0, idle, idle);
  assert.equal(window.election(10_000), null);
  window.setReady(true);
  assert(window.election(10_000));
  window.reset();
  assert.equal(window.election(10_001), null);
  assert.equal(window.observe(10_001, idle, idle).idleSince, new Date(10_001).toISOString());
});
