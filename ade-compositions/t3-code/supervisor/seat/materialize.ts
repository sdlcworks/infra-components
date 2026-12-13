import { join } from "node:path";
import type { CredentialStanding } from "../code-host/credentials.ts";
import { attachWorkingBranch, currentBranch, type BranchGit } from "./branch.ts";
import { SEAT_ROOT_DIRECTORY, type ConfirmedSeatRoot, type SeatCommand, type SeatRefusal, type SeatRoot } from "../protocol.ts";

export type SeatMachine = {
  home: string;
  userScript(script: string, args: string[], timeout: number): Promise<string>;
  git(args: string[], timeout: number, principal?: string): Promise<string>;
  credential(principal: string): Promise<CredentialStanding>;
  remaining(): number;
};

export type Materialized = { roots: ConfirmedSeatRoot[]; branches: Array<string | null> } | { refusal: SeatRefusal };

const STEP_TIMEOUT_MS = 30_000;

export const PLACEMENT = `
const fs = require("node:fs");
const { join } = require("node:path");
const [operation, home, workspaceId, relative, stageName] = process.argv.slice(1);
function directory(path, create) {
  const info = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!info) {
    if (!create) return false;
    fs.mkdirSync(path, { mode: 0o700 });
    return true;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw Error("seat-path-unsafe");
  return true;
}
if (!fs.statSync(home).isDirectory()) throw Error("seat-path-unsafe");
const root = join(home, ${JSON.stringify(SEAT_ROOT_DIRECTORY)});
const staging = join(root, ".seat-staging");
const stage = join(staging, stageName);
if (operation === "stage") {
  directory(root, true);
  directory(staging, true);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { mode: 0o700 });
  process.stdout.write(join(stage, "checkout"));
} else if (operation === "discard") {
  if (directory(root, false) && directory(staging, false)) fs.rmSync(stage, { recursive: true, force: true });
} else {
  const create = operation === "place";
  const segments = [workspaceId, ...relative.split("/")];
  let parent = root;
  let present = directory(root, create);
  for (const segment of segments.slice(0, -1)) {
    parent = join(parent, segment);
    present = present && directory(parent, create);
  }
  const placement = join(parent, segments[segments.length - 1]);
  const info = present ? fs.lstatSync(placement, { throwIfNoEntry: false }) : undefined;
  if (operation === "examine") {
    process.stdout.write(!info ? "absent" : info.isSymbolicLink() || !info.isDirectory() ? "foreign" : "directory");
  } else if (operation === "place") {
    if (info) {
      process.stdout.write("occupied");
    } else {
      const source = join(stage, "checkout");
      const checkout = fs.lstatSync(source);
      if (checkout.isSymbolicLink() || !checkout.isDirectory()) throw Error("seat-path-unsafe");
      fs.renameSync(source, placement);
      fs.rmSync(stage, { recursive: true, force: true });
      process.stdout.write("placed");
    }
  } else {
    throw Error("seat-operation-unknown");
  }
}
`;

const WORKSPACE_MARKER = `
const fs = require("node:fs");
const { join } = require("node:path");
const [placement, payload] = process.argv.slice(1);
const target = join(placement, ".git");
if (fs.lstatSync(target).isDirectory()) {
  fs.writeFileSync(join(target, "sdlc-workspace.json"), payload + "\\n", { mode: 0o644 });
}
`;

export async function markWorkspace(
  machine: Pick<SeatMachine, "home" | "userScript">,
  command: Pick<SeatCommand, "workspaceId" | "roots" | "organizationId" | "projectName" | "platformUrl">,
  branches: ReadonlyArray<string | null>,
): Promise<void> {
  for (const [index, root] of command.roots.entries()) {
    const branch = branches[index] ?? null;
    const payload = JSON.stringify({
      ...(command.organizationId !== undefined && { organizationId: command.organizationId }),
      ...(command.projectName !== undefined && { projectName: command.projectName }),
      workspaceId: command.workspaceId,
      ...(branch === null ? {} : { branchName: branch }),
      ...(command.platformUrl !== undefined && { platformUrl: command.platformUrl }),
    });
    await machine.userScript(WORKSPACE_MARKER, [seatPlacement(machine.home, command.workspaceId, root.path), payload], STEP_TIMEOUT_MS);
  }
}

export function seatPlacement(home: string, workspaceId: string, path: string): string {
  return join(home, SEAT_ROOT_DIRECTORY, workspaceId, ...path.split("/"));
}

export function seatProjectRoot(home: string, command: Pick<SeatCommand, "workspaceId" | "roots">): string {
  return command.roots.length === 1
    ? seatPlacement(home, command.workspaceId, command.roots[0].path)
    : join(home, SEAT_ROOT_DIRECTORY, command.workspaceId);
}

function remoteOf(root: SeatRoot): string {
  return "https://github.com/" + root.owner + "/" + root.repository;
}

function budget(machine: SeatMachine, ceiling = STEP_TIMEOUT_MS): number {
  const left = machine.remaining();
  if (left <= 0) throw new Error("seat-deadline");
  return Math.min(ceiling, left);
}

async function placementScript(machine: SeatMachine, operation: string, command: SeatCommand, root: SeatRoot, stage: string): Promise<string> {
  return (await machine.userScript(PLACEMENT, [operation, machine.home, command.workspaceId, root.path, stage], budget(machine))).trim();
}

async function confirmExisting(machine: SeatMachine, placement: string, root: SeatRoot, materialized: string | undefined): Promise<boolean> {
  try {
    const prefix = (await machine.git(["-C", placement, "rev-parse", "--show-prefix"], budget(machine))).trim();
    const origin = (await machine.git(["-C", placement, "config", "--local", "--get", "remote.origin.url"], budget(machine))).trim();
    const head = (await machine.git(["-C", placement, "rev-parse", "--verify", "HEAD^{commit}"], budget(machine))).trim();
    const remote = remoteOf(root);
    return prefix === "" && (origin === remote || origin === remote + ".git") &&
      (head === root.revision || materialized === root.revision);
  } catch {
    return false;
  }
}

function branchGit(machine: SeatMachine): BranchGit {
  return args => machine.git(args, budget(machine));
}

async function holds(machine: SeatMachine, checkout: string, revision: string): Promise<boolean> {
  try {
    await machine.git(["-C", checkout, "cat-file", "-e", revision + "^{commit}"], budget(machine));
    return true;
  } catch {
    return false;
  }
}

async function cloneAt(machine: SeatMachine, command: SeatCommand, root: SeatRoot, stage: string, branch: string | null): Promise<SeatRefusal | null> {
  const checkout = await placementScript(machine, "stage", command, root, stage);
  try {
    await machine.git(["init", "--quiet", "--", checkout], budget(machine));
    await machine.git(["-C", checkout, "remote", "add", "origin", remoteOf(root) + ".git"], budget(machine));
  } catch {
    return "placement-divergent";
  }
  try {
    await machine.git(["-C", checkout, "fetch", "--quiet", "origin"], budget(machine, Infinity), command.principalId);
  } catch {
    return await machine.credential(command.principalId) === "configured" ? "source-unavailable" : "source-credential-absent";
  }
  try {
    if (!await holds(machine, checkout, root.revision)) {
      await machine.git(["-C", checkout, "fetch", "--quiet", "--no-tags", "origin", root.revision], budget(machine, Infinity), command.principalId);
    }
    await machine.git(branch === null
      ? ["-C", checkout, "checkout", "--quiet", "--detach", root.revision]
      : ["-C", checkout, "switch", "--quiet", "--no-track", "-c", branch, root.revision], budget(machine, Infinity));
    const head = (await machine.git(["-C", checkout, "rev-parse", "--verify", "HEAD^{commit}"], budget(machine))).trim();
    if (head !== root.revision) return "source-unavailable";
    if (branch !== null && await currentBranch(branchGit(machine), checkout) !== branch) return "source-unavailable";
  } catch {
    return "source-unavailable";
  }
  const placed = await placementScript(machine, "place", command, root, stage);
  return placed === "placed" ? null : "placement-divergent";
}

export async function materialize(
  machine: SeatMachine,
  command: SeatCommand,
  branch: string | null,
  materialized: Readonly<Record<string, string>>,
  onPlaced: (path: string, revision: string) => Promise<void>,
): Promise<Materialized> {
  const roots: ConfirmedSeatRoot[] = [];
  const branches: Array<string | null> = [];
  let credentialChecked = false;
  for (const [index, root] of command.roots.entries()) {
    const placement = seatPlacement(machine.home, command.workspaceId, root.path);
    const stage = command.seatId + "-" + index;
    let state: string;
    try {
      state = await placementScript(machine, "examine", command, root, stage);
    } catch (error) {
      if (error instanceof Error && error.message === "seat-deadline") throw error;
      return { refusal: "placement-divergent" };
    }
    if (state === "directory") {
      if (!await confirmExisting(machine, placement, root, materialized[root.path])) return { refusal: "placement-divergent" };
      const base = materialized[root.path] ?? root.revision;
      branches.push(branch === null
        ? await currentBranch(branchGit(machine), placement)
        : await attachWorkingBranch(branchGit(machine), placement, branch, base));
    } else if (state === "absent") {
      if (!credentialChecked) {
        if (await machine.credential(command.principalId) !== "configured") return { refusal: "source-credential-absent" };
        credentialChecked = true;
      }
      let refusal: SeatRefusal | null;
      try {
        refusal = await cloneAt(machine, command, root, stage, branch);
      } catch (error) {
        if (error instanceof Error && error.message === "seat-deadline") throw error;
        refusal = "placement-divergent";
      } finally {
        await machine.userScript(PLACEMENT, ["discard", machine.home, command.workspaceId, root.path, stage], STEP_TIMEOUT_MS)
          .catch(() => undefined);
      }
      if (refusal) return { refusal };
      await onPlaced(root.path, root.revision);
      branches.push(await currentBranch(branchGit(machine), placement));
    } else {
      return { refusal: "placement-divergent" };
    }
    roots.push({ path: root.path, baseIdentity: root.revision, remote: remoteOf(root) });
  }
  return { roots, branches };
}
