import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { parseFacet, type CanonicalFacet } from "../cognition/seed.ts";
import type { LaunchGrounding, ServingAddress } from "../config.ts";
import type { SealedPairing } from "../pairing/seal.ts";
import { hasKeys, isRecord } from "../protocol.ts";

export const EDGE_NAME_SEPARATOR = "sdlc-machine-edge-v1\x00";
export const EDGE_NAME_HEX_LENGTH = 32;
export const CLI_DOMAIN = "devenvironment";
export const CLI_COMMANDS = {
  pending: "pairing-pending",
  deliver: "pairing-deliver",
  register: "resident-register",
  withdraw: "resident-withdraw",
  attest: "cognition-usage-attest",
  renewLease: "cognition-lease-renew",
} as const;
export const CREDENTIAL_STORE = "file";
const CLI_TIMEOUT_MS = 60_000;
export const WITHDRAW_TIMEOUT_MS = 5000;
const CLI_MAX_OUTPUT_BYTES = 1024 * 1024;
const MACHINE_SESSION_ENDED = "machine-session-ended";
const MACHINE_SESSION_ENDED_PATTERN = /machine[_-]session[_-]ended/;
export const PLATFORM_UNAVAILABLE = "platform-unavailable";
const SCHEMED_SERVING = "https";
const KNOWN_REFUSALS = [
  "pairing-not-machine-session", "pairing-demand-absent", "pairing-envelope-invalid", "pairing-conflict",
  "resident-address-invalid", "resident-coordinate-foreign", "edge-unconfigured",
  "attestation-invalid", "attestation-conflict", "cognition-not-provided",
  "cognition-lease-run-not-standing", "cognition-lease-not-yet-renewable", "cognition-source-absent",
  "provided_cognition_exhausted", "cognition_provider_unreachable", "cognition_provider_unsupported",
] as const;

export type CliResult = { code: number; stdout: string; stderr: string };
export type CliRun = (argv: string[], env: Record<string, string>, timeout?: number) => Promise<CliResult>;
export type PendingDemand = { sessionRef: string; commandId: string; recipientKey: string; requestedUntil: string };
export type UsageTokens = { input: number; output: number; cache: number };
export type UsageAttestation = {
  witness_id: string;
  observed_at: string;
  provider: string;
  model?: string;
  factors: { requests: number; tokens?: UsageTokens };
};

export class PlatformRefused extends Error {
  readonly kind: string;
  constructor(kind: string) {
    super(kind);
    this.name = "PlatformRefused";
    this.kind = kind;
  }
}

export function edgeName(runId: string): string {
  return createHash("sha256").update(EDGE_NAME_SEPARATOR + runId, "utf8").digest("hex").slice(0, EDGE_NAME_HEX_LENGTH);
}

export function coordinate(edgeOrigin: string, runId: string): string {
  const origin = new URL(edgeOrigin);
  return origin.protocol + "//" + edgeName(runId) + "." + origin.hostname + "/";
}

export const runCli: CliRun = (argv, env, timeout = CLI_TIMEOUT_MS) => new Promise(resolve => {
  execFile(argv[0]!, argv.slice(1), { env, timeout, maxBuffer: CLI_MAX_OUTPUT_BYTES, encoding: "utf8" },
    (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
});

function refusalKind(stderr: string): string {
  if (MACHINE_SESSION_ENDED_PATTERN.test(stderr)) return MACHINE_SESSION_ENDED;
  return KNOWN_REFUSALS.find(kind => stderr.includes(kind)) ?? PLATFORM_UNAVAILABLE;
}

function parseDemand(value: unknown): PendingDemand {
  if (!hasKeys(value, ["session_ref", "command_id", "recipient_key", "requested_until"]) ||
      typeof value.session_ref !== "string" || typeof value.command_id !== "string" ||
      typeof value.recipient_key !== "string" || typeof value.requested_until !== "string") {
    throw new PlatformRefused(PLATFORM_UNAVAILABLE);
  }
  return {
    sessionRef: value.session_ref, commandId: value.command_id,
    recipientKey: value.recipient_key, requestedUntil: value.requested_until,
  };
}

export class PlatformLane {
  readonly #grounding: LaunchGrounding;
  readonly #run: CliRun;

  constructor(grounding: LaunchGrounding, run: CliRun = runCli) {
    this.#grounding = grounding;
    this.#run = run;
  }

  async #act(command: string, input: unknown, timeout?: number): Promise<unknown> {
    const g = this.#grounding;
    const result = await this.#run(
      ["flock", g.lockFile, g.cliPath, CLI_DOMAIN, command, "--in", JSON.stringify(input)],
      { HOME: g.cliHome, PATH: process.env.PATH ?? "", SDLC_CONFIG_CREDENTIAL_STORE: CREDENTIAL_STORE },
      timeout,
    );
    if (result.code !== 0) throw new PlatformRefused(refusalKind(result.stderr + "\n" + result.stdout));
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new PlatformRefused(PLATFORM_UNAVAILABLE);
    }
  }

  async pending(): Promise<PendingDemand[]> {
    const output = await this.#act(CLI_COMMANDS.pending, {});
    if (!isRecord(output) || !Array.isArray(output.demands)) throw new PlatformRefused(PLATFORM_UNAVAILABLE);
    return output.demands.map(parseDemand);
  }

  async deliver(sessionRef: string, envelope: SealedPairing, expiresAt: Date): Promise<"delivered" | "already"> {
    try {
      await this.#act(CLI_COMMANDS.deliver, { body: { session_ref: sessionRef, envelope, expires_at: expiresAt.toISOString() } });
      return "delivered";
    } catch (error) {
      if (error instanceof PlatformRefused && error.kind === "pairing-conflict") return "already";
      throw error;
    }
  }

  async register({ scheme, host, port }: ServingAddress, coordinateValue: string): Promise<number> {
    const privateAddress = { host, port, ...(scheme === SCHEMED_SERVING ? { scheme } : {}) };
    const output = await this.#act(CLI_COMMANDS.register, { body: { private_address: privateAddress, coordinate: coordinateValue } });
    if (!isRecord(output) || typeof output.position !== "number" || !Number.isSafeInteger(output.position) || output.position < 0) {
      throw new PlatformRefused(PLATFORM_UNAVAILABLE);
    }
    return output.position;
  }

  async withdraw(position: number): Promise<boolean> {
    const output = await this.#act(CLI_COMMANDS.withdraw, { body: { position } }, WITHDRAW_TIMEOUT_MS);
    if (!isRecord(output) || typeof output.withdrawn !== "boolean") throw new PlatformRefused(PLATFORM_UNAVAILABLE);
    return output.withdrawn;
  }

  async attest(attestation: UsageAttestation): Promise<void> {
    await this.#act(CLI_COMMANDS.attest, { body: attestation });
  }

  async renewLease(): Promise<CanonicalFacet> {
    const output = await this.#act(CLI_COMMANDS.renewLease, {});
    if (!isRecord(output) || !isRecord(output.facet) || typeof output.facet.value !== "string") throw new PlatformRefused(PLATFORM_UNAVAILABLE);
    return parseFacet(output.facet.value);
  }
}
