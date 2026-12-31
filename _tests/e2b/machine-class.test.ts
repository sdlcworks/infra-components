import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "bun:test";
import type { E2bPort } from "../../task-providers/e2b/client";
import type { E2bConfiguration } from "../../task-providers/e2b/schemas";
import { loadClient, loadLifecycle, loadSchemas } from "./load-e2b";

const { createLaunch } = await loadLifecycle();
const { createE2bPort } = await loadClient();
const { E2bConfigurationSchema } = await loadSchemas();

const SANDBOX_ROUTE = "POST /v2/sandboxes";
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const roots: string[] = [];
const servers: Array<{ stop(force?: boolean): unknown }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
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

function world() {
  const scratch = mkdtempSync(join(tmpdir(), "e2b-machine-class-"));
  roots.push(scratch);
  const runnerPath = join(scratch, "runner");
  writeFileSync(runnerPath, "#!/bin/sh\n");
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
  const unused = async (): Promise<never> => { throw new Error("unused"); };
  const local: E2bPort = {
    template: unused, create: unused, find: async () => [], info: unused, setTimeout: unused, pause: unused, resume: unused,
    kill: unused, write: unused, read: unused, host: unused,
    async exec(_sandboxId, command) {
      const result = spawnSync("/bin/bash", ["-c", command], { encoding: "utf8" });
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
  };
  const dependencies = {
    port: local,
    now: () => new Date(Date.parse("2026-12-20T00:00:00Z")),
    sleep: async () => {},
    fetchContent: async (path: string) => new Uint8Array(readFileSync(path)),
  };
  const context = (actIdentity: string, kind: string | null) => ({
    actIdentity,
    runId: "run-1",
    definition: {
      name: "dev-machine",
      entry: { flakeSelector: "dev-machine" },
      schemas: { input: { type: "object" }, output: { type: "object" } },
      meta: { timeout: { mode: "absent" as const }, computeConstraints: { kind }, confidentialInputPaths: [], cognition: null },
      program: { flakeNix: "{ outputs = _: { }; }\n", flakeLock: "{}\n", entryFiles: [{ path: "bootstrap.sh", content: "echo ready\n" }] },
    },
    inputDocument: {},
    configuration,
    credentials: { api_key: "e2b-test-invalid" },
    cognitionFacet: null,
    machineSession: { clientId: "machine-run", refreshHandle: "handle", platformUrl: "https://platform.test.invalid", projectName: "recipes", branchName: "dev-1" },
    allocationState: {
      version: 1 as const,
      configurationDigest: "c".repeat(64),
      template: { templateId: "tpl-test", name: "sdlc-dev-machine-test", buildId: "build-test", envdVersion: "0.5.0" },
      qualifiedConstraints: { os: "linux" as const, architecture: "x86_64" as const, vcpus: 2, memoryMiB: 8192, workspaceGiB: 48, gpu: false as const },
    },
    runState: null,
    environmentStatus: { deliveryClaimed: null, entryStarted: null, entryExited: null, commandAcknowledgements: [] },
    provisionStanding: null,
    imageDesignation: null,
    runners: { linuxAmd64: { path: runnerPath, sha256: sha256(runner) }, linuxArm64: { path: runnerPath, sha256: sha256(runner) }, maximumOutputBytes: 65_536 },
  });
  return { configuration, dependencies, context };
}

test("a named class sizes the sandbox, an unsized default leaves the template's size, and an unknown class is refused before creation", async () => {
  const { configuration, dependencies, context } = world();
  const api = standIn();
  const remote = createE2bPort(configuration, { api_key: "e2b-test-invalid" }, { apiUrl: api.url, retries: 0 });
  const launch = createLaunch({ ...dependencies, port: { ...dependencies.port, create: remote.create } });
  api.answers.set(SANDBOX_ROUTE, { status: 400, body: { code: 400, message: "refused" } });
  const demanded = () => api.requests.filter((request) => request.route === SANDBOX_ROUTE).map((request) => JSON.parse(request.body));

  await launch(context("act-large", "large"));
  const [large] = demanded();
  assert.equal(large.cpuCount, 4);
  assert.equal(large.memoryMB, 16_384);

  await launch(context("act-default", null));
  const unsized = demanded()[1];
  assert.ok(!("cpuCount" in unsized));
  assert.ok(!("memoryMB" in unsized));

  const refused = await launch(context("act-huge", "huge"));
  assert.deepEqual(refused.outcome, { kind: "refusal", name: "e2b-machine-class-unknown", detail: { kind: "huge" } });
  assert.equal(demanded().length, 2);
});

test("the configuration refuses an undeclared default class", () => {
  const { configuration } = world();
  assert.ok(E2bConfigurationSchema.safeParse(configuration).success);
  assert.equal(E2bConfigurationSchema.safeParse({ ...configuration, defaultMachineClass: "absent" }).success, false);
});
