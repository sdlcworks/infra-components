import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hasErrno } from "../channel/lane.ts";
import { hasKeys, isInteger, isRecord, SEAT_STATE_DIRECTORY, type SeatWitness } from "../protocol.ts";

export type SeatState = {
  epoch: number;
  conduction: string;
  witness: SeatWitness | null;
  materialized: Record<string, string>;
};

const SEAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function seatFile(stateDir: string, seatId: string): string {
  if (!SEAT_ID.test(seatId)) throw new Error("seat-id-malformed");
  return join(stateDir, SEAT_STATE_DIRECTORY, seatId + ".json");
}

function parseState(value: unknown): SeatState | null {
  if (!hasKeys(value, ["epoch", "conduction", "witness", "materialized"]) || !isInteger(value.epoch, 1) ||
      typeof value.conduction !== "string" ||
      !(value.witness === null || isRecord(value.witness)) || !isRecord(value.materialized) ||
      !Object.values(value.materialized).every(revision => typeof revision === "string" && /^[0-9a-f]{40}$/.test(revision))) {
    return null;
  }
  return value as SeatState;
}

export async function readSeatState(stateDir: string, seatId: string): Promise<SeatState | null> {
  let body: string;
  try {
    body = await readFile(seatFile(stateDir, seatId), "utf8");
  } catch (error) {
    if (hasErrno(error, "ENOENT")) return null;
    throw error;
  }
  try {
    return parseState(JSON.parse(body));
  } catch {
    return null;
  }
}

export async function writeSeatState(stateDir: string, seatId: string, state: SeatState): Promise<void> {
  const target = seatFile(stateDir, seatId);
  const directory = join(stateDir, SEAT_STATE_DIRECTORY);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const staging = await mkdtemp(join(directory, ".write-"));
  try {
    const temporary = join(staging, "seat.json");
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: "wx", flush: true });
    await rename(temporary, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
