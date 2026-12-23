// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addProject, workspaceCheckouts } from "./projects.ts";

test("the workspace's checkouts are its immediate directories holding a git directory", async t => {
  const root = await mkdtemp(join(tmpdir(), "workspace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "web", ".git"), { recursive: true });
  await mkdir(join(root, "api", ".git"), { recursive: true });
  await mkdir(join(root, "notes"));
  await mkdir(join(root, "linked"));
  await writeFile(join(root, "linked", ".git"), "gitdir: elsewhere\n");
  await writeFile(join(root, "README"), "");
  assert.deepEqual(await workspaceCheckouts(root), [join(root, "api"), join(root, "web")]);
  assert.deepEqual(await workspaceCheckouts(join(root, "absent")), []);
});

test("a checkout is added under its own name, and one already registered counts as added", async t => {
  const root = await mkdtemp(join(tmpdir(), "project-add-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "t3");
  const calls = join(root, "calls");
  await writeFile(executable, `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
case "$OUTCOME" in
  added) exit 0 ;;
  exists) echo "ERROR (#2): ProjectAlreadyExistsError: An active project already exists"; exit 1 ;;
  *) echo "ERROR (#2): ServerAlreadyRunningError"; exit 78 ;;
esac
`, { mode: 0o755 });
  const add = (outcome: string) => addProject(executable, "/holder", "/workspace/web", { PATH: "/usr/bin:/bin", CALLS: calls, OUTCOME: outcome });
  await add("added");
  await add("exists");
  await assert.rejects(add("refused"), /project-add-failed/);
  const call = "project add /workspace/web --base-dir /holder/.t3 --title web\n";
  assert.equal(await readFile(calls, "utf8"), call.repeat(3));
});
