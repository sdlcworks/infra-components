import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "bun:test";
import type { E2bPort, E2bSandboxFacts } from "../../task-providers/e2b/client";
import type { E2bConfiguration } from "../../task-providers/e2b/schemas";
import { loadLifecycle, loadProvider } from "./load-e2b";

const { createCancel, createLaunch, createObserve, createPause, createResume, createRetire, RUN_METADATA } = await loadLifecycle();
const { createE2bProvider } = await loadProvider();

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    spawnSync("pkill", ["-f", root]);
    rmSync(root, { recursive: true, force: true });
  }
});

const fakeRunner = (interpreter: string) => `#!${interpreter}
import { createInterface } from "node:readline";
let sequence = 0;
let runId = "";
const emit = (frame) => process.stdout.write(JSON.stringify({ version: 1, run_id: runId, sequence: ++sequence, reported_at: new Date().toISOString(), ...frame }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (sequence === 0) {
    runId = frame.run_id;
    emit({ kind: "delivery-claimed" });
    emit({ kind: "entry-started" });
    emit({ kind: "output-emitted", output_document: { readiness: { session: { standing: "met" }, workspace: { standing: "met" } }, root: frame.content_root } });
    continue;
  }
  emit({ kind: "command-acknowledged", command_sequence: frame.sequence, detail: frame.kind });
  if (frame.kind === "cancel") {
    emit({ kind: "entry-exited", exit_code: 0, output_kind: "absent" });
    process.exit(0);
  }
}
`;

function localSandboxes(scratch: string) {
  const sandboxes = new Map<string, E2bSandboxFacts>();
  const calls: string[] = [];
  let created = 0;
  const port: E2bPort = {
    async template() { return null; },
    async create(demand) {
      calls.push(`create:${demand.idempotencyKey}`);
      const sandboxId = `sbx-${++created}`;
      sandboxes.set(sandboxId, { sandboxId, templateId: demand.template, state: "running", metadata: demand.metadata, startedAt: new Date(0).toISOString(), endAt: new Date(demand.timeoutMs).toISOString(), cpuCount: 2, memoryMB: 8192 });
      return sandboxId;
    },
    async find(metadata) {
      return [...sandboxes.values()].filter((facts) => Object.entries(metadata).every(([key, value]) => facts.metadata[key] === value));
    },
    async info(sandboxId) { return sandboxes.get(sandboxId) ?? null; },
    async setTimeout(sandboxId) { calls.push(`timeout:${sandboxId}`); },
    async pause(sandboxId) { calls.push(`pause:${sandboxId}`); sandboxes.get(sandboxId)!.state = "paused"; },
    async resume(sandboxId) { calls.push(`resume:${sandboxId}`); sandboxes.get(sandboxId)!.state = "running"; },
    async kill(sandboxId) {
      calls.push(`kill:${sandboxId}`);
      spawnSync("pkill", ["-f", join(scratch, "sdlc")]);
      return sandboxes.delete(sandboxId);
    },
    async write(_sandboxId, files) {
      for (const { path, data } of files) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, data);
      }
    },
    async read(_sandboxId, path) { return existsSync(path) ? new Uint8Array(readFileSync(path)) : null; },
    async exec(_sandboxId, command) {
      const result = spawnSync("/bin/bash", ["-c", command], { encoding: "utf8" });
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
  };
  return { port, sandboxes, calls };
}

function world() {
  const scratch = mkdtempSync(join(tmpdir(), "e2b-realization-"));
  roots.push(scratch);
  const runnerPath = join(scratch, "runner");
  writeFileSync(runnerPath, fakeRunner(process.execPath));
  chmodSync(runnerPath, 0o755);
  const runner = readFileSync(runnerPath);
  const configuration: E2bConfiguration = {
    api: { domain: "e2b.test.invalid", requestTimeoutMilliseconds: 10_000 },
    template: { name: "sdlc-dev-machine-test" },
    sandbox: { liveTimeoutSeconds: 3600, onTimeout: "pause", allowInternetAccess: true },
    lifecycle: { pausedRetentionSeconds: 86_400, cancelGraceMilliseconds: 5_000, providerPollMilliseconds: 50, commandPollMilliseconds: 50 },
    carriage: { root: join(scratch, "sdlc"), workingMaterialsRoot: join(scratch, "run", "sdlc-task"), maximumDeliveryBytes: 100_000_000 },
    guest: { nodePath: process.execPath, tarPath: "/usr/bin/tar", shellPath: "/bin/bash", pathDirectories: ["/usr/bin", "/bin"] },
  };
  const sandboxes = localSandboxes(scratch);
  let clock = Date.parse("2026-12-20T00:00:00Z");
  const dependencies = {
    port: sandboxes.port,
    now: () => new Date(clock),
    sleep: async (milliseconds: number) => { clock += milliseconds; await Bun.sleep(milliseconds); },
    fetchContent: async (path: string) => new Uint8Array(readFileSync(path)),
  };
  const allocationState = {
    version: 1 as const,
    configurationDigest: "c".repeat(64),
    template: { templateId: "tpl-test", name: "sdlc-dev-machine-test", buildId: "build-test", envdVersion: "0.5.0" },
    qualifiedConstraints: { os: "linux" as const, architecture: "x86_64" as const, vcpus: 2, memoryMiB: 8192, workspaceGiB: 48, gpu: false as const },
  };
  const context = (actIdentity: string, runState: any = null, environmentStatus: any = { deliveryClaimed: null, entryStarted: null, entryExited: null, commandAcknowledgements: [] }) => ({
    actIdentity,
    runId: "run-1",
    definition: {
      name: "dev-machine",
      entry: { flakeSelector: "dev-machine" },
      schemas: { input: { type: "object" }, output: { type: "object" } },
      meta: { timeout: { mode: "absent" as const }, computeConstraints: {}, confidentialInputPaths: [], cognition: null },
      program: { flakeNix: "{ outputs = _: { }; }\n", flakeLock: "{}\n", entryFiles: [{ path: "bootstrap.sh", content: "echo ready\n" }] },
    },
    inputDocument: { seed: "brief" },
    configuration,
    credentials: { api_key: "e2b-test-invalid" },
    cognitionFacet: null,
    machineSession: { clientId: `machine-run:${actIdentity}`, refreshHandle: `handle-${actIdentity}`, platformUrl: "https://platform.test.invalid", projectName: "recipes", branchName: "dev-1" },
    allocationState,
    runState,
    environmentStatus,
    runners: { linuxAmd64: { path: runnerPath, sha256: sha256(runner) }, linuxArm64: { path: runnerPath, sha256: sha256(runner) }, maximumOutputBytes: 65_536 },
  });
  return { scratch, configuration, dependencies, sandboxes, context };
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = await read();
    if (done(value)) return value;
    await Bun.sleep(50);
  }
  throw new Error("condition-unmet");
}

const materials = (configuration: E2bConfiguration) => JSON.parse(readFileSync(join(configuration.carriage.workingMaterialsRoot, "working-materials.json"), "utf8"));

test("launch delivers the program, runner and the act's machine session in the creating act, and the carriage relays runner testimony", async () => {
  const { configuration, dependencies, sandboxes, context } = world();
  const launched = await createLaunch(dependencies)(context("act-launch"));
  assert.deepEqual(launched.outcome, { kind: "witnessed" });
  assert.equal(launched.providerTestimony.kind === "witnessed" && launched.providerTestimony.standing, "live");
  assert.equal(sandboxes.calls.filter((call) => call.startsWith("create:")).length, 1);
  const runState = launched.runState!;
  assert.equal(sandboxes.sandboxes.get(runState.sandboxId)!.metadata[RUN_METADATA], runState.runDigest);
  assert.equal(materials(configuration).actIdentity, "act-launch");
  assert.equal(materials(configuration).machineSession.refreshHandle, "handle-act-launch");
  const observed = await until(() => createObserve(dependencies)(context("act-observe", runState)), (account) => account.environmentStatus.emittedOutput !== undefined);
  assert.equal(observed.providerTestimony.kind === "witnessed" && observed.providerTestimony.standing, "live");
  assert.ok(observed.environmentStatus.deliveryClaimed && observed.environmentStatus.entryStarted);
  assert.deepEqual((observed.environmentStatus.emittedOutput!.document as any).readiness, { session: { standing: "met" }, workspace: { standing: "met" } });
  assert.equal((observed.environmentStatus.emittedOutput!.document as any).root, join(configuration.carriage.root, "content"));
  assert.ok(existsSync(join(configuration.carriage.root, "content", "bootstrap.sh")));
});

test("a retried launch adopts the run's sandbox, keeps one carriage and replaces working materials with the retry's session", async () => {
  const { configuration, dependencies, sandboxes, context } = world();
  const first = await createLaunch(dependencies)(context("act-first"));
  await until(() => createObserve(dependencies)(context("act-observe", first.runState)), (account) => account.environmentStatus.entryStarted !== null);
  const retried = await createLaunch(dependencies)(context("act-retry"));
  assert.deepEqual(retried.outcome, { kind: "witnessed" });
  assert.equal(retried.runState!.sandboxId, first.runState!.sandboxId);
  assert.equal(sandboxes.calls.filter((call) => call.startsWith("create:")).length, 1);
  assert.equal(materials(configuration).actIdentity, "act-retry");
  assert.equal(materials(configuration).machineSession.refreshHandle, "handle-act-retry");
  assert.deepEqual(readdirSync(configuration.carriage.workingMaterialsRoot), ["working-materials.json"]);
  const carriages = spawnSync("pgrep", ["-f", `^${process.execPath} ${join(configuration.carriage.root, "carriage.mjs")}`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
  assert.equal(carriages.length, 1);
  const status = JSON.parse(readFileSync(join(configuration.carriage.root, "status.json"), "utf8"));
  assert.equal(status.entryStarted.at, (await createObserve(dependencies)(context("act-observe", retried.runState))).environmentStatus.entryStarted!.at);
});

test("pause is witnessed with the configured retention and resume redelivers the resume act's working materials", async () => {
  const { configuration, dependencies, context } = world();
  const launched = await createLaunch(dependencies)(context("act-launch"));
  const paused = await createPause(dependencies)(context("act-pause", launched.runState));
  assert.equal(paused.providerTestimony.kind === "witnessed" && paused.providerTestimony.standing, "paused");
  assert.equal(paused.retention!.expiresAt, new Date(Date.parse(paused.runState!.pauseWitnessedAt!) + 86_400_000).toISOString());
  const observedPaused = await createObserve(dependencies)(context("act-observe", paused.runState));
  assert.equal(observedPaused.providerTestimony.kind === "witnessed" && observedPaused.providerTestimony.standing, "paused");
  const resumed = await createResume(dependencies)(context("act-resume", paused.runState));
  assert.equal(resumed.providerTestimony.kind === "witnessed" && resumed.providerTestimony.standing, "live");
  assert.equal(resumed.runState!.pauseWitnessedAt, null);
  assert.equal(materials(configuration).actIdentity, "act-resume");
});

test("observe restores a sandbox the provider paused on timeout without a platform pause, and reports gone once it is missing", async () => {
  const { dependencies, sandboxes, context } = world();
  const launched = await createLaunch(dependencies)(context("act-launch"));
  sandboxes.sandboxes.get(launched.runState!.sandboxId)!.state = "paused";
  const restored = await createObserve(dependencies)(context("act-observe", launched.runState));
  assert.equal(restored.providerTestimony.kind === "witnessed" && restored.providerTestimony.standing, "live");
  assert.ok(sandboxes.calls.includes(`resume:${launched.runState!.sandboxId}`));
  sandboxes.sandboxes.delete(launched.runState!.sandboxId);
  const gone = await createObserve(dependencies)(context("act-gone", launched.runState));
  assert.equal(gone.providerTestimony.kind === "witnessed" && gone.providerTestimony.standing, "gone");
  assert.equal(gone.environmentStatus.entryExited, null);
});

test("cancel places one protocol command, witnesses the runner's exit within grace, then kills the sandbox", async () => {
  const { dependencies, sandboxes, context } = world();
  const launched = await createLaunch(dependencies)(context("act-launch"));
  const started = await until(() => createObserve(dependencies)(context("act-observe", launched.runState)), (account) => account.environmentStatus.entryStarted !== null);
  const cancelled = await createCancel(dependencies)(context("act-cancel", launched.runState, started.environmentStatus));
  assert.deepEqual(cancelled.outcome, { kind: "witnessed" });
  assert.equal(cancelled.runState!.commandSequence, 1);
  assert.deepEqual(cancelled.environmentStatus.entryExited!.exitEvidence, { kind: "code", code: 0 });
  assert.equal(cancelled.environmentStatus.commandAcknowledgements[0]!.commandId, sha256("cancel\0act-cancel"));
  assert.equal(cancelled.providerTestimony.kind === "witnessed" && cancelled.providerTestimony.standing, "gone");
  assert.equal(sandboxes.sandboxes.size, 0);
  const retired = await createRetire(dependencies)(context("act-retire", cancelled.runState));
  assert.equal(retired.providerTestimony.kind === "witnessed" && retired.providerTestimony.standing, "gone");
});

test("a sandbox carrying another run's identity is a conflict, never adopted", async () => {
  const { dependencies, sandboxes, context } = world();
  const launched = await createLaunch(dependencies)(context("act-launch"));
  sandboxes.sandboxes.get(launched.runState!.sandboxId)!.metadata[RUN_METADATA] = "f".repeat(64);
  const observed = await createObserve(dependencies)(context("act-observe", launched.runState));
  assert.equal(observed.outcome.kind === "refusal" && observed.outcome.name, "e2b-run-scope-conflict");
  assert.equal(observed.providerTestimony.kind === "witnessed" && observed.providerTestimony.standing, "conflict");
});

test("the realization admits the development machine's compute demand only within the qualified template", () => {
  const unused = async () => { throw new Error("unused"); };
  const provider = createE2bProvider({ provisionAllocations: unused, launch: unused, observe: unused, pause: unused, resume: unused, cancel: unused, retire: unused });
  const { configuration, context } = world();
  const allocationState = context("act").allocationState;
  const demand = { os: "linux", arch: "x86-64", cpu_cores: 2, memory_mib: 8192, disk_gib: 40, egress: "open", ingress: "none", confidential_inputs: false, recovery: "resumable", kind: null };
  const admit = (computeDemand: Record<string, any>) => provider.admitTask({ definitionMeta: { timeout: { mode: "absent" } }, computeDemand, relationshipConfig: configuration, allocationState });
  assert.deepEqual(admit(demand), { kind: "admitted", nativeRuntimeCeiling: { mode: "unbounded" } });
  for (const refused of [{ cpu_cores: 4 }, { memory_mib: 16_384 }, { disk_gib: 64 }, { arch: "aarch64" }, { ingress: "public-endpoint" }])
    assert.equal((admit({ ...demand, ...refused }) as any).name, "e2b-compute-demand-not-admitted");
});
