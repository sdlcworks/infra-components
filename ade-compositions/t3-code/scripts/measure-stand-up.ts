import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const COMPOSITION = resolve(import.meta.dirname, "..");
const SYSTEM = "x86_64-linux";
const NODE_MAJOR = "22";
const MACHINE_CPUS = "0,1";
const CLIENT_COST_SECONDS = "0.9";
const PORT = 6768;
const WORST_WARM_LIMIT_MS = 7000;
const COLD_TIMEOUT_MS = 20 * 60_000;
const WARM_TIMEOUT_MS = 2 * 60_000;
const PENDING_TIMEOUT_MS = 60_000;
const EXIT_TIMEOUT_MS = 35_000;
const SECOND_SIGNAL_DELAY_MS = 50;
const HEALTH_PROBES = 10;
const POLL_MS = 20;

type Pin = { version: string; assets: Record<string, { name: string; url: string; sha256: string }> };
type Call = { command: string; input: { body?: { position?: number } }; at: number };
type Run = {
  child: ChildProcess;
  spawnedAt: number;
  calls: () => Call[];
  errors: () => string;
  exited: () => boolean;
};
type Measurement = { standUp: number; registerToPending: number; phases: Record<string, number> };

const { values: options } = parseArgs({
  options: { supervisor: { type: "string" }, "warm-runs": { type: "string", default: "5" } },
});
const supervisor = resolve(options.supervisor ?? join(COMPOSITION, "supervisor"));
const warmRuns = Number(options["warm-runs"]);
const failures: string[] = [];

function requireDisposableHost(): void {
  if (process.env.SDLC_DISPOSABLE_HOST !== "1") throw new Error("disposable-host-required");
  if (process.getuid?.() !== 0) throw new Error("root-required");
  if (process.versions.node.split(".")[0] !== NODE_MAJOR) throw new Error("node-22-required");
  if (!Number.isSafeInteger(warmRuns) || warmRuns < 1) throw new Error("warm-runs-invalid");
}

function located(name: string): string {
  return execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
}

function pinned(file: string): Pin {
  return JSON.parse(readFileSync(join(COMPOSITION, file), "utf8")) as Pin;
}

async function download(pin: Pin, directory: string): Promise<string> {
  const asset = pin.assets[SYSTEM]!;
  const target = join(directory, asset.name);
  const response = await fetch(asset.url);
  if (!response.ok || !response.body) throw new Error("asset-unavailable:" + asset.name);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(target));
  const hash = createHash("sha256");
  await pipeline(createReadStream(target), hash);
  if (hash.digest("hex") !== asset.sha256) throw new Error("asset-digest-mismatch:" + asset.name);
  return target;
}

async function compositionEnvironment(directory: string): Promise<Record<string, string>> {
  const [t3, claude, opencode] = [pinned("t3-pin.json"), pinned("claude-pin.json"), pinned("opencode-pin.json")];
  const [t3Archive, claudeBinary, opencodeArchive] = await Promise.all([t3, claude, opencode].map(pin => download(pin, directory)));
  execFileSync("tar", ["-xzf", opencodeArchive!, "-C", directory, "opencode"]);
  await chmod(join(directory, "opencode"), 0o755);
  return {
    SUPERVISOR_BIN_T3_ARCHIVE: t3Archive!,
    SUPERVISOR_BIN_CLAUDE_BINARY: claudeBinary!,
    SUPERVISOR_CLAUDE_VERSION: claude.version,
    SUPERVISOR_BIN_OPENCODE_BINARY: join(directory, "opencode"),
    SUPERVISOR_OPENCODE_VERSION: opencode.version,
    SUPERVISOR_T3_VERSION: t3.version,
    SUPERVISOR_BIN_TAR: located("tar"),
    SUPERVISOR_BIN_SQLITE: located("sqlite3"),
  };
}

function standInClient(log: string, position: string): string {
  return `#!/bin/sh
sleep ${CLIENT_COST_SECONDS}
advance() { next=$(( $(cat '${position}') + 1 )); echo "$next" > '${position}'; }
case "$2" in
  pairing-pending) answer='{"demands":[]}' ;;
  resident-register) advance; answer='{"edge_name":"m","coordinate":"https://m.edge.measure.invalid/","position":'"$next"'}' ;;
  resident-withdraw) advance; answer='{"withdrawn":true,"position":'"$next"'}' ;;
  *) answer='{}' ;;
esac
printf '{"command":"%s","input":%s,"at":%s}\\n' "$2" "$4" "$(date +%s%3N)" >> '${log}'
printf '%s\\n' "$answer"
`;
}

async function until(condition: () => boolean, timeout: number, reason: string): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(reason);
    await delay(POLL_MS);
  }
}

function portOccupied(): Promise<boolean> {
  return new Promise(done => {
    const socket = connect(PORT, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); done(true); });
    socket.once("error", () => done(false));
  });
}

async function portReleased(timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (await portOccupied()) {
    if (Date.now() >= deadline) throw new Error("port-not-released");
    await delay(POLL_MS);
  }
}

async function engineHealthy(): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/.well-known/t3/environment`, { signal: AbortSignal.timeout(2000) });
    return response.ok && (await response.text()).includes('"environmentId"');
  } catch {
    return false;
  }
}

function dropCaches(): boolean {
  try {
    execFileSync("sync");
    writeFileSync("/proc/sys/vm/drop_caches", "3");
    return true;
  } catch {
    return false;
  }
}

function launch(environment: Record<string, string>, log: string): Run {
  writeFileSync(log, "");
  let errors = "";
  let exited = false;
  const spawnedAt = Date.now();
  const child = spawn("taskset", ["-c", MACHINE_CPUS, "node", "--experimental-strip-types", join(supervisor, "main.ts")], {
    env: environment, stdio: ["ignore", "ignore", "pipe"], detached: true,
  });
  child.stderr!.setEncoding("utf8").on("data", (text: string) => { errors += text; process.stderr.write(text); });
  child.once("exit", () => { exited = true; });
  return {
    child, spawnedAt, errors: () => errors, exited: () => exited,
    calls: () => readFileSync(log, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line) as Call),
  };
}

function phasesOf(run: Run): Record<string, number> {
  return Object.fromEntries([...run.errors().matchAll(/timing:(\S+)=(\d+)/g)].map(match => [match[1]!, Number(match[2])]));
}

async function measured(run: Run, timeout: number): Promise<Omit<Measurement, "phases">> {
  const registration = () => run.calls().find(call => call.command === "resident-register");
  await until(() => run.exited() || registration() !== undefined, timeout, "never-registered");
  const registered = registration();
  if (registered === undefined) throw new Error("resident-exited-before-registration");
  const polled = () => {
    const calls = run.calls();
    return calls.slice(calls.findIndex(call => call.command === "resident-register")).find(call => call.command === "pairing-pending");
  };
  await until(() => polled() !== undefined, PENDING_TIMEOUT_MS, "never-polled");
  return { standUp: registered.at - run.spawnedAt, registerToPending: polled()!.at - registered.at };
}

async function aideSettled(run: Run): Promise<void> {
  if (!run.errors().includes("timing:")) return;
  await until(() => run.exited() || run.errors().includes("timing:browser="), COLD_TIMEOUT_MS, "aide-never-settled");
  for (let probe = 0; probe < HEALTH_PROBES; probe += 1) {
    if (!await engineHealthy()) {
      failures.push("aide-disturbs-engine");
      return;
    }
    await delay(1000);
  }
}

function signalGroup(run: Run, signal: NodeJS.Signals): void {
  try {
    process.kill(-run.child.pid!, signal);
  } catch {}
}

async function stop(run: Run, position: string): Promise<void> {
  const lastPosition = Number(readFileSync(position, "utf8"));
  run.child.kill("SIGTERM");
  await delay(SECOND_SIGNAL_DELAY_MS);
  run.child.kill("SIGTERM");
  await until(run.exited, EXIT_TIMEOUT_MS, "resident-never-exited");
  if (options.supervisor !== undefined) signalGroup(run, "SIGTERM");
  await portReleased(EXIT_TIMEOUT_MS);
  if (options.supervisor === undefined &&
      !run.calls().some(call => call.command === "resident-withdraw" && call.input.body?.position === lastPosition)) {
    failures.push("exit-did-not-withdraw");
  }
}

async function measure(environment: Record<string, string>, log: string, position: string, cold: boolean): Promise<Measurement> {
  const run = launch(environment, log);
  try {
    const times = await measured(run, cold ? COLD_TIMEOUT_MS : WARM_TIMEOUT_MS);
    if (cold) await aideSettled(run);
    await stop(run, position);
    return { ...times, phases: phasesOf(run) };
  } finally {
    signalGroup(run, "SIGKILL");
  }
}

async function main(): Promise<void> {
  requireDisposableHost();
  const root = await mkdtemp(join(tmpdir(), "stand-up-"));
  const [assets, home, workspace] = ["assets", "home", "workspace"].map(name => join(root, name)) as [string, string, string];
  for (const directory of [assets, home, workspace]) await mkdir(directory);
  for (const name of ["first", "second"]) execFileSync("git", ["init", "--quiet", join(workspace, name)]);
  const [log, position, client] = [join(root, "calls.jsonl"), join(root, "position"), join(root, "sdlc")];
  await writeFile(position, "0\n");
  await writeFile(client, standInClient(log, position), { mode: 0o755 });
  const environment = {
    PATH: process.env.PATH ?? "", HOME: home,
    ...await compositionEnvironment(assets),
    SDLC_TASK_RUN_ID: "00000000-0000-4000-8000-000000000001",
    ADE_EDGE_ORIGIN: "https://edge.measure.invalid",
    ADE_CLI_PATH: client, ADE_CLI_HOME: home, ADE_CLI_LOCK: join(root, "cli.lock"),
    ADE_TESTIMONY_FILE: join(root, "testimony.json"), ADE_FACET_FILE: join(root, "facet.json"),
    ADE_WORKSPACE_ROOT: workspace,
    SDLC_MACHINE_SERVING_SCHEME: "http", SDLC_MACHINE_SERVING_HOST: "127.0.0.1", SDLC_MACHINE_SERVING_PORT: String(PORT),
  };
  const cold = await measure(environment, log, position, true);
  const warm: Measurement[] = [];
  let coldCache = true;
  for (let index = 0; index < warmRuns; index += 1) {
    coldCache = dropCaches() && coldCache;
    warm.push(await measure(environment, log, position, false));
  }
  const worst = Math.max(...warm.map(run => run.standUp));
  if (worst > WORST_WARM_LIMIT_MS) failures.push("warm-stand-up-over-limit");
  process.stdout.write(JSON.stringify({
    cold_ms: cold.standUp, warm_ms: warm.map(run => run.standUp), worst_warm_ms: worst,
    register_to_pending_ms: [cold, ...warm].map(run => run.registerToPending),
    phases: [cold, ...warm].map(run => run.phases), cold_cache: coldCache,
  }) + "\n");
}

try {
  await main();
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
}
for (const failure of new Set(failures)) process.stderr.write("measure-stand-up " + failure + "\n");
process.exit(failures.length === 0 ? 0 : 1);
