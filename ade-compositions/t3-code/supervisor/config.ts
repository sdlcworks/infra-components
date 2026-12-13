import { isAbsolute, normalize } from "node:path";
import { isInteger, isRecord } from "./protocol.ts";

export const DEFAULT_ADE_PORT = 6768;
export const DEFAULT_RELAY_PORT = 6769;
export const DEFAULT_HEARTBEAT_SECONDS = 30;
export const DEFAULT_ACTIVITY_POLL_SECONDS = 15;
export const DEFAULT_DELIVERY_PATH = "/var/lib/sdlc-task/delivery.json";
export const DEFAULT_DEVBOX_USER = "devbox";
export const COMMAND_POLL_MILLISECONDS = 2000;
export const TERMINAL_RECENCY_SECONDS = 120;
export const ORCHESTRATION_TOKEN_TTL = "1m";
export const ORCHESTRATION_TOKEN_TIMEOUT_MS = 30000;
export const ORCHESTRATION_PROTOCOL_HEADER = "x-t3-orchestration-protocol";
export const ORCHESTRATION_PROTOCOL_VERSION = "2";
export const MAX_SNAPSHOT_BYTES = 16777216;
export const STATE_DIR = "/var/lib/ade-supervisor";
export const TERMINAL_VALIDATED_FILE = STATE_DIR + "/terminal-input-validated";
export const CALLBACK_PATH = "/.sdlcworks/callback";
export const CALLBACK_TARGET_DIR = "/home/devbox/.sdlc/conveyed-callbacks";

export type SupervisorConfig = {
  machineKey: string;
  restHorizonSeconds: number;
  adePort: number;
  relayPort: number;
  deliveryPath: string;
  heartbeatSeconds: number;
  activityPollSeconds: number;
  devboxUser: string;
  foundingBrief?: string;
  t3Version: string;
  binT3Archive: string;
  claudeVersion?: string;
  binClaudeBinary?: string;
  opencodeVersion?: string;
  binOpencodeBinary?: string;
  sdlcVersion?: string;
  binSdlcBinary?: string;
  binGit: string;
  binRunuser: string;
  binSystemctl: string;
  binLoginctl: string;
  binTar: string;
  binSync: string;
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const INPUT_FIELDS = new Set([
  "machine_key", "rest_horizon_seconds", "ade_port", "relay_port", "delivery_path",
  "heartbeat_seconds", "activity_poll_seconds", "devbox_user", "founding_brief", "PROVIDED_COGNITION_FACET",
]);

function absolute(value: unknown, field: string): string {
  if (typeof value !== "string" || value.includes("\0") || !isAbsolute(value) || normalize(value) !== value) {
    throw new ConfigError("config-invalid:" + field);
  }
  return value;
}

export function loadConfig(env: Record<string, string | undefined>, readFile: (path: string) => string): SupervisorConfig {
  const inputPath = absolute(env.SDLC_TASK_INPUT_PATH, "SDLC_TASK_INPUT_PATH");
  let input: unknown;
  try {
    input = JSON.parse(readFile(inputPath));
  } catch {
    throw new ConfigError("config-input-unreadable");
  }
  if (!isRecord(input)) throw new ConfigError("config-input-malformed");
  for (const key of Object.keys(input)) {
    if (!INPUT_FIELDS.has(key)) throw new ConfigError("config-unknown-field:" + key);
  }
  if (Object.hasOwn(input, "PROVIDED_COGNITION_FACET") && input.PROVIDED_COGNITION_FACET !== "") {
    throw new ConfigError("config-confidential-input-must-be-sealed");
  }
  const value = (key: string, fallback?: unknown): unknown => Object.hasOwn(input, key) ? input[key] : fallback;
  const numeric = (key: string, fallback?: number, max = Math.floor(Number.MAX_SAFE_INTEGER / 1000)): number => {
    const number = value(key, fallback);
    if (!isInteger(number, 1, max)) throw new ConfigError("config-invalid:" + key);
    return number;
  };
  const machineKey = value("machine_key");
  if (typeof machineKey !== "string" || !machineKey.trim() || machineKey.length > 512 || machineKey.includes("\0")) {
    throw new ConfigError("config-invalid:machine_key");
  }
  const devboxUser = value("devbox_user", DEFAULT_DEVBOX_USER);
  if (typeof devboxUser !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(devboxUser)) {
    throw new ConfigError("config-invalid:devbox_user");
  }
  const foundingBrief = value("founding_brief");
  if (foundingBrief !== undefined && typeof foundingBrief !== "string") {
    throw new ConfigError("config-invalid:founding_brief");
  }
  const claudeVersion = env.SUPERVISOR_CLAUDE_VERSION;
  if (claudeVersion !== undefined && !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/.test(claudeVersion)) {
    throw new ConfigError("config-claude-version-invalid");
  }
  const opencodeVersion = env.SUPERVISOR_OPENCODE_VERSION;
  if (opencodeVersion !== undefined && !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/.test(opencodeVersion)) {
    throw new ConfigError("config-opencode-version-invalid");
  }
  const sdlcVersion = env.SUPERVISOR_SDLC_VERSION;
  if (sdlcVersion !== undefined && !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/.test(sdlcVersion)) {
    throw new ConfigError("config-sdlc-version-invalid");
  }
  const t3Version = env.SUPERVISOR_T3_VERSION;
  if (!t3Version || !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/.test(t3Version)) {
    throw new ConfigError("config-invalid:SUPERVISOR_T3_VERSION");
  }
  const adePort = numeric("ade_port", DEFAULT_ADE_PORT, 65535);
  const relayPort = numeric("relay_port", DEFAULT_RELAY_PORT, 65535);
  if (adePort === relayPort) throw new ConfigError("config-ports-conflict");

  return {
    machineKey,
    restHorizonSeconds: numeric("rest_horizon_seconds"),
    adePort,
    relayPort,
    deliveryPath: absolute(value("delivery_path", DEFAULT_DELIVERY_PATH), "delivery_path"),
    heartbeatSeconds: numeric("heartbeat_seconds", DEFAULT_HEARTBEAT_SECONDS),
    activityPollSeconds: numeric("activity_poll_seconds", DEFAULT_ACTIVITY_POLL_SECONDS),
    devboxUser,
    ...(foundingBrief === undefined ? {} : { foundingBrief }),
    t3Version,
    binT3Archive: absolute(env.SUPERVISOR_BIN_T3_ARCHIVE, "SUPERVISOR_BIN_T3_ARCHIVE"),
    ...(claudeVersion === undefined ? {} : {
      claudeVersion,
      binClaudeBinary: absolute(env.SUPERVISOR_BIN_CLAUDE_BINARY, "SUPERVISOR_BIN_CLAUDE_BINARY"),
    }),
    ...(opencodeVersion === undefined ? {} : {
      opencodeVersion,
      binOpencodeBinary: absolute(env.SUPERVISOR_BIN_OPENCODE_BINARY, "SUPERVISOR_BIN_OPENCODE_BINARY"),
    }),
    ...(sdlcVersion === undefined ? {} : {
      sdlcVersion,
      binSdlcBinary: absolute(env.SUPERVISOR_BIN_SDLC_BINARY, "SUPERVISOR_BIN_SDLC_BINARY"),
    }),
    binGit: absolute(env.SUPERVISOR_BIN_GIT ?? "/usr/bin/git", "SUPERVISOR_BIN_GIT"),
    binRunuser: absolute(env.SUPERVISOR_BIN_RUNUSER, "SUPERVISOR_BIN_RUNUSER"),
    binSystemctl: absolute(env.SUPERVISOR_BIN_SYSTEMCTL, "SUPERVISOR_BIN_SYSTEMCTL"),
    binLoginctl: absolute(env.SUPERVISOR_BIN_LOGINCTL, "SUPERVISOR_BIN_LOGINCTL"),
    binTar: absolute(env.SUPERVISOR_BIN_TAR, "SUPERVISOR_BIN_TAR"),
    binSync: absolute(env.SUPERVISOR_BIN_SYNC, "SUPERVISOR_BIN_SYNC"),
  };
}

export { parseFacet, type FacetSet } from "./cognition/seed.ts";
