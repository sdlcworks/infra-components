import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { ownedDirectory, type HarnessSettings } from "./settings.ts";

export type HarnessCharge = { executable: string; searchPath: string; home: string; work: string; port: number; uid?: number };

const LOOPBACK = "127.0.0.1";
const ENVIRONMENT_PATH = "/.well-known/t3/environment";
const ENVIRONMENT_MARKER = "\"environmentId\"";
const ESTABLISH_TIMEOUT_MS = 60_000;
const ESTABLISH_POLL_MS = 250;
// The runtime's own spawn ignores a uid it is given, so the privilege is dropped by the program that is spawned.
const PRIVILEGE_DROP = "/usr/bin/setpriv";
const PROBE_TIMEOUT_MS = 5_000;
const BEARER_TIMEOUT_MS = 30_000;
const BEARER_COMMAND = [
  "auth", "session", "issue", "--token-only", "--ttl", "1d",
  "--scope", "orchestration:read", "--scope", "orchestration:operate", "--label", "conduction-steward",
];

export async function emptyDirectory(directory: string): Promise<void> {
  const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  await Promise.all(entries.map((entry) => rm(path.join(directory, entry), { recursive: true, force: true })));
}

function killGroup(leader: number): void {
  try {
    process.kill(-leader, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export class HarnessServer {
  readonly origin: string;
  private child: ChildProcess | undefined;
  private established = false;
  private exited: () => void = () => undefined;

  constructor(private readonly charge: HarnessCharge, private readonly settings: HarnessSettings) {
    this.origin = `http://${LOOPBACK}:${charge.port}`;
  }

  onExit(callback: () => void): void {
    this.exited = callback;
  }

  async establish(): Promise<void> {
    await this.stop();
    const { home, work, port, uid } = this.charge;
    for (const directory of [home, work]) {
      await emptyDirectory(directory);
      await ownedDirectory(directory, uid);
    }
    await this.settings.write();
    const child = spawn(...this.command(["serve", "--host", LOOPBACK, "--port", String(port), "--no-browser", work]), {
      cwd: work,
      env: this.environment(),
      stdio: "ignore",
      detached: true,
    });
    this.child = child;
    child.once("error", () => this.ended(child));
    child.once("exit", () => this.ended(child));
    const deadline = Date.now() + ESTABLISH_TIMEOUT_MS;
    while (!await this.answers()) {
      if (this.child !== child) throw new Error("harness exited while being established");
      if (Date.now() > deadline) {
        await this.stop();
        throw new Error("harness was not established in time");
      }
      await new Promise((resolve) => setTimeout(resolve, ESTABLISH_POLL_MS));
    }
    this.established = true;
  }

  async answers(): Promise<boolean> {
    if (this.child === undefined) return false;
    try {
      const response = await fetch(`${this.origin}${ENVIRONMENT_PATH}`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      return response.ok && (await response.text()).includes(ENVIRONMENT_MARKER);
    } catch {
      return false;
    }
  }

  bearer(): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(...this.command(BEARER_COMMAND), {
        cwd: this.charge.work,
        env: this.environment(),
        timeout: BEARER_TIMEOUT_MS,
      }, (error, stdout) => {
        const bearer = stdout.trim();
        if (error !== null || bearer.length === 0) reject(new Error("harness bearer was not issued"));
        else resolve(bearer);
      });
    });
  }

  async stop(): Promise<void> {
    const { child } = this;
    this.child = undefined;
    this.established = false;
    if (child?.pid === undefined) return;
    const gone = new Promise((resolve) => child.once("exit", resolve));
    killGroup(child.pid);
    await gone;
  }

  private ended(child: ChildProcess): void {
    if (this.child !== child) return;
    const wasEstablished = this.established;
    this.child = undefined;
    this.established = false;
    if (child.pid !== undefined) killGroup(child.pid);
    if (wasEstablished) this.exited();
  }

  private environment(): Record<string, string> {
    const { home, searchPath } = this.charge;
    return { HOME: home, T3CODE_HOME: home, PATH: searchPath, T3CODE_TELEMETRY_ENABLED: "false" };
  }

  private command(args: string[]): [string, string[]] {
    const { executable, uid } = this.charge;
    if (uid === undefined) return [executable, args];
    return [PRIVILEGE_DROP, [`--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--no-new-privs", "--", executable, ...args]];
  }
}
