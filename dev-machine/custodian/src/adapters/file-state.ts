import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hasErrno } from "../../../../ade-compositions/t3-code/supervisor/channel/lane.ts";
import { isRecord } from "../../../../ade-compositions/t3-code/supervisor/protocol.ts";
import { emptyState, type CustodianState } from "../model.ts";
import type { StateStore } from "../ports.ts";

export class FileStateStore implements StateStore {
  private readonly directory: string;
  private readonly path: string;

  constructor(directory: string) {
    this.directory = directory;
    this.path = join(directory, "state.json");
  }

  async read(): Promise<CustodianState> {
    const initial = emptyState();
    const raw = await readFile(this.path, "utf8").catch((error: unknown) => {
      if (hasErrno(error, "ENOENT")) return null;
      throw error;
    });
    if (raw === null) return initial;
    const data: unknown = JSON.parse(raw);
    if (!isRecord(data) || Object.keys(initial).some(key => key in data && !isRecord(data[key]))) {
      throw new Error("custodian-state-invalid");
    }
    return { ...initial, ...data };
  }

  async write(state: CustodianState): Promise<void> {
    await mkdir(this.directory, { mode: 0o700, recursive: true });
    const temporary = this.path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      await rename(temporary, this.path);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
