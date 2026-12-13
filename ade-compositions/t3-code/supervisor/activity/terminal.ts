import { mkdir, mkdtemp, open, readFile, readdir, readlink, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { hasErrno } from "../channel/lane.ts";
import { STATE_DIR, TERMINAL_RECENCY_SECONDS, TERMINAL_VALIDATED_FILE } from "../config.ts";
import { isRecord, type Signal } from "../protocol.ts";

type TerminalDependencies = {
  bootId: string;
  listClients: (uid: number, socket: string) => Promise<number[]>;
  procDir?: string;
  ptsDir?: string;
  stateDir?: string;
  validatedFile?: string;
};

const unavailable = (): Signal => ({ state: "unknown", reason: "terminal-unavailable", lastActivityAt: null });

function gone(error: unknown): boolean {
  return hasErrno(error, "ENOENT") || hasErrno(error, "ESRCH");
}

async function remember(stateDir: string, bootId: string, latest: number): Promise<number> {
  const path = join(stateDir, "terminal.json");
  const previous: unknown = await readFile(path, "utf8").then(JSON.parse, (error: unknown) => {
    if (!hasErrno(error, "ENOENT")) throw error;
    return null;
  });
  if (isRecord(previous) && previous.boot === bootId) {
    if (typeof previous.latest !== "number" || !Number.isFinite(previous.latest) || previous.latest < 0) {
      throw new Error("terminal-state-malformed");
    }
    if (previous.latest >= latest) return previous.latest;
  }
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(stateDir, ".terminal-"));
  const temporary = join(dir, "state");
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify({ boot: bootId, latest }));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
  return latest;
}

export async function observeTerminal(deps: TerminalDependencies, nowMs: number): Promise<Signal> {
  const procDir = deps.procDir ?? "/proc";
  const ptsDir = deps.ptsDir ?? "/dev/pts";
  try {
    const socketPaths = new Map<string, string>();
    for (const line of (await readFile(join(procDir, "net/unix"), "utf8")).split("\n").slice(1)) {
      const match = /^(?:\S+\s+){6}(\d+)\s+(.+)$/.exec(line.trim());
      if (match) socketPaths.set(match[1], match[2]);
    }
    let complete = true;
    const times: number[] = [];
    for (const pid of await readdir(procDir)) {
      if (!/^\d+$/.test(pid)) continue;
      const proc = join(procDir, pid);
      try {
        const processStat = await readFile(join(proc, "stat"), "utf8");
        const ttyNumber = Number(processStat.slice(processStat.lastIndexOf(")") + 1).trim().split(/\s+/)[4]);
        if (!Number.isInteger(ttyNumber)) throw new Error("terminal-process-stat-malformed");
        const tty = ttyNumber >>> 0;
        const major = (tty >>> 8) & 0xfff;
        if (major >= 136 && major <= 143) {
          const minor = (tty & 0xff) | ((tty >>> 12) & 0xfff00);
          times.push((await stat(join(ptsDir, String(minor)))).atimeMs);
        }
        const command = (await readFile(join(proc, "cmdline"), "utf8")).split("\0", 1)[0];
        if (!command.includes("tmux: server")) continue;
        const sockets = new Set<string>();
        const fdDir = join(proc, "fd");
        for (const fd of await readdir(fdDir)) {
          const target = await readlink(join(fdDir, fd)).catch((error: unknown) => {
            if (gone(error)) return "";
            throw error;
          });
          const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
          const socket = inode === undefined ? undefined : socketPaths.get(inode);
          if (socket !== undefined) sockets.add(socket);
        }
        if (sockets.size === 0) complete = false;
        const { uid } = await stat(proc);
        for (const socket of sockets) {
          if (socket.startsWith("/")) times.push(...await deps.listClients(uid, socket));
          else complete = false;
        }
      } catch (error) {
        if (!gone(error)) complete = false;
      }
    }
    if (times.length > 0) {
      const validated = await stat(deps.validatedFile ?? TERMINAL_VALIDATED_FILE).then(file => file.isFile(), () => false);
      if (!validated) return unavailable();
    }
    if (!complete || times.some(time => !Number.isFinite(time) || time < 0 || time > nowMs)) return unavailable();
    const latest = await remember(deps.stateDir ?? STATE_DIR, deps.bootId, times.reduce((a, b) => Math.max(a, b), 0));
    if (latest > nowMs) return unavailable();
    const active = latest > 0 && nowMs - latest <= TERMINAL_RECENCY_SECONDS * 1000;
    return {
      state: active ? "active" : "inactive",
      reason: active ? "terminal-input" : "terminal-idle",
      lastActivityAt: latest === 0 ? null : new Date(latest).toISOString(),
    };
  } catch {
    return unavailable();
  }
}
