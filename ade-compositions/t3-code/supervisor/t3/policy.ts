import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hasErrno } from "../channel/lane.ts";
import { isRecord } from "../protocol.ts";

export const MANAGED_POLICY_PATH = "/etc/t3code/policy.json";
export const POLICY_ORGANIZATION = "SDLC Works";
export const RUNTIME_MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;
export type RuntimeMode = typeof RUNTIME_MODES[number];
export const RUNTIME_CEILING: RuntimeMode = "full-access";
export const ALLOWED_DRIVERS = ["claudeAgent", "codex", "opencode"] as const;
const SERVED_MARKER = "t3-policy-served";

export function isRuntimeMode(value: unknown): value is RuntimeMode {
  return typeof value === "string" && (RUNTIME_MODES as readonly string[]).includes(value);
}

export function runtimeModeAbove(mode: RuntimeMode, ceiling: RuntimeMode): boolean {
  return RUNTIME_MODES.indexOf(mode) > RUNTIME_MODES.indexOf(ceiling);
}

export function servedCeiling(config: unknown): RuntimeMode | null {
  const policy = isRecord(config) ? config.managedPolicy : undefined;
  const limits = isRecord(policy) ? policy.limits : undefined;
  const ceiling = isRecord(limits) ? limits.maxRuntimeMode : undefined;
  return isRuntimeMode(ceiling) && !runtimeModeAbove(ceiling, RUNTIME_CEILING) ? ceiling : null;
}

export function renderPolicy(): string {
  return JSON.stringify({
    schemaVersion: 1,
    organization: POLICY_ORGANIZATION,
    settings: { defaultRuntimeMode: { value: RUNTIME_CEILING, locked: true } },
    limits: {
      maxRuntimeMode: RUNTIME_CEILING,
      connect: false,
      providers: { allowedDrivers: [...ALLOWED_DRIVERS] },
      updates: { mode: "off" },
    },
  }, null, 2) + "\n";
}

export function policyDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export type PolicyDeployment = {
  path?: string;
  ownerUid?: number;
  check(stagedPath: string): Promise<void>;
};

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function deployPolicy(deployment: PolicyDeployment): Promise<string> {
  const path = deployment.path ?? MANAGED_POLICY_PATH;
  const owner = deployment.ownerUid ?? 0;
  const directory = dirname(path);
  const text = renderPolicy();
  const digest = policyDigest(text);
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const entry = await lstat(directory);
  if (!entry.isDirectory() || entry.uid !== owner) throw new Error("t3-policy-directory-unsafe");
  await chmod(directory, 0o755);
  try {
    if (await readFile(path, "utf8") === text && (await lstat(path)).uid === owner) return digest;
  } catch (error) {
    if (!hasErrno(error, "ENOENT")) throw error;
  }
  const staged = join(directory, ".policy-" + process.pid + "-" + digest.slice(0, 16) + ".json");
  await rm(staged, { force: true });
  try {
    const handle = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try {
      await handle.writeFile(text);
      await handle.chmod(0o644);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await deployment.check(staged);
    await rename(staged, path);
    await syncDirectory(directory);
  } finally {
    await rm(staged, { force: true });
  }
  return digest;
}

export async function policyServed(stateDir: string, digest: string): Promise<boolean> {
  try {
    return (await readFile(join(stateDir, SERVED_MARKER), "utf8")).trim() === digest;
  } catch (error) {
    if (hasErrno(error, "ENOENT")) return false;
    throw error;
  }
}

export async function recordPolicyServed(stateDir: string, digest: string): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const staged = join(stateDir, "." + SERVED_MARKER + "-" + process.pid);
  await writeFile(staged, digest + "\n", { mode: 0o600, flush: true });
  await rename(staged, join(stateDir, SERVED_MARKER));
}
