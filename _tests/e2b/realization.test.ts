import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "bun:test";
import type { E2bPort, E2bSandboxFacts } from "../../task-providers/e2b/client";
import type { E2bConfiguration } from "../../task-providers/e2b/schemas";
import * as sdk from "e2b";
import { loadClient, loadLifecycle, loadProvider, loadSchemas } from "./load-e2b";

const { createCancel, createLaunch, createObserve, createPause, createProvisionAllocations, createResume, createRetire, retireAllocations, RUN_METADATA } = await loadLifecycle();
const { createE2bProvider, e2bHandlers } = await loadProvider();
const { classifyE2bFailure, createE2bPort } = await loadClient();
const { E2bConfigurationSchema } = await loadSchemas();

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const roots: string[] = [];
const servers: Array<{ stop(force?: boolean): unknown }> = [];
const stragglers: number[] = [];
afterEach(() => {
  for (const pid of stragglers.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
  for (const server of servers.splice(0)) server.stop(true);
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
        calls.push(`write:${path}:${existsSync(dirname(path)) ? (statSync(dirname(path)).mode & 0o777).toString(8) : "absent"}`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, data);
      }
    },
    async read(_sandboxId, path) { return existsSync(path) ? new Uint8Array(readFileSync(path)) : null; },
    async exec(_sandboxId, command) {
      const result = spawnSync("/bin/bash", ["-c", command], { encoding: "utf8" });
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
    async host(sandboxId, port) { calls.push(`host:${sandboxId}:${port}`); return `${port}-${sandboxId}.e2b.test.invalid`; },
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
    machineClasses: { standard: { cpuCount: null, memoryMB: null }, large: { cpuCount: 4, memoryMB: 16_384 } },
    defaultMachineClass: "standard",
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
    provisionStanding: null,
    imageDesignation: null,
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
  assert.deepEqual(materials(configuration).servingCoordinate, { scheme: "https", host: `6768-${runState.sandboxId}.e2b.test.invalid`, port: 443 });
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
  assert.equal(retried.runState!.deliveryDigest, first.runState!.deliveryDigest);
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
  assert.deepEqual(materials(configuration).servingCoordinate, { scheme: "https", host: `6768-${resumed.runState!.sandboxId}.e2b.test.invalid`, port: 443 });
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
  const provider = createE2bProvider({ provisionAllocations: unused, launch: unused, observe: unused, pause: unused, resume: unused, cancel: unused, retire: unused, retireAllocations });
  const { configuration, context } = world();
  const allocationState = context("act").allocationState;
  const demand = { os: "linux", arch: "x86-64", cpu_cores: 2, memory_mib: 8192, disk_gib: 40, egress: "open", ingress: "none", confidential_inputs: false, recovery: "resumable", kind: null };
  const admit = (computeDemand: Record<string, any>) => provider.admitTask({ definitionMeta: { timeout: { mode: "absent" } }, computeDemand, relationshipConfig: configuration, allocationState });
  assert.deepEqual(admit(demand), { kind: "admitted", nativeRuntimeCeiling: { mode: "unbounded" } });
  assert.deepEqual(admit({ ...demand, kind: "large" }), { kind: "admitted", nativeRuntimeCeiling: { mode: "unbounded" } });
  for (const refused of [{ cpu_cores: 4 }, { memory_mib: 16_384 }, { disk_gib: 64 }, { arch: "aarch64" }, { ingress: "public-endpoint" }])
    assert.equal((admit({ ...demand, ...refused }) as any).name, "e2b-compute-demand-not-admitted");
});

test("allocation retirement has nothing to retire", async () => {
  const provider = createE2bProvider({ ...e2bHandlers(() => { throw new Error("connected"); }), retireAllocations });
  const { configuration, context } = world();
  for (const allocationState of [context("act").allocationState, null])
    assert.deepEqual(await provider.retireAllocations({ actIdentity: "act-retire", configuration, credentials: null, allocationState }), {
      version: 1, actIdentity: "act-retire", allocationState, retired: [], remaining: [], outcome: { kind: "witnessed" },
    });
});

function standIn() {
  const answers = new Map<string, { status: number; body: unknown }>();
  const requests: Array<{ route: string; body: string }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const route = `${request.method} ${new URL(request.url).pathname}`;
      requests.push({ route, body: await request.text() });
      const answer = answers.get(route) ?? { status: 599, body: { code: 599, message: "unanswered" } };
      return Response.json(answer.body, { status: answer.status });
    },
  });
  servers.push(server);
  return { answers, requests, url: `http://127.0.0.1:${server.port}` };
}

test("provisioning refuses a missing or rejected template by name and leaves only provider faults unanswered", async () => {
  const { configuration, dependencies, context } = world();
  const api = standIn();
  const route = `GET /v2/templates/${configuration.template.name}`;
  const provision = createProvisionAllocations({ ...dependencies, port: createE2bPort(configuration, { api_key: "e2b-test-invalid" }, { apiUrl: api.url, retries: 0 }) });
  const answered = async (status: number, message: string) => {
    api.answers.set(route, { status, body: { code: status, message } });
    return (await provision(context("act-provision"))).outcome as any;
  };
  const missing = await answered(404, "template not found");
  assert.equal(missing.kind, "refusal");
  assert.equal(missing.name, "e2b-template-not-found");
  for (const status of [400, 403, 422]) {
    const rejected = await answered(status, "template read rejected");
    assert.equal(rejected.kind, "refusal");
    assert.equal(rejected.name, "e2b-request-refused");
    assert.equal(rejected.detail.status, status);
    assert.equal(rejected.detail.operation, "ReadTemplate");
  }
  assert.equal((await answered(401, "invalid key")).name, "e2b-credential-refused");
  for (const status of [429, 500, 502, 503]) {
    const unanswered = await answered(status, "transient");
    assert.equal(unanswered.kind, "lost-answer");
    assert.equal(unanswered.operation, "ReadTemplate");
  }
  const unreachable = createProvisionAllocations({ ...dependencies, port: createE2bPort(configuration, { api_key: "e2b-test-invalid" }, { apiUrl: "http://127.0.0.1:1", retries: 0 }) });
  assert.equal((await unreachable(context("act-provision"))).outcome.kind, "lost-answer");
});

test("a sandbox creation the provider rejects is a named final refusal, an unavailable provider is a lost answer, and creation demands pause with retention", async () => {
  const { dependencies, sandboxes, context, configuration } = world();
  const api = standIn();
  const remote = createE2bPort(configuration, { api_key: "e2b-test-invalid" }, { apiUrl: api.url, retries: 0 });
  const launch = createLaunch({ ...dependencies, port: { ...sandboxes.port, create: remote.create } });
  api.answers.set("POST /v2/sandboxes", { status: 400, body: { code: 400, message: "Timeout cannot be greater than 1 hours" } });
  const refused = (await launch(context("act-launch"))).outcome as any;
  assert.equal(refused.kind, "refusal");
  assert.equal(refused.name, "e2b-request-refused");
  assert.equal(refused.detail.status, 400);
  assert.equal(refused.detail.operation, "Launch");
  const demand = JSON.parse(api.requests.find((request) => request.route === "POST /v2/sandboxes")!.body);
  assert.equal(demand.autoPause, true);
  assert.equal(demand.pausedRetentionSeconds, 86_400);
  assert.equal(demand.timeout, 3600);
  api.answers.set("POST /v2/sandboxes", { status: 503, body: { code: 503, message: "no capacity" } });
  assert.equal((await launch(context("act-launch"))).outcome.kind, "lost-answer");
  assert.equal(sandboxes.sandboxes.size, 0);
});

test("failures the SDK raises without a provider answer are classified by kind", () => {
  assert.equal(JSON.parse(readFileSync(join(dirname(Bun.resolveSync("e2b", import.meta.dir)), "..", "package.json"), "utf8")).version, JSON.parse(readFileSync(join(import.meta.dir, "..", "..", ".js", "package.json"), "utf8")).dependencies.e2b);
  assert.equal((classifyE2bFailure(new sdk.InvalidArgumentError("bad")) as any).reason, "e2b-invalid-argument");
  assert.equal((classifyE2bFailure(new sdk.TemplateError("You need to update the template to use the new SDK.")) as any).reason, "e2b-template-incompatible");
  assert.equal((classifyE2bFailure(new sdk.NotEnoughSpaceError("full")) as any).reason, "e2b-not-enough-space");
  for (const error of [new sdk.SandboxNotFoundError("gone"), new sdk.TimeoutError("slow"), new sdk.SandboxUnreachableError("unreachable"), new sdk.SandboxError("13: internal"), new TypeError("fetch failed")])
    assert.equal(classifyE2bFailure(error).kind, "unanswered");
});

test("launch renews the sandbox before placing working materials last, into a private directory, and an unreadable status keeps the launch", async () => {
  const { configuration, dependencies, sandboxes, context } = world();
  const read = sandboxes.port.read;
  const port = { ...sandboxes.port, read: async (sandboxId: string, path: string) => path.endsWith("/status.json") ? Promise.reject(new Error("socket hang up")) : read(sandboxId, path) };
  const launched = await createLaunch({ ...dependencies, port })(context("act-launch"));
  assert.deepEqual(launched.outcome, { kind: "witnessed" });
  assert.equal(launched.runState!.materialsActDigest, sha256("act-launch"));
  assert.equal(launched.providerTestimony.kind === "witnessed" && launched.providerTestimony.standing, "live");
  const staged = sandboxes.calls.findIndex((call) => call.startsWith(`write:${join(configuration.carriage.workingMaterialsRoot, ".working-materials.")}`));
  assert.ok(staged > sandboxes.calls.findIndex((call) => call.startsWith("timeout:")));
  assert.ok(sandboxes.calls[staged]!.endsWith(":700"));
});

test("the configuration admits only a provider pause at a keep-alive within the provider's maximum", () => {
  const { configuration } = world();
  assert.ok(E2bConfigurationSchema.safeParse(configuration).success);
  assert.ok(E2bConfigurationSchema.safeParse({ ...configuration, sandbox: { ...configuration.sandbox, liveTimeoutSeconds: 86_400 } }).success);
  assert.ok(!E2bConfigurationSchema.safeParse({ ...configuration, sandbox: { ...configuration.sandbox, liveTimeoutSeconds: 86_401 } }).success);
  assert.ok(!E2bConfigurationSchema.safeParse({ ...configuration, sandbox: { ...configuration.sandbox, onTimeout: "kill" } }).success);
});

const carriageProgram = (configuration: E2bConfiguration) => `^${process.execPath} ${join(configuration.carriage.root, "carriage.mjs")}`;
const carriages = (configuration: E2bConfiguration) =>
  spawnSync("pgrep", ["-f", carriageProgram(configuration)], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
const settled = async (done: () => boolean) => until(async () => done(), Boolean);

async function killCarriage(configuration: E2bConfiguration) {
  spawnSync("pkill", ["-f", carriageProgram(configuration)]);
  await settled(() => carriages(configuration).length === 0);
}

test("observe restarts a carriage that died, reaping its predecessor's session, and keeps one carriage under concurrent observes", async () => {
  const { configuration, dependencies, context } = world();
  const launched = await createLaunch(dependencies)(context("act-launch"));
  await until(() => createObserve(dependencies)(context("act-observe", launched.runState)), (account) => account.environmentStatus.entryStarted !== null);
  const straggler = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  straggler.unref();
  stragglers.push(straggler.pid!);
  await killCarriage(configuration);
  const sessionFile = join(configuration.carriage.root, "carriage.session");
  writeFileSync(sessionFile, String(straggler.pid));
  const observe = createObserve(dependencies);
  await Promise.all([observe(context("act-observe-a", launched.runState)), observe(context("act-observe-b", launched.runState))]);
  await settled(() => carriages(configuration).length === 1);
  await Bun.sleep(200);
  assert.equal(carriages(configuration).length, 1);
  await settled(() => { try { process.kill(straggler.pid!, 0); return false; } catch { return true; } });
  assert.notEqual(readFileSync(sessionFile, "utf8").trim(), String(straggler.pid));
});

test("observe does not restart the carriage once the entry's exit is known", async () => {
  const { configuration, dependencies, context } = world();
  const launched = await createLaunch(dependencies)(context("act-launch"));
  await until(() => createObserve(dependencies)(context("act-observe", launched.runState)), (account) => account.environmentStatus.entryStarted !== null);
  await killCarriage(configuration);
  await createObserve(dependencies)(context("act-observe", launched.runState, {
    deliveryClaimed: { at: "x" }, entryStarted: { at: "x" },
    entryExited: { at: "x", exitEvidence: { kind: "code", code: 0 }, output: { kind: "absent" } }, commandAcknowledgements: [],
  }));
  await Bun.sleep(300);
  assert.equal(carriages(configuration).length, 0);
});
