import { execFile, spawn, type ChildProcess } from "node:child_process";
import { access, chmod, copyFile, constants, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Composition, LaunchGrounding, ServingAddress } from "../config.ts";
import { OPENCODE_DB_RELATIVE_PATH } from "../cognition/consumption.ts";
import { CREDENTIAL_STORE } from "../platform/cli.ts";
import { isRecord } from "../protocol.ts";

export const IMDS_ORIGIN = "http://169.254.169.254";
export const SERVE_HOST = "0.0.0.0";
export const HEALTH_HOST = "127.0.0.1";
const HOST_PATH = "/usr/local/bin:/usr/bin:/bin";
const EXEC_MAX_BYTES = 65536;
const INSTALL_TIMEOUT_MS = 110_000;
const STOP_POLL_MS = 100;

export type Runner = (file: string, args: string[], env: Record<string, string>, timeout?: number, signal?: AbortSignal) => Promise<Buffer>;

export const runExecutable: Runner = (file, args, env, timeout = 8000, signal) => new Promise((resolve, reject) => {
  execFile(file, args, { env, encoding: "buffer", timeout, signal, maxBuffer: EXEC_MAX_BYTES }, (error, stdout, stderr) => {
    stderr.fill(0);
    if (error) {
      stdout.fill(0);
      if (isRecord(error) && Buffer.isBuffer(error.stdout)) error.stdout.fill(0);
      reject(new Error("supervisor-executable-failed"));
      return;
    }
    resolve(stdout);
  });
});

export function t3Home(home: string): string {
  return join(home, ".t3");
}

export function t3Executable(composition: Pick<Composition, "t3Version">, home: string): string {
  return join(home, ".local/share/sdlc/t3/versions", composition.t3Version, "t3");
}

export async function seatToolPaths(cliPath: string, path: string | undefined): Promise<string[]> {
  const directories = [dirname(cliPath)];
  for (const directory of (path ?? "").split(delimiter).filter(isAbsolute)) {
    if (!await access(join(directory, "git"), constants.X_OK).then(() => true, () => false)) continue;
    directories.push(directory);
    break;
  }
  return [...new Set(directories)];
}

export function t3Environment(
  home: string, port: number, provider: Record<string, string>, toolPaths: readonly string[],
): Record<string, string> {
  return {
    ...provider,
    HOME: home,
    PATH: [join(home, ".local/bin"), HOST_PATH, ...toolPaths].join(delimiter),
    SDLC_CONFIG_CREDENTIAL_STORE: CREDENTIAL_STORE,
    T3CODE_HOME: t3Home(home),
    T3CODE_HOST: SERVE_HOST,
    T3CODE_PORT: String(port),
    T3CODE_TELEMETRY_ENABLED: "false",
    OPENCODE_DB: join(home, OPENCODE_DB_RELATIVE_PATH),
  };
}

async function installVersion(composition: Composition, home: string, run: Runner): Promise<void> {
  const executable = t3Executable(composition, home);
  try {
    await access(executable, constants.X_OK);
    return;
  } catch {}
  const versions = join(executable, "../..");
  await mkdir(versions, { recursive: true, mode: 0o755 });
  const staging = await mkdtemp(join(versions, ".installation-"));
  try {
    await run(composition.binTar, ["-xzf", composition.binT3Archive, "-C", staging, "--strip-components=1"], { PATH: HOST_PATH }, INSTALL_TIMEOUT_MS);
    await access(join(staging, "t3"), constants.X_OK);
    await rename(staging, join(executable, ".."));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function installHarness(home: string, name: string, version: string, source: string): Promise<void> {
  const bin = join(home, ".local/bin");
  await mkdir(bin, { recursive: true, mode: 0o755 });
  const target = join(bin, name);
  const marker = join(bin, "." + name + "-version");
  const held = await readFile(marker, "utf8").catch(() => "");
  if (held === version && await access(target, constants.X_OK).then(() => true, () => false)) return;
  const staging = join(bin, "." + name + "-staging");
  await rm(staging, { force: true });
  await copyFile(source, staging);
  await chmod(staging, 0o755);
  await rename(staging, target);
  await writeFile(marker, version);
}

export async function ensureInstalled(composition: Composition, home: string, run: Runner): Promise<void> {
  await installVersion(composition, home, run);
  const version = (await run(t3Executable(composition, home), ["--version"], { HOME: home, PATH: HOST_PATH }, 60_000)).toString("utf8").trim();
  const expected = composition.t3Version.replace(/^v(?=\d)/, "");
  if (!version.split(/\s+/).some(word => word.replace(/^v(?=\d)/, "") === expected)) throw new Error("t3-version-mismatch");
  if (composition.binClaudeBinary && composition.claudeVersion) {
    await installHarness(home, "claude", composition.claudeVersion, composition.binClaudeBinary);
  }
  if (composition.binOpencodeBinary && composition.opencodeVersion) {
    await installHarness(home, "opencode", composition.opencodeVersion, composition.binOpencodeBinary);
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
  composition: Pick<Composition, "t3Version">, home: string, run: Runner, signal: AbortSignal,
): Promise<void> {
  await run(process.execPath, ["--input-type=commonjs", "-e", INSTALL_BROWSER_HOST, "--", JSON.stringify(BROWSER_HOST_PACKAGES)], { PATH: HOST_PATH }, 900_000, signal);
  await run(t3Executable(composition, home), ["browser", "setup", "--base-dir", t3Home(home)], { HOME: home, PATH: HOST_PATH }, 300_000, signal);
}

export async function healthy(port: number, request: typeof fetch): Promise<boolean> {
  try {
    const response = await request("http://" + HEALTH_HOST + ":" + port + "/.well-known/t3/environment", {
      redirect: "error", signal: AbortSignal.timeout(2000),
    });
    return response.ok && (await response.text()).includes('"environmentId"');
  } catch {
    return false;
  }
}

export type Spawn = (file: string, args: string[], env: Record<string, string>) => ChildProcess;

export const spawnServer: Spawn = (file, args, env) => spawn(file, args, { env, stdio: ["ignore", "inherit", "inherit"] });

export class T3Server {
  readonly #executable: string;
  readonly #spawn: Spawn;
  #child: ChildProcess | null = null;

  constructor(executable: string, spawnProcess: Spawn = spawnServer) {
    this.#executable = executable;
    this.#spawn = spawnProcess;
  }

  running(): boolean {
    return this.#child !== null;
  }

  start(env: Record<string, string>): void {
    if (this.#child) return;
    const child = this.#spawn(this.#executable, ["serve"], env);
    this.#child = child;
    child.once("exit", () => { if (this.#child === child) this.#child = null; });
    child.once("error", () => { if (this.#child === child) this.#child = null; });
  }

  async stop(graceMilliseconds: number): Promise<void> {
    const child = this.#child;
    if (!child) return;
    child.kill("SIGTERM");
    const deadline = Date.now() + graceMilliseconds;
    while (this.#child === child && Date.now() < deadline) await delay(STOP_POLL_MS);
    if (this.#child === child) child.kill("SIGKILL");
    this.#child = null;
  }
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

export async function privateAddress(request: typeof fetch): Promise<string> {
  const host = await metadata("local-ipv4", request);
  if (!isIPv4(host) || host === "0.0.0.0") throw new Error("imds-address-malformed");
  return host;
}

export async function servingAddress(grounding: Pick<LaunchGrounding, "serving" | "adePort">, request: typeof fetch): Promise<ServingAddress> {
  if (grounding.serving !== null) return grounding.serving;
  return { scheme: "http", host: await privateAddress(request), port: grounding.adePort };
}
