// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ALLOWED_DRIVERS, deployPolicy, MANAGED_POLICY_PATH, policyDigest, policyServed, recordPolicyServed, renderPolicy, runtimeModeAbove, servedCeiling,
} from "./t3/policy.ts";

const uid = process.getuid!();

test("the policy serves full access as the locked default and names only entitled drivers", () => {
  const policy = JSON.parse(renderPolicy());
  assert.equal(MANAGED_POLICY_PATH, "/etc/t3code/policy.json");
  assert.deepEqual(policy, {
    schemaVersion: 1,
    organization: "SDLC Works",
    settings: { defaultRuntimeMode: { value: "full-access", locked: true } },
    limits: { maxRuntimeMode: "full-access", connect: false, providers: { allowedDrivers: ["claudeAgent", "codex", "opencode"] }, updates: { mode: "off" } },
  });
  assert.deepEqual([...ALLOWED_DRIVERS], ["claudeAgent", "codex", "opencode"]);
  assert(!Object.hasOwn(policy.limits, "clients"));
  assert(!Object.hasOwn(policy.limits.providers, "instances"));
  assert.equal(renderPolicy(), renderPolicy());
});

test("a served ceiling counts only when it is a declared mode within the composition's own cap", () => {
  assert.equal(servedCeiling({ managedPolicy: { limits: { maxRuntimeMode: "full-access" } } }), "full-access");
  assert.equal(servedCeiling({ managedPolicy: { limits: { maxRuntimeMode: "auto" } } }), "auto");
  assert.equal(servedCeiling({ managedPolicy: { limits: { maxRuntimeMode: "approval-required" } } }), "approval-required");
  assert.equal(servedCeiling({ managedPolicy: { limits: { maxRuntimeMode: "unbounded" } } }), null);
  assert.equal(servedCeiling({ managedPolicy: { limits: {} } }), null);
  assert.equal(servedCeiling({ settings: { defaultRuntimeMode: "auto" } }), null);
  assert.equal(servedCeiling(null), null);
  assert(runtimeModeAbove("full-access", "auto"));
  assert(!runtimeModeAbove("auto", "auto"));
  assert(!runtimeModeAbove("full-access", "full-access"));
  assert(!runtimeModeAbove("auto-accept-edits", "auto"));
});

test("deployment checks the staged policy before placing it, and leaves an unchanged policy alone", async t => {
  const root = await mkdtemp(join(tmpdir(), "policy-deploy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "etc", "t3code", "policy.json");
  const checked: string[] = [];
  const digest = await deployPolicy({
    path, ownerUid: uid,
    async check(staged) {
      checked.push(await readFile(staged, "utf8"));
      assert.equal((await stat(staged)).mode & 0o777, 0o644);
      await assert.rejects(stat(path), { code: "ENOENT" });
    },
  });
  assert.deepEqual(checked, [renderPolicy()]);
  assert.equal(digest, policyDigest(renderPolicy()));
  assert.equal(await readFile(path, "utf8"), renderPolicy());
  assert.equal((await stat(path)).mode & 0o777, 0o644);
  assert.equal((await stat(join(root, "etc", "t3code"))).mode & 0o777, 0o755);
  assert.deepEqual(await readdir(join(root, "etc", "t3code")), ["policy.json"]);
  assert.equal(await deployPolicy({ path, ownerUid: uid, check: async () => assert.fail("unchanged policy rechecked") }), digest);
});

test("a policy the pinned editor refuses is never placed, so the editor keeps starting", async t => {
  const root = await mkdtemp(join(tmpdir(), "policy-refused-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "t3code", "policy.json");
  await assert.rejects(deployPolicy({ path, ownerUid: uid, check: async () => { throw new Error("t3 policy check refused"); } }), /refused/);
  assert.deepEqual(await readdir(join(root, "t3code")), []);
});

test("a policy directory owned by anyone but the administrator is refused", async t => {
  const root = await mkdtemp(join(tmpdir(), "policy-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "t3code"));
  await assert.rejects(
    deployPolicy({ path: join(root, "t3code", "policy.json"), ownerUid: uid + 1, check: async () => assert.fail("checked") }),
    /t3-policy-directory-unsafe/,
  );
  assert.deepEqual(await readdir(join(root, "t3code")), []);
});

test("the served marker names the policy the editor was last restarted under", async t => {
  const state = await mkdtemp(join(tmpdir(), "policy-served-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const digest = policyDigest(renderPolicy());
  assert.equal(await policyServed(state, digest), false);
  await recordPolicyServed(state, digest);
  assert.equal(await policyServed(state, digest), true);
  assert.equal(await policyServed(state, policyDigest("other")), false);
  assert.deepEqual(await readdir(state), ["t3-policy-served"]);
});
