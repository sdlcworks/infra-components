import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { LeaseStanding } from "./cognition/lease.ts";

export const ENGINE_REASONS = ["orchestrator-starting", "edge-unregistered", "session-awaited", "edge-unconfigured"] as const;
export type EngineReason = typeof ENGINE_REASONS[number];
export type EngineTestimony =
  | { engine: { standing: "met" }; attach: string }
  | { engine: { standing: "unmet"; reason: EngineReason } };
export type Testimony = EngineTestimony & { cognition?: LeaseStanding };

export type Standing = {
  t3Healthy: boolean;
  registered: boolean;
  sessionAwaited: boolean;
  registrationRefusal: "edge-unconfigured" | null;
  coordinate: string;
  cognition: LeaseStanding | null;
};

export function judge(standing: Standing): Testimony {
  const engine = judgeEngine(standing);
  return standing.cognition === null ? engine : { ...engine, cognition: standing.cognition };
}

function judgeEngine(standing: Omit<Standing, "cognition">): EngineTestimony {
  if (!standing.t3Healthy) return { engine: { standing: "unmet", reason: "orchestrator-starting" } };
  if (standing.sessionAwaited) return { engine: { standing: "unmet", reason: "session-awaited" } };
  if (!standing.registered) {
    return { engine: { standing: "unmet", reason: standing.registrationRefusal ?? "edge-unregistered" } };
  }
  return { engine: { standing: "met" }, attach: standing.coordinate };
}

export async function writeTestimony(path: string, testimony: Testimony): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, "." + basename(path) + "." + process.pid + ".tmp");
  try {
    await writeFile(temporary, JSON.stringify(testimony), { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function removeTestimony(path: string): Promise<void> {
  await rm(path, { force: true });
}
