export type Charge = {
  address: string;
  runtime: string;
  standingCredentialFile: string;
  interiorFile: string;
  pollSeconds: number;
  openrouterWireModel?: string;
};

export const DEFAULT_POLL_SECONDS = 10;

const REQUIRED = {
  address: "SDLC_PLATFORM_ADDRESS",
  runtime: "STARTER_RUNTIME",
  standingCredentialFile: "STARTER_STANDING_CREDENTIAL_FILE",
  interiorFile: "STARTER_INTERIOR_FILE",
} as const;
const POLL_VARIABLE = "STARTER_PENDING_POLL_SECONDS";
const OPENROUTER_WIRE_MODEL_VARIABLE = "STARTER_OPENROUTER_WIRE_MODEL";

export function readCharge(
  env: Record<string, string | undefined>,
): { ok: true; charge: Charge } | { ok: false; missing: string[] } {
  const missing = Object.values(REQUIRED).filter((name) => !env[name]);
  if (missing.length > 0) return { ok: false, missing };
  const poll = env[POLL_VARIABLE];
  const wireModel = env[OPENROUTER_WIRE_MODEL_VARIABLE]?.trim();
  return {
    ok: true,
    charge: {
      address: env[REQUIRED.address]!,
      runtime: env[REQUIRED.runtime]!,
      standingCredentialFile: env[REQUIRED.standingCredentialFile]!,
      interiorFile: env[REQUIRED.interiorFile]!,
      pollSeconds: poll ? Number(poll) : DEFAULT_POLL_SECONDS,
      ...(wireModel ? { openrouterWireModel: wireModel } : {}),
    },
  };
}
