import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hasErrno } from "../protocol.ts";

export const GUIDE_SKILL = ".claude/skills/sdlc/SKILL.md";
export const CLAUDE_INSTRUCTIONS = ".claude/CLAUDE.md";
export const CODEX_INSTRUCTIONS = ".codex/AGENTS.md";
// OpenCode reads only the first of its own file and Claude's, so creating this one would hide the other.
export const OPENCODE_INSTRUCTIONS = ".config/opencode/AGENTS.md";
const NOTE_START = "<!-- sdlc:preview-address -->";
const NOTE_END = "<!-- /sdlc:preview-address -->";
const NOTE_PATTERN = new RegExp(`${NOTE_START}(?:(?!${NOTE_START})[\\s\\S])*?${NOTE_END}\\n?`);
const SHIPPED_SKILL = new URL("./SKILL.md", import.meta.url);
const PLATFORM_NOTE = `## Working on the SDLC platform

This machine is a development environment on the SDLC platform. Before you push, send work upstream, check a
change request or use any platform capability, read \`~/.claude/skills/sdlc/SKILL.md\`.

- Act on the platform only through the \`sdlc\` command.
- Never use \`gh\`, a code host's API or website, or any provider's own tools, keys or console. The one exception
  is \`git push\` to the repository already checked out here.
- Finishing includes pushing. Work is not finished while it sits only on this machine's disk. When the work the
  person asked for is done and files changed, commit it and run \`git push\` in each repository you changed, before
  you say it is done. Then say what you pushed, or why you could not. Skip this only if the person asks you to.
- Use plain \`git push\`, with nothing after it. Push only the branch that was checked out here for you, which is this
  environment's code branch. Never push another branch, and never force.
- Pushing is not sending. Send a change request only when the person asks.
- Approve or apply a change request only when the person asks you to.
`;

export function machineNote(preview: string): string {
  return `${PLATFORM_NOTE}\n${preview}`;
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasErrno(error, "ENOENT")) return null;
    throw error;
  }
}

async function replaceFile(path: string, held: boolean, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const target = held ? await realpath(path) : path;
  const mode = held ? (await stat(target)).mode & 0o777 : 0o644;
  const staged = `${target}.${process.pid}.tmp`;
  try {
    await writeFile(staged, text, { mode });
    await rename(staged, target);
  } finally {
    await rm(staged, { force: true });
  }
}

async function placeNote(path: string, note: string, create: boolean): Promise<void> {
  const held = await readOptional(path);
  if (held === null && !create) return;
  const text = held ?? "";
  const block = `${NOTE_START}\n${note}${NOTE_END}\n`;
  const separator = text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  const next = NOTE_PATTERN.test(text) ? text.replace(NOTE_PATTERN, () => block) : text + separator + block;
  if (next !== text) await replaceFile(path, held !== null, next);
}

async function placeSkill(path: string): Promise<void> {
  const shipped = await readFile(SHIPPED_SKILL, "utf8");
  const held = await readOptional(path);
  if (held !== shipped) await replaceFile(path, held !== null, shipped);
}

export async function seedGuide(home: string, preview: string): Promise<void> {
  const note = machineNote(preview);
  await placeSkill(join(home, GUIDE_SKILL));
  await placeNote(join(home, CLAUDE_INSTRUCTIONS), note, true);
  await placeNote(join(home, CODEX_INSTRUCTIONS), note, true);
  await placeNote(join(home, OPENCODE_INSTRUCTIONS), note, false);
}
