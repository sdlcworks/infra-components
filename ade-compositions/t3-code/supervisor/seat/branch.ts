import type { SeatCommand } from "../protocol.ts";

export type BranchGit = (args: string[]) => Promise<string>;

const HEADS = "refs/heads/";

async function admissible(git: BranchGit, name: string, parents: ReadonlySet<string>): Promise<boolean> {
  if (!name || name.startsWith("-") || name === "HEAD" || name.includes("@{") || parents.has(name)) return false;
  try {
    return (await git(["check-ref-format", "--branch", name])).replace(/\n$/, "") === name;
  } catch {
    return false;
  }
}

export async function chooseWorkingBranch(git: BranchGit, command: Pick<SeatCommand, "branch" | "roots">): Promise<string | null> {
  if (!command.branch) return null;
  const parents = new Set(command.roots.flatMap(root => root.trackedBranch ? [root.trackedBranch] : []));
  for (const candidate of [command.branch.title, command.branch.system]) {
    if (await admissible(git, candidate, parents)) return candidate;
  }
  return null;
}

export async function currentBranch(git: BranchGit, dir: string): Promise<string | null> {
  try {
    const ref = (await git(["-C", dir, "symbolic-ref", "--quiet", "HEAD"])).trim();
    return ref.startsWith(HEADS) && ref.length > HEADS.length ? ref.slice(HEADS.length) : null;
  } catch {
    return null;
  }
}

async function resolves(git: BranchGit, dir: string, ref: string): Promise<string | null> {
  try {
    return (await git(["-C", dir, "rev-parse", "--verify", "--quiet", ref + "^{commit}"])).trim() || null;
  } catch {
    return null;
  }
}

export async function attachWorkingBranch(git: BranchGit, dir: string, name: string, base: string): Promise<string | null> {
  const current = await currentBranch(git, dir);
  if (current !== null) return current;
  const head = await resolves(git, dir, "HEAD");
  if (head === null) return null;
  try {
    await git(["-C", dir, "merge-base", "--is-ancestor", base, head]);
  } catch {
    return null;
  }
  const existing = await resolves(git, dir, HEADS + name);
  try {
    if (existing === null) await git(["-C", dir, "switch", "--quiet", "--no-track", "-c", name]);
    else if (existing === head) await git(["-C", dir, "switch", "--quiet", "--no-guess", name]);
    else return null;
  } catch {
    return currentBranch(git, dir);
  }
  return currentBranch(git, dir);
}
