import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { hasErrno } from "../protocol.ts";
import { t3Home } from "./service.ts";

const ALREADY_REGISTERED = "ProjectAlreadyExistsError";
const ADD_TIMEOUT_MS = 60_000;
const ADD_MAX_BYTES = 1024 * 1024;
const GIT_DIRECTORY = ".git";

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (hasErrno(error, "ENOENT") || hasErrno(error, "ENOTDIR")) return false;
    throw error;
  }
}

export async function workspaceCheckouts(root: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if (hasErrno(error, "ENOENT")) return [];
    throw error;
  }
  const checkouts: string[] = [];
  for (const name of names.filter(name => !name.startsWith(".")).sort()) {
    const directory = join(root, name);
    if (await isDirectory(join(directory, GIT_DIRECTORY))) checkouts.push(directory);
  }
  return checkouts;
}

export function addProject(executable: string, home: string, directory: string, env: Record<string, string>): Promise<void> {
  const args = ["project", "add", directory, "--base-dir", t3Home(home), "--title", basename(directory)];
  return new Promise((resolve, reject) => {
    execFile(executable, args, { env, encoding: "utf8", timeout: ADD_TIMEOUT_MS, maxBuffer: ADD_MAX_BYTES }, (error, stdout, stderr) => {
      if (error && !stdout.includes(ALREADY_REGISTERED) && !stderr.includes(ALREADY_REGISTERED)) {
        reject(new Error("project-add-failed"));
        return;
      }
      resolve();
    });
  });
}
