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
- Approve or apply a change request only when the person asks you to.
`;

export function machineNote(preview: string | null): string {
  return preview === null ? PLATFORM_NOTE : `${PLATFORM_NOTE}\n${preview}`;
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

async function placeNote(path: string, note: string | null, create: boolean): Promise<void> {
  const held = await readOptional(path);
  if (held === null && !create) return;
  const text = held ?? "";
  const block = note === null ? "" : `${NOTE_START}\n${note}${NOTE_END}\n`;
  const separator = text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  const appended = block === "" ? text : text + separator + block;
  const next = NOTE_PATTERN.test(text) ? text.replace(NOTE_PATTERN, () => block) : appended;
  if (next !== text) await replaceFile(path, held !== null, next);
}

async function placeSkill(path: string): Promise<void> {
  const shipped = await readFile(SHIPPED_SKILL, "utf8");
  const held = await readOptional(path);
  if (held !== shipped) await replaceFile(path, held !== null, shipped);
}

export async function seedGuide(home: string, preview: string | null): Promise<void> {
  const note = machineNote(preview);
  await placeSkill(join(home, GUIDE_SKILL));
  await placeNote(join(home, CLAUDE_INSTRUCTIONS), note, true);
  await placeNote(join(home, CODEX_INSTRUCTIONS), note, true);
  await placeNote(join(home, OPENCODE_INSTRUCTIONS), note, false);
}
