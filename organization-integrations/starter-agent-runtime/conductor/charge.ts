import { StandingSeed } from "./wire.ts";

export type Charge = {
  address: string;
  runtime: string;
  standing: StandingSeed;
  interiorFile: string;
  pollSeconds: number;
  openrouterWireModel?: string;
  harness: { executable: string; searchPath: string; home: string; work: string; uid?: number };
};

export const DEFAULT_POLL_SECONDS = 2;

const REQUIRED = {
  address: "SDLC_PLATFORM_ADDRESS",
  runtime: "STARTER_RUNTIME",
  standing: "STARTER_STANDING_CREDENTIAL",
  interiorFile: "STARTER_INTERIOR_FILE",
  harnessExecutable: "STARTER_HARNESS_EXECUTABLE",
  harnessPath: "STARTER_HARNESS_PATH",
  harnessHome: "STARTER_HARNESS_HOME",
  harnessWork: "STARTER_HARNESS_WORK",
} as const;
const POLL_VARIABLE = "STARTER_PENDING_POLL_SECONDS";
const OPENROUTER_WIRE_MODEL_VARIABLE = "STARTER_OPENROUTER_WIRE_MODEL";
const HARNESS_UID_VARIABLE = "STARTER_HARNESS_UID";

function readStanding(text: string): StandingSeed | undefined {
  try {
    return StandingSeed.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function readCharge(
  env: Record<string, string | undefined>,
): { ok: true; charge: Charge } | { ok: false; missing: string[] } | { ok: false; unreadable: string } {
  const missing = Object.values(REQUIRED).filter((name) => !env[name]);
  if (missing.length > 0) return { ok: false, missing };
  const standing = readStanding(env[REQUIRED.standing]!);
  if (standing === undefined) return { ok: false, unreadable: REQUIRED.standing };
  const poll = env[POLL_VARIABLE];
  const wireModel = env[OPENROUTER_WIRE_MODEL_VARIABLE]?.trim();
  const uid = env[HARNESS_UID_VARIABLE];
  return {
    ok: true,
    charge: {
      address: env[REQUIRED.address]!,
      runtime: env[REQUIRED.runtime]!,
      standing,
      interiorFile: env[REQUIRED.interiorFile]!,
      pollSeconds: poll ? Number(poll) : DEFAULT_POLL_SECONDS,
      ...(wireModel ? { openrouterWireModel: wireModel } : {}),
      harness: {
        executable: env[REQUIRED.harnessExecutable]!,
        searchPath: env[REQUIRED.harnessPath]!,
        home: env[REQUIRED.harnessHome]!,
        work: env[REQUIRED.harnessWork]!,
        ...(uid ? { uid: Number(uid) } : {}),
      },
    },
  };
}
