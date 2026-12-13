// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { observeTerminal } from "./activity/terminal.ts";

test("live terminal input requires the capability gate and the boot-scoped recency survives disconnect", async t => {
  const root = await mkdtemp(join(tmpdir(), "terminal-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const procDir = join(root, "proc");
  const ptsDir = join(root, "pts");
  const validatedFile = join(root, "validated");
  const stateDir = join(root, "state");
  const now = Date.parse("2026-11-30T12:00:00Z");
  await mkdir(join(procDir, "123"), { recursive: true });
  await mkdir(join(procDir, "net"));
  await mkdir(ptsDir);
  await writeFile(join(procDir, "net", "unix"), "header\n");
  await writeFile(join(procDir, "123", "stat"), "123 (a (process)) S 1 2 3 34819 0");
  await writeFile(join(procDir, "123", "cmdline"), "shell\0");
  await writeFile(join(ptsDir, "3"), "");
  await utimes(join(ptsDir, "3"), now / 1000 - 10, now / 1000 - 10);
  const deps = { procDir, ptsDir, stateDir, validatedFile, bootId: "first", listClients: async () => [] };
  assert.equal((await observeTerminal(deps, now)).reason, "terminal-unavailable");
  await writeFile(validatedFile, "");
  assert.equal((await observeTerminal(deps, now)).state, "active");
  await rm(join(procDir, "123"), { recursive: true });
  assert.equal((await observeTerminal(deps, now + 100_000)).state, "active");
  assert.equal((await observeTerminal(deps, now + 111_000)).state, "inactive");
  assert.equal((await observeTerminal({ ...deps, bootId: "second" }, now + 100_000)).lastActivityAt, null);
  assert.equal((await observeTerminal({ ...deps, procDir: join(root, "missing") }, now)).state, "unknown");
});
