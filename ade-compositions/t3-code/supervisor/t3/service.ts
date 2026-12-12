import { execFile } from "node:child_process";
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

export const BROWSER_HOST_PACKAGES: ReadonlyArray<ReadonlyArray<string>> = [
  ["libnss3"], ["libglib2.0-0t64", "libglib2.0-0"], ["libatk1.0-0t64", "libatk1.0-0"],
  ["libatk-bridge2.0-0t64", "libatk-bridge2.0-0"], ["libatspi2.0-0t64", "libatspi2.0-0"], ["libdbus-1-3"],
  ["libx11-6"], ["libxcb1"], ["libxcomposite1"], ["libxdamage1"], ["libxext6"], ["libxfixes3"], ["libxrandr2"],
  ["libxkbcommon0"], ["libgbm1"], ["libasound2t64", "libasound2"], ["libexpat1"], ["fontconfig"], ["fonts-liberation"],
];

const INSTALL_BROWSER_HOST = `
const { execFileSync } = require("node:child_process");
const groups = JSON.parse(process.argv[1]);
const env = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", DEBIAN_FRONTEND: "noninteractive" };
const probe = (file, args, text) => {
  try { return execFileSync(file, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).includes(text); } catch { return false; }
};
const needed = groups.filter(names => !names.some(name => probe("dpkg-query", ["-W", "-f=\${Status}", name], "install ok installed")));
if (needed.length) {
  execFileSync("apt-get", ["update"], { env, stdio: "ignore", timeout: 300000 });
  const names = needed.map(group => group.find(name => probe("apt-cache", ["show", name], "Package:")) ?? group[0]);
  execFileSync("apt-get", ["install", "-y", "--no-install-recommends", ...names], { env, stdio: "ignore", timeout: 600000 });
}
`;

export async function prepareBrowserHost(
  config: Pick<SupervisorConfig, "t3Version">, user: DevboxUser, run: Runner, attempts = 3, pause = 30_000,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await run(process.execPath, ["--input-type=commonjs", "-e", INSTALL_BROWSER_HOST, "--", JSON.stringify(BROWSER_HOST_PACKAGES)], 900_000);
      break;
    } catch (error) {
      if (attempt >= attempts) throw error;
      await delay(pause);
    }
  }
  await run(join(versionsDir(user), config.t3Version, "t3"), ["browser", "setup", "--base-dir", join(user.home, ".t3")], 300_000);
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
