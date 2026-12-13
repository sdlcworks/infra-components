// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HarnessObserver } from "./harness.ts";

const UID = process.getuid?.() ?? 0;

type Row = { pid: number; parent: number; command: string; jiffies: number; start?: number };

function proc(rows: Row[]): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-proc-"));
  for (const row of rows) {
    const pidDir = join(dir, String(row.pid));
    mkdirSync(pidDir);
    writeFileSync(join(pidDir, "stat"),
      `${row.pid} (${row.command.split("\0")[0]!.slice(-15)}) S ${row.parent} 1 1 0 -1 0 0 0 0 0 ` +
      `${row.jiffies} 0 0 0 20 0 1 0 ${row.start ?? 50} 0 0`);
    writeFileSync(join(pidDir, "cmdline"), row.command + "\0");
  }
  return dir;
}

function observer(procDir: string): HarnessObserver {
  return new HarnessObserver({ uid: UID, procDir, activityPollSeconds: 10, clockTicksPerSecond: 100 });
}

test("no agent processes reads inactive", async () => {
  const dir = proc([{ pid: 10, parent: 1, command: "/usr/bin/bash", jiffies: 500 }]);
  const watch = observer(dir);
  assert.equal((await watch.observe(0)).state, "inactive");
  assert.equal((await watch.observe(10_000)).reason, "agents-absent");
});

test("an unchanged agent tree settles from unsampled to quiescent", async () => {
  const dir = proc([
    { pid: 10, parent: 1, command: "/usr/bin/bash", jiffies: 9999 },
    { pid: 20, parent: 10, command: "/home/devbox/.local/bin/claude", jiffies: 100 },
  ]);
  const watch = observer(dir);
  assert.equal((await watch.observe(0)).reason, "agents-unsampled");
  const quiescent = await watch.observe(10_000);
  assert.deepEqual([quiescent.state, quiescent.reason], ["inactive", "agents-quiescent"]);
  assert.equal(quiescent.lastActivityAt, null);
});

test("descendant cpu counts toward the agent tree and marks activity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-step-"));
  const write = (jiffies: number, childJiffies: number) => {
    for (const row of [
      { pid: 20, parent: 1, command: "/home/devbox/.local/bin/claude", jiffies },
      { pid: 30, parent: 20, command: "/usr/bin/git\0status", jiffies: childJiffies },
    ]) {
      mkdirSync(join(dir, String(row.pid)), { recursive: true });
      writeFileSync(join(dir, String(row.pid), "stat"),
        `${row.pid} (x) S ${row.parent} 1 1 0 -1 0 0 0 0 0 ${row.jiffies} 0 0 0 20 0 1 0 50 0 0`);
      writeFileSync(join(dir, String(row.pid), "cmdline"), row.command + "\0");
    }
  };
  write(100, 0);
  const watch = observer(dir);
  assert.equal((await watch.observe(0)).reason, "agents-unsampled");
  write(100, 80);
  const active = await watch.observe(10_000);
  assert.deepEqual([active.state, active.reason], ["active", "agent-cpu"]);
  assert.equal(active.lastActivityAt, new Date(10_000).toISOString());
  write(100, 81);
  const settled = await watch.observe(20_000);
  assert.deepEqual([settled.state, settled.reason], ["inactive", "agents-quiescent"]);
  assert.equal(settled.lastActivityAt, new Date(10_000).toISOString());
});

test("a new agent process after a settled baseline is activity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-new-"));
  const add = (pid: number, command: string) => {
    mkdirSync(join(dir, String(pid)), { recursive: true });
    writeFileSync(join(dir, String(pid), "stat"), `${pid} (x) S 1 1 1 0 -1 0 0 0 0 0 10 0 0 0 20 0 1 0 50 0 0`);
    writeFileSync(join(dir, String(pid), "cmdline"), command + "\0");
  };
  add(10, "/usr/bin/bash");
  const watch = observer(dir);
  await watch.observe(0);
  await watch.observe(10_000);
  add(20, "codex");
  const started = await watch.observe(20_000);
  assert.deepEqual([started.state, started.reason], ["active", "agent-started"]);
});

test("a sampling gap larger than three polls withholds judgment", async () => {
  const dir = proc([{ pid: 20, parent: 1, command: "opencode", jiffies: 10 }]);
  const watch = observer(dir);
  await watch.observe(0);
  assert.equal((await watch.observe(40_000)).reason, "agents-unsampled");
});

test("an unreadable proc tree reads unknown", async () => {
  const watch = observer("/nonexistent-proc-dir");
  const result = await watch.observe(0);
  assert.deepEqual([result.state, result.reason], ["unknown", "harness-unavailable"]);
});
