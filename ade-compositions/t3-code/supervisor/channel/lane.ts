import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  isCommandId, isCommandKind, isInteger, isRecord, MAX_SEALED_BYTES, parseCommand,
  SUPERVISOR_COMMAND_KEY, SUPERVISOR_LANES, SUPERVISOR_PAIRING_KEY, SUPERVISOR_TESTIMONY_KEY,
  type Command, type Lane, type SupervisorTestimony,
} from "../protocol.ts";

export type CommandDelivery = { lane: Lane; sequence: number } & (
  | { command: Command }
  | { command: null; commandId: string; kind: Command["kind"] | null }
);

export interface SupervisorChannel {
  readCommands(afterSequence: Record<Lane, number>): Promise<CommandDelivery[]>;
  writeTestimony(testimony: SupervisorTestimony): Promise<void>;
  writePairingObject(commandId: string, body: Uint8Array): Promise<void>;
}

export function commandKey(lane: Lane, sequence: number): string {
  return SUPERVISOR_COMMAND_KEY.replace("{lane}", lane).replace("{seq20}", String(sequence).padStart(20, "0"));
}

export function commandPrefix(lane: Lane): string {
  return SUPERVISOR_COMMAND_KEY.replace("{lane}", lane).split("{seq20}")[0];
}

export function pairingKey(commandId: string): string {
  if (!isCommandId(commandId)) throw new Error("command-id-malformed");
  return SUPERVISOR_PAIRING_KEY.replace("{commandId}", commandId);
}

export function commandFiles(names: string[], afterSequence: number): Array<{ name: string; sequence: number }> {
  return names.flatMap(name => {
    const match = /^(\d{20})\.json$/.exec(name);
    const sequence = Number(match?.[1]);
    return isInteger(sequence, Math.max(1, afterSequence + 1)) ? [{ name, sequence }] : [];
  }).sort((a, b) => a.sequence - b.sequence);
}

export const MAX_COMMAND_BYTES = Math.ceil(MAX_SEALED_BYTES / 3) * 4 + 4096;

export async function readCommand(path: string, lane: Lane, sequence: number): Promise<CommandDelivery> {
  return commandDelivery((await stat(path)).size <= MAX_COMMAND_BYTES ? await readFile(path, "utf8") : "", lane, sequence);
}

export function commandDelivery(body: string, lane: Lane, sequence: number): CommandDelivery {
  let value: unknown;
  try {
    value = JSON.parse(body);
    return { lane, sequence, command: parseCommand(value) };
  } catch {
    const object = isRecord(value) ? value : {};
    return {
      lane,
      sequence,
      command: null,
      commandId: isCommandId(object.commandId) ? object.commandId : "malformed-" + lane + "-" + sequence,
      kind: isCommandKind(object.kind) ? object.kind : null,
    };
  }
}

export function hasErrno(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

async function publish(path: string, body: string | Uint8Array, immutable = false): Promise<void> {
  const parent = dirname(path);
  await mkdir(parent, { mode: 0o700, recursive: true });
  const dir = await mkdtemp(join(parent, ".write-"));
  const temporary = join(dir, "body");
  try {
    await writeFile(temporary, body, { mode: 0o600 });
    if (immutable) await link(temporary, path);
    else await rename(temporary, path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function createFilesystemChannel(rootDir: string): SupervisorChannel {
  return {
    async readCommands(afterSequence) {
      const commands: CommandDelivery[] = [];
      for (const lane of SUPERVISOR_LANES) {
        const dir = join(rootDir, commandPrefix(lane));
        const files = await readdir(dir).catch((error: unknown) => {
          if (hasErrno(error, "ENOENT")) return [];
          throw error;
        });
        for (const { name, sequence } of commandFiles(files, afterSequence[lane])) {
          commands.push(await readCommand(join(dir, name), lane, sequence));
        }
      }
      return commands;
    },
    writeTestimony: testimony => publish(join(rootDir, SUPERVISOR_TESTIMONY_KEY), JSON.stringify(testimony)),
    writePairingObject: async (commandId, body) => publish(join(rootDir, pairingKey(commandId)), body, true),
  };
}
