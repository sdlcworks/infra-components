import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { isInteger, isRecord } from "../protocol.ts";
import type { ProviderKey } from "./seed.ts";

export const OPENCODE_DB_RELATIVE_PATH = ".local/share/opencode/opencode.db";
const ASSISTANT_MESSAGES_QUERY = "SELECT data FROM session_message WHERE type = 'assistant'";
const READ_TIMEOUT_MS = 30_000;
const READ_MAX_BYTES = 256 * 1024 * 1024;

export type ModelTotals = { requests: number; input: number; output: number; cache: number };
export type Consumption = Record<string, ModelTotals>;

export interface ConsumptionReader {
  read(): Promise<Consumption>;
}

function count(value: unknown): number {
  return isInteger(value) ? value : 0;
}

export function foldAssistantMessages(rows: unknown, provider: ProviderKey): Consumption {
  const totals: Consumption = {};
  if (!Array.isArray(rows)) throw new Error("consumption-unreadable");
  for (const row of rows) {
    if (!isRecord(row) || typeof row.data !== "string") continue;
    let message: unknown;
    try {
      message = JSON.parse(row.data);
    } catch {
      continue;
    }
    if (!isRecord(message) || !isRecord(message.model) || !isRecord(message.tokens)) continue;
    if (message.model.providerID !== provider || typeof message.model.id !== "string") continue;
    const { tokens } = message;
    const cache = isRecord(tokens.cache) ? tokens.cache : {};
    const entry = totals[message.model.id] ??= { requests: 0, input: 0, output: 0, cache: 0 };
    entry.requests += 1;
    entry.input += count(tokens.input);
    entry.output += count(tokens.output) + count(tokens.reasoning);
    entry.cache += count(cache.read) + count(cache.write);
  }
  return totals;
}

export class OpenCodeConsumption implements ConsumptionReader {
  readonly #sqlite: string;
  readonly #database: string;
  readonly #provider: ProviderKey;

  constructor(sqlite: string, database: string, provider: ProviderKey) {
    this.#sqlite = sqlite;
    this.#database = database;
    this.#provider = provider;
  }

  async read(): Promise<Consumption> {
    try {
      await access(this.#database);
    } catch {
      return {};
    }
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(this.#sqlite, ["-readonly", "-json", this.#database, ASSISTANT_MESSAGES_QUERY],
        { encoding: "utf8", timeout: READ_TIMEOUT_MS, maxBuffer: READ_MAX_BYTES },
        (error, output) => error ? reject(new Error("consumption-unreadable")) : resolve(output));
    });
    return foldAssistantMessages(stdout.trim() ? JSON.parse(stdout) : [], this.#provider);
  }
}
