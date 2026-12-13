import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { hasErrno } from "../channel/lane.ts";
import { DEFAULT_ACTIVITY_POLL_SECONDS } from "../config.ts";
import type { Signal } from "../protocol.ts";

export const AGENT_EXECUTABLES = new Set(["claude", "opencode", "codex"]);
export const ACTIVE_CPU_RATIO = 0.02;
const MINIMUM_ACTIVE_JIFFIES = 2;
const CLOCK_TICKS_PER_SECOND = 100;

type HarnessDependencies = {
  uid: number;
  activityPollSeconds?: number;
  procDir?: string;
  clockTicksPerSecond?: number;
};

type Process = { pid: string; identity: string; parentPid: string; jiffies: number; agent: boolean };

function gone(error: unknown): boolean {
  return hasErrno(error, "ENOENT") || hasErrno(error, "ESRCH") || hasErrno(error, "EACCES") || hasErrno(error, "EPERM");
}

function parseStat(content: string): { parentPid: string; jiffies: number; startTime: string } | null {
  const rest = content.slice(content.lastIndexOf(")") + 1).trim().split(/\s+/);
  const parentPid = rest[1];
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const startTime = rest[19];
  if (!/^\d+$/.test(parentPid ?? "") || !Number.isFinite(utime) || !Number.isFinite(stime) || !/^\d+$/.test(startTime ?? "")) {
    return null;
  }
  return { parentPid, jiffies: utime + stime, startTime };
}

function isAgentCommand(cmdline: string): boolean {
  const args = cmdline.split("\0").filter(Boolean).slice(0, 2);
  return args.some(arg => AGENT_EXECUTABLES.has(basename(arg)));
}

export class HarnessObserver {
  readonly #uid: number;
  readonly #procDir: string;
  readonly #maxGapMs: number;
  readonly #clockTicks: number;
  #samples = new Map<string, number>();
  #sampledAt: number | null = null;
  #lastActiveAt: number | null = null;

  constructor(deps: HarnessDependencies) {
    this.#uid = deps.uid;
    this.#procDir = deps.procDir ?? "/proc";
    this.#maxGapMs = 3 * (deps.activityPollSeconds ?? DEFAULT_ACTIVITY_POLL_SECONDS) * 1000;
    this.#clockTicks = deps.clockTicksPerSecond ?? CLOCK_TICKS_PER_SECOND;
  }

  #signal(state: Signal["state"], reason: string, nowMs: number): Signal {
    if (state === "active") this.#lastActiveAt = nowMs;
    return {
      state, reason,
      lastActivityAt: this.#lastActiveAt === null ? null : new Date(this.#lastActiveAt).toISOString(),
    };
  }

  async observe(nowMs: number): Promise<Signal> {
    try {
      const processes = new Map<string, Process>();
      for (const pid of await readdir(this.#procDir)) {
        if (!/^\d+$/.test(pid)) continue;
        const proc = join(this.#procDir, pid);
        try {
          if ((await stat(proc)).uid !== this.#uid) continue;
          const parsed = parseStat(await readFile(join(proc, "stat"), "utf8"));
          if (parsed === null) return this.#signal("unknown", "harness-stat-malformed", nowMs);
          const cmdline = await readFile(join(proc, "cmdline"), "utf8");
          processes.set(pid, {
            pid, identity: pid + ":" + parsed.startTime, parentPid: parsed.parentPid,
            jiffies: parsed.jiffies, agent: isAgentCommand(cmdline),
          });
        } catch (error) {
          if (!gone(error)) throw error;
        }
      }

      const children = new Map<string, Process[]>();
      for (const process of processes.values()) {
        const siblings = children.get(process.parentPid);
        if (siblings) siblings.push(process);
        else children.set(process.parentPid, [process]);
      }
      const tree: Process[] = [];
      const queue = [...processes.values()].filter(process => process.agent);
      const seen = new Set<string>();
      while (queue.length > 0) {
        const process = queue.pop()!;
        if (seen.has(process.pid)) continue;
        seen.add(process.pid);
        tree.push(process);
        queue.push(...children.get(process.pid) ?? []);
      }

      const previous = this.#samples;
      const previousAt = this.#sampledAt;
      this.#samples = new Map(tree.map(process => [process.identity, process.jiffies]));
      this.#sampledAt = nowMs;

      if (tree.length === 0) return this.#signal("inactive", "agents-absent", nowMs);
      const stale = previousAt === null || nowMs <= previousAt || nowMs - previousAt > this.#maxGapMs;
      if (stale) return this.#signal("unknown", "agents-unsampled", nowMs);
      if (tree.some(process => !previous.has(process.identity))) return this.#signal("active", "agent-started", nowMs);

      let delta = 0;
      for (const process of tree) {
        delta += Math.max(0, process.jiffies - previous.get(process.identity)!);
      }
      const ratio = delta / this.#clockTicks / ((nowMs - previousAt) / 1000);
      if (delta >= MINIMUM_ACTIVE_JIFFIES && ratio >= ACTIVE_CPU_RATIO) {
        return this.#signal("active", "agent-cpu", nowMs);
      }
      return this.#signal("inactive", "agents-quiescent", nowMs);
    } catch {
      return this.#signal("unknown", "harness-unavailable", nowMs);
    }
  }
}
