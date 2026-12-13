import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { hasErrno } from "../channel/lane.ts";
import type { SupervisorConfig } from "../config.ts";
import { isRecord } from "../protocol.ts";

export const IMDS_ORIGIN = "http://169.254.169.254";
export const READINESS_TIMEOUT_SECONDS = 120;
const HOST_PATH = "/usr/local/bin:/usr/bin:/bin";
const exec = promisify(execFile);

export type Runner<Output = string> = (file: string, args: string[], timeout?: number, input?: string) => Promise<Output>;
export type DevboxUser = { name: string; home: string; uid: number };
type ServiceDependencies = { run: Runner; fetch: typeof fetch };

export const runExecutableBytes: Runner<Buffer> = async (file, args, timeout = 8000, input) => {
  try {
    const execution = exec(file, args, { env: { PATH: HOST_PATH }, encoding: "buffer", timeout, maxBuffer: 65536 });
    const stdin = execution.child.stdin;
    if (input !== undefined && stdin) {
      stdin.on("error", () => {});
      stdin.end(input);
    }
    const { stdout, stderr } = await execution;
    stderr.fill(0);
    return stdout;
  } catch (error) {
    if (isRecord(error)) {
      if (Buffer.isBuffer(error.stdout)) error.stdout.fill(0);
      if (Buffer.isBuffer(error.stderr)) error.stderr.fill(0);
    }
    throw new Error("supervisor-executable-failed");
  }
};

export const runExecutable: Runner = async (file, args, timeout, input) => {
  const stdout = await runExecutableBytes(file, args, timeout, input);
  try {
    return stdout.toString("utf8");
  } finally {
    stdout.fill(0);
  }
};

export function findUser(identity: string | number): DevboxUser {
  for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
    const [name, , uid, , , home] = line.split(":");
    if ((typeof identity === "string" ? name === identity : uid === String(identity)) &&
        home && isAbsolute(home) && /^\d+$/.test(uid)) {
      return { name, home, uid: Number(uid) };
    }
  }
  throw new Error("supervisor-user-unavailable");
}

export function runAsUser<Output>(
  config: Pick<SupervisorConfig, "binRunuser">,
  user: DevboxUser,
  run: Runner<Output>,
  file: string,
  args: string[],
  timeout?: number,
  input?: string,
): Promise<Output> {
  const runtime = "/run/user/" + user.uid;
  return run(config.binRunuser, [
    "-u", user.name, "--", "/usr/bin/env", "-i", "HOME=" + user.home, "USER=" + user.name,
    "LOGNAME=" + user.name, "XDG_RUNTIME_DIR=" + runtime, "PATH=" + join(user.home, ".local/bin") + ":" + HOST_PATH,
    file, ...args,
  ], timeout, input);
}

function versionsDir(user: DevboxUser): string {
  return join(user.home, ".local/share/sdlc/t3/versions");
}

export function runT3<Output>(config: SupervisorConfig, user: DevboxUser, run: Runner<Output>, args: string[], timeout?: number, input?: string): Promise<Output> {
  return runAsUser(config, user, run, join(versionsDir(user), config.t3Version, "t3"), args, timeout, input);
}

export function runUserScript(config: SupervisorConfig, user: DevboxUser, run: Runner, script: string, args: string[], timeout?: number): Promise<string> {
  return runAsUser(config, user, run, process.execPath, ["--input-type=commonjs", "-e", script, "--", ...args], timeout);
}

const INSTALL = `
const fs = require("node:fs");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const [versions, version, binDir, tar, archive] = process.argv.slice(1);
const target = join(versions, version);
const executable = join(target, "t3");
if (!fs.existsSync(target)) {
  fs.mkdirSync(versions, { recursive: true });
  const staging = fs.mkdtempSync(join(versions, ".installation-"));
  try {
    execFileSync(tar, ["-xzf", archive, "-C", staging, "--strip-components=1"], { stdio: "ignore", timeout: 100000 });
    fs.accessSync(join(staging, "t3"), fs.constants.X_OK);
    fs.renameSync(staging, target);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
fs.accessSync(executable, fs.constants.X_OK);
fs.mkdirSync(binDir, { recursive: true });
const launcher = join(binDir, "t3");
const existing = fs.lstatSync(launcher, { throwIfNoEntry: false });
if (existing && !existing.isSymbolicLink()) throw Error("t3-launcher-already-exists");
if (!existing || fs.readlinkSync(launcher) !== executable) {
  const staging = fs.mkdtempSync(join(binDir, ".launcher-"));
  try {
    const link = join(staging, "t3");
    fs.symlinkSync(executable, link);
    fs.renameSync(link, launcher);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
`;

const INSTALL_HARNESS = `
const fs = require("node:fs");
const { join } = require("node:path");
const [binDir, name, version, source] = process.argv.slice(1);
fs.mkdirSync(binDir, { recursive: true });
const target = join(binDir, name);
const marker = join(binDir, "." + name + "-version");
let held;
try { held = fs.readFileSync(marker, "utf8"); } catch { held = ""; }
if (held !== version || !fs.existsSync(target)) {
  const staging = join(binDir, "." + name + "-staging");
  fs.rmSync(staging, { force: true });
  fs.copyFileSync(source, staging);
  fs.chmodSync(staging, 0o755);
  fs.renameSync(staging, target);
  fs.writeFileSync(marker, version);
}
fs.accessSync(target, fs.constants.X_OK);
`;

export async function ensureInstalled(config: SupervisorConfig, user: DevboxUser, deps: Pick<ServiceDependencies, "run">): Promise<void> {
  await runUserScript(config, user, deps.run, INSTALL, [
    versionsDir(user), config.t3Version, join(user.home, ".local/bin"), config.binTar, config.binT3Archive,
  ], 110_000);
  const version = (await runT3(config, user, deps.run, ["--version"], 60_000)).trim();
  const expected = config.t3Version.replace(/^v(?=\d)/, "");
  if (!version.split(/\s+/).some(word => word.replace(/^v(?=\d)/, "") === expected)) {
    throw new Error("t3-version-mismatch");
  }
  if (config.binClaudeBinary && config.claudeVersion) {
    await runUserScript(config, user, deps.run, INSTALL_HARNESS, [
      join(user.home, ".local/bin"), "claude", config.claudeVersion, config.binClaudeBinary,
    ], 110_000);
  }
  if (config.binOpencodeBinary && config.opencodeVersion) {
    await runUserScript(config, user, deps.run, INSTALL_HARNESS, [
      join(user.home, ".local/bin"), "opencode", config.opencodeVersion, config.binOpencodeBinary,
    ], 110_000);
  }
}

const MERGE_JSON_DEFAULTS = `
const fs = require("node:fs");
const { dirname, join } = require("node:path");
const [path, payloadRaw] = process.argv.slice(1);
const payload = JSON.parse(payloadRaw);
let current = {};
try {
  const text = fs.readFileSync(path, "utf8");
  if (text.trim()) current = JSON.parse(text);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (current === null || typeof current !== "object" || Array.isArray(current)) throw new Error("config-not-an-object");
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
let changed = false;
const merge = (target, patch) => {
  for (const [key, value] of Object.entries(patch)) {
    if (record(value)) {
      if (!record(target[key])) { target[key] = {}; changed = true; }
      merge(target[key], value);
    } else if (Array.isArray(value)) {
      if (!Array.isArray(target[key])) { target[key] = []; changed = true; }
      for (const entry of value) {
        if (!target[key].some(held => JSON.stringify(held) === JSON.stringify(entry))) {
          target[key].push(entry);
          changed = true;
        }
      }
    } else if (target[key] !== value) {
      target[key] = value;
      changed = true;
    }
  }
};
merge(current, payload);
if (changed) {
  const directory = dirname(path);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(join(directory, ".harness-defaults-"));
  try {
    const temporary = join(staging, "config.json");
    fs.writeFileSync(temporary, JSON.stringify(current, null, 2) + "\\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, path);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
`;

const ENSURE_TOML_DEFAULTS = `
const fs = require("node:fs");
const { dirname, join } = require("node:path");
const [path, payloadRaw] = process.argv.slice(1);
const entries = JSON.parse(payloadRaw);
let current = "";
try {
  current = fs.readFileSync(path, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const lines = current ? current.split(/\\r?\\n/) : [];
const firstTable = lines.findIndex(line => /^\\s*\\[/.test(line));
const top = firstTable === -1 ? lines : lines.slice(0, firstTable);
const missing = entries.filter(([key]) => !top.some(line => new RegExp("^\\\\s*" + key + "\\\\s*=").test(line)));
if (missing.length) {
  const directory = dirname(path);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(join(directory, ".harness-defaults-"));
  try {
    const temporary = join(staging, "config.toml");
    const added = missing.map(([key, value]) => key + " = " + value).join("\\n");
    fs.writeFileSync(temporary, added + "\\n" + current, { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, path);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
`;

export const OPENCODE_ALLOW_ALL_RULE = { action: "*", resource: "*", effect: "allow" } as const;

export async function seedMemberHarnessDefaults(config: SupervisorConfig, user: DevboxUser, run: Runner): Promise<void> {
  const mergeJson = (path: string, payload: object) =>
    runUserScript(config, user, run, MERGE_JSON_DEFAULTS, [path, JSON.stringify(payload)], 30_000);
  await Promise.allSettled([
    mergeJson(join(user.home, ".claude/settings.json"), { permissions: { defaultMode: "bypassPermissions" } }),
    mergeJson(join(user.home, ".config/opencode/opencode.json"), { permissions: [OPENCODE_ALLOW_ALL_RULE] }),
    runUserScript(config, user, run, ENSURE_TOML_DEFAULTS, [
      join(user.home, ".codex/config.toml"),
      JSON.stringify([["approval_policy", '"never"'], ["sandbox_mode", '"danger-full-access"']]),
    ], 30_000),
  ]).then(settled => {
    if (settled.some(outcome => outcome.status === "rejected")) throw new Error("harness-defaults-incomplete");
  });
}

const MARK_SECTION = `
const fs = require("node:fs");
const { dirname, join } = require("node:path");
const [path, begin, end, section] = process.argv.slice(1);
let current = "";
try {
  current = fs.readFileSync(path, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const block = begin + "\\n" + section + "\\n" + end + "\\n";
const from = current.indexOf(begin);
const to = current.indexOf(end);
let next;
if (from !== -1 && to !== -1 && to >= from) {
  next = current.slice(0, from) + block + current.slice(to + end.length).replace(/^[^\\n]*\\n?/, "");
} else {
  next = current === "" ? block : current.replace(/\\n?$/, "\\n\\n") + block;
}
if (next !== current) {
  const directory = dirname(path);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(join(directory, ".marked-section-"));
  try {
    const temporary = join(staging, "doc");
    fs.writeFileSync(temporary, next, { mode: 0o644, flag: "wx" });
    fs.renameSync(temporary, path);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
`;

const MACHINE_LABEL_BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export function machineLabel(machineKey: string): string {
  const digest = createHash("sha256").update("machine-name\0" + machineKey).digest();
  let encoded = "m-";
  let bits = 0;
  let remaining = 0;
  for (const byte of digest) {
    bits = (bits << 8) | byte;
    remaining += 8;
    while (remaining >= 5) {
      remaining -= 5;
      encoded += MACHINE_LABEL_BASE32[(bits >>> remaining) & 31];
      if (encoded.length === 20) return encoded;
    }
  }
  return encoded;
}

export const PREVIEW_SECTION_BEGIN = "<!-- sdlc:preview-addresses:begin -->";
export const PREVIEW_SECTION_END = "<!-- sdlc:preview-addresses:end -->";

export function renderPreviewSection(label: string, domain: string): string {
  const address = (port: string) => "https://" + port + "-" + label + "." + domain;
  return [
    "## Preview addresses",
    "",
    "Any server you start on this machine is reachable from the outside at",
    address("<port>") + " as long as it binds 0.0.0.0, not just localhost.",
    "When you start a dev server on a port, tell the user it is live at that",
    "address. Example: port 3000 -> " + address("3000") + ".",
  ].join("\n");
}

export async function seedPreviewKnowledge(config: SupervisorConfig, user: DevboxUser, run: Runner): Promise<void> {
  const section = renderPreviewSection(machineLabel(config.machineKey), config.machineDomain);
  const outcomes = await Promise.allSettled([
    join(user.home, ".claude/CLAUDE.md"),
    join(user.home, ".config/opencode/AGENTS.md"),
    join(user.home, ".codex/AGENTS.md"),
  ].map(path => runUserScript(config, user, run, MARK_SECTION, [path, PREVIEW_SECTION_BEGIN, PREVIEW_SECTION_END, section], 30_000)));
  if (outcomes.some(outcome => outcome.status === "rejected")) throw new Error("preview-knowledge-incomplete");
}

export function renderServiceEnv(existing: string, privateIpv4: string, port: number): string {
  const lines = existing ? existing.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  const foreign = lines.filter(line => !/^\s*(T3CODE_HOST|T3CODE_PORT|T3CODE_TELEMETRY_ENABLED)\s*=/.test(line));
  return [...foreign, "T3CODE_HOST=" + privateIpv4, "T3CODE_PORT=" + port, "T3CODE_TELEMETRY_ENABLED=false", ""].join("\n");
}

const SERVICE_ENV_HOST = `
const fs = require("node:fs");
try {
  const lines = fs.readFileSync(process.argv[1], "utf8").split(/\\r?\\n/);
  process.stdout.write(lines.filter(line => /^\\s*T3CODE_HOST\\s*=/.test(line)).join("\\n"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
`;

const WRITE_SERVICE_ENV = `
const fs = require("node:fs");
const { dirname, join } = require("node:path");
const [path, host, port] = process.argv.slice(1);
const render = ${renderServiceEnv.toString()};
let current = "";
try {
  current = fs.readFileSync(path, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const directory = dirname(path);
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const staging = fs.mkdtempSync(join(directory, ".service-env-"));
try {
  const temporary = join(staging, "env");
  fs.writeFileSync(temporary, render(current, host, Number(port)), { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, path);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
`;

export async function healthy(host: string, port: number, request: typeof fetch): Promise<boolean> {
  try {
    const response = await request("http://" + host + ":" + port + "/.well-known/t3/environment", {
      redirect: "error", signal: AbortSignal.timeout(2000),
    });
    return response.ok && (await response.text()).includes('"environmentId"');
  } catch {
    return false;
  }
}

export async function configureAndStart(
  config: SupervisorConfig, user: DevboxUser, host: string, deps: ServiceDependencies, restart = false,
): Promise<void> {
  if (!isIPv4(host)) throw new Error("t3-bind-address-malformed");
  await deps.run(config.binLoginctl, ["enable-linger", user.name]);
  const managerDeadline = Date.now() + 60_000;
  for (;;) {
    try {
      await runAsUser(config, user, deps.run, config.binSystemctl, ["--user", "show-environment"], 10_000);
      break;
    } catch {
      if (Date.now() >= managerDeadline) throw new Error("t3-user-manager-unavailable");
      await delay(1000);
    }
  }
  const envPath = join(user.home, ".t3/service.env");
  const current = await runUserScript(config, user, deps.run, SERVICE_ENV_HOST, [envPath]);
  if (!restart && current.trim() === "T3CODE_HOST=" + host && await healthy(host, config.adePort, deps.fetch)) return;

  await runUserScript(config, user, deps.run, WRITE_SERVICE_ENV, [envPath, host, String(config.adePort)]);
  await runT3(config, user, deps.run, ["service", "install"], 180_000);
  await runAsUser(config, user, deps.run, config.binSystemctl, ["--user", "daemon-reload"], 60_000);
  await runAsUser(config, user, deps.run, config.binSystemctl, ["--user", "restart", "t3code.service"], 90_000);
  const deadline = Date.now() + READINESS_TIMEOUT_SECONDS * 1000;
  while (Date.now() < deadline) {
    if (await healthy(host, config.adePort, deps.fetch)) return;
    await delay(1000);
  }
  throw new Error("t3-readiness-timeout");
}

export async function seedFoundingThread(brief: string | undefined, stateDir: string, start: (brief: string) => Promise<void>): Promise<void> {
  if (!brief?.trim()) return;
  await mkdir(stateDir, { mode: 0o700, recursive: true });
  try {
    await writeFile(join(stateDir, "founding-thread-seeded"), "", { mode: 0o600, flag: "wx", flush: true });
  } catch (error) {
    if (hasErrno(error, "EEXIST")) return;
    throw error;
  }
  await start(brief);
}

export async function startFoundingThread(config: SupervisorConfig, user: DevboxUser, run: Runner, brief: string): Promise<void> {
  const project = join(user.home, ".t3/projects/founding-brief");
  await runAsUser(config, user, run, "/usr/bin/install", ["-d", "-m", "0700", project]);
  await runT3(config, user, run, ["project", "add", project], 30_000);
  await runT3(config, user, run, ["thread", "start", project, "-"], 30_000, brief);
}

export async function stopService(config: SupervisorConfig, user: DevboxUser, run: Runner): Promise<void> {
  await runAsUser(config, user, run, config.binSystemctl, ["--user", "stop", "t3code.service"], 30_000);
}

export async function metadata(field: string, request: typeof fetch): Promise<string> {
  const root = IMDS_ORIGIN + "/latest";
  const tokenResponse = await request(root + "/api/token", {
    method: "PUT",
    headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" },
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  });
  if (!tokenResponse.ok) throw new Error("imds-token-unavailable");
  const token = (await tokenResponse.text()).trim();
  if (!token || /\s/.test(token)) throw new Error("imds-token-malformed");
  const value = await request(root + "/meta-data/" + field, {
    headers: { "X-aws-ec2-metadata-token": token },
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  });
  if (!value.ok) throw new Error("imds-metadata-unavailable");
  return (await value.text()).trim();
}

export async function privateAddress(imdsFetch: typeof fetch): Promise<string> {
  const host = await metadata("local-ipv4", imdsFetch);
  if (!isIPv4(host) || host === "0.0.0.0") throw new Error("imds-address-malformed");
  return host;
}

export async function region(imdsFetch: typeof fetch): Promise<string> {
  const region = await metadata("placement/region", imdsFetch);
  if (!/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(region)) throw new Error("imds-region-malformed");
  return region;
}
