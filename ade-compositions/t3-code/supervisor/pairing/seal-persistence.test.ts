import { strict as assert } from "node:assert";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { obtainEnvironmentKey, bindEnvironmentKey } from "./seal.ts";

test("a restarted supervisor resumes its persisted environment key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seal-"));
  try {
    const first = await obtainEnvironmentKey(dir, "run-1");
    await bindEnvironmentKey(dir, "run-1", first.publicKey);
    const second = await obtainEnvironmentKey(dir, "run-1");
    assert.equal(second.publicKey, first.publicKey);
    await bindEnvironmentKey(dir, "run-1", second.publicKey);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("distinct runs obtain distinct keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seal-"));
  try {
    const a = await obtainEnvironmentKey(dir, "run-a");
    const b = await obtainEnvironmentKey(dir, "run-b");
    assert.notEqual(a.publicKey, b.publicKey);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a tampered private key refuses instead of masquerading", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seal-"));
  try {
    const first = await obtainEnvironmentKey(dir, "run-x");
    const other = await obtainEnvironmentKey(dir, "run-y");
    const name = createHash("sha256").update("run-x").digest("hex");
    const { copyFile } = await import("node:fs/promises");
    await copyFile(join(dir, "span-keys", createHash("sha256").update("run-y").digest("hex") + ".key"), join(dir, "span-keys", name + ".key"));
    await assert.rejects(() => obtainEnvironmentKey(dir, "run-x"), /environment-key-conflict/);
    void first; void other;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
