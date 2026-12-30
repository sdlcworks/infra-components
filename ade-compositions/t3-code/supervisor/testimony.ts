import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { LeaseStanding } from "./cognition/lease.ts";

export type Testimony = { cognition: LeaseStanding };

export async function writeTestimony(path: string, testimony: Testimony): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, "." + basename(path) + "." + process.pid + ".tmp");
  try {
    await writeFile(temporary, JSON.stringify(testimony), { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function removeTestimony(path: string): Promise<void> {
  await rm(path, { force: true });
}
