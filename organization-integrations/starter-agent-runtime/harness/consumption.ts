import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Consumption } from "./face.ts";

export const SESSIONS_DIRECTORY = "projects";
const SESSION_SUFFIX = ".jsonl";
const ASSISTANT = "assistant";
const REFUSAL = "refusal";

const Entry = z.object({ type: z.string().optional(), message: z.unknown().optional() }).passthrough();
const Spoken = z.object({
  id: z.string(),
  stop_reason: z.string().nullable().optional(),
  usage: z.object({
    input_tokens: z.number(),
    cache_creation_input_tokens: z.number().nullable().optional(),
    cache_read_input_tokens: z.number().nullable().optional(),
    output_tokens: z.number(),
  }).passthrough(),
}).passthrough();

async function spokenIn(configDir: string): Promise<z.infer<typeof Spoken>[]> {
  const sessions = path.join(configDir, SESSIONS_DIRECTORY);
  const spoken: z.infer<typeof Spoken>[] = [];
  for (const file of await readdir(sessions, { recursive: true })) {
    if (!file.endsWith(SESSION_SUFFIX)) continue;
    for (const line of (await readFile(path.join(sessions, file), "utf8")).split("\n")) {
      if (line.trim().length === 0) continue;
      const entry = Entry.parse(JSON.parse(line));
      if (entry.type === ASSISTANT) spoken.push(Spoken.parse(entry.message));
    }
  }
  return spoken;
}

export async function readConsumption(configDir: string): Promise<Consumption | undefined> {
  const byMessage = new Map<string, Consumption>();
  try {
    for (const { id, usage } of await spokenIn(configDir)) {
      byMessage.set(id, {
        input_tokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
        output_tokens: usage.output_tokens,
      });
    }
  } catch {
    return undefined;
  }
  if (byMessage.size === 0) return undefined;
  return [...byMessage.values()].reduce((sum, one) => ({
    input_tokens: sum.input_tokens + one.input_tokens,
    output_tokens: sum.output_tokens + one.output_tokens,
  }));
}

// The harness reports a model's refusal as a generic failure; only the driver's own account names it.
export async function endedInRefusal(configDir: string): Promise<boolean> {
  try {
    return (await spokenIn(configDir)).pop()?.stop_reason === REFUSAL;
  } catch {
    return false;
  }
}
