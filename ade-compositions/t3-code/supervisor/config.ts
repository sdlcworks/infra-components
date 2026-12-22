import { isAbsolute, normalize } from "node:path";

export const DEFAULT_ADE_PORT = 6768;
const MAX_PORT = 65535;
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/;

export type LaunchGrounding = {
  runId: string;
  edgeOrigin: string;
  cliPath: string;
  cliHome: string;
  lockFile: string;
  testimonyFile: string;
  facetFile: string;
  adePort: number;
};

export type Composition = {
  t3Version: string;
  binT3Archive: string;
  binTar: string;
  binSqlite: string;
  claudeVersion?: string;
  binClaudeBinary?: string;
  opencodeVersion?: string;
  binOpencodeBinary?: string;
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

type Env = Record<string, string | undefined>;

function absolute(env: Env, key: string): string {
  const value = env[key];
  if (typeof value !== "string" || value.includes("\0") || !isAbsolute(value) || normalize(value) !== value) {
    throw new ConfigError(key + "-required");
  }
  return value;
}

function edgeOrigin(value: string | undefined): string {
  let url: URL;
  try {
    url = new URL(value ?? "");
  } catch {
    throw new ConfigError("ADE_EDGE_ORIGIN-required");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/" ||
      url.search || url.hash || value !== url.origin) {
    throw new ConfigError("ADE_EDGE_ORIGIN-required");
  }
  return url.origin;
}

function port(value: string | undefined): number {
  if (value === undefined) return DEFAULT_ADE_PORT;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > MAX_PORT) {
    throw new ConfigError("ADE_PORT-required");
  }
  return number;
}

export function loadGrounding(env: Env): LaunchGrounding {
  const runId = env.SDLC_TASK_RUN_ID;
  if (!runId || !/^[A-Za-z0-9-]{1,128}$/.test(runId)) throw new ConfigError("SDLC_TASK_RUN_ID-required");
  return {
    runId,
    edgeOrigin: edgeOrigin(env.ADE_EDGE_ORIGIN),
    cliPath: absolute(env, "ADE_CLI_PATH"),
    cliHome: absolute(env, "ADE_CLI_HOME"),
    lockFile: absolute(env, "ADE_CLI_LOCK"),
    testimonyFile: absolute(env, "ADE_TESTIMONY_FILE"),
    facetFile: absolute(env, "ADE_FACET_FILE"),
    adePort: port(env.ADE_PORT),
  };
}

function version(env: Env, key: string): string {
  const value = env[key];
  if (!value || !VERSION_PATTERN.test(value)) throw new ConfigError(key + "-required");
  return value;
}

export function loadComposition(env: Env): Composition {
  return {
    t3Version: version(env, "SUPERVISOR_T3_VERSION"),
    binT3Archive: absolute(env, "SUPERVISOR_BIN_T3_ARCHIVE"),
    binTar: absolute(env, "SUPERVISOR_BIN_TAR"),
    binSqlite: absolute(env, "SUPERVISOR_BIN_SQLITE"),
    ...(env.SUPERVISOR_CLAUDE_VERSION === undefined ? {} : {
      claudeVersion: version(env, "SUPERVISOR_CLAUDE_VERSION"),
      binClaudeBinary: absolute(env, "SUPERVISOR_BIN_CLAUDE_BINARY"),
    }),
    ...(env.SUPERVISOR_OPENCODE_VERSION === undefined ? {} : {
      opencodeVersion: version(env, "SUPERVISOR_OPENCODE_VERSION"),
      binOpencodeBinary: absolute(env, "SUPERVISOR_BIN_OPENCODE_BINARY"),
    }),
  };
}
