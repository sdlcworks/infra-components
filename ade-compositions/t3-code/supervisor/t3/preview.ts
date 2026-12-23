import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { LaunchGrounding } from "../config.ts";
import { coordinate } from "../platform/cli.ts";
import { hasErrno } from "../protocol.ts";

export const PREVIEW_URL_TEMPLATE_ENV = "SDLC_PREVIEW_URL_TEMPLATE";
export const PREVIEW_PORT_PLACEHOLDER = "{port}";
export const PREVIEW_MIN_PORT = 1024;
export const PREVIEW_MAX_PORT = 65535;
export const CLAUDE_INSTRUCTIONS = ".claude/CLAUDE.md";
export const CODEX_INSTRUCTIONS = ".codex/AGENTS.md";
// OpenCode reads only the first of its own file and Claude's, so creating this one would hide the other.
export const OPENCODE_INSTRUCTIONS = ".config/opencode/AGENTS.md";
const NOTE_START = "<!-- sdlc:preview-address -->";
const NOTE_END = "<!-- /sdlc:preview-address -->";
const NOTE_PATTERN = new RegExp(`${NOTE_START}(?:(?!${NOTE_START})[\\s\\S])*?${NOTE_END}\\n?`);

export function previewUrlTemplate(grounding: Pick<LaunchGrounding, "runId" | "edgeOrigin" | "serving">): string | null {
  if (grounding.serving?.scheme === "https") return null;
  const { protocol, host } = new URL(coordinate(grounding.edgeOrigin, grounding.runId));
  return `${protocol}//${PREVIEW_PORT_PLACEHOLDER}-${host}`;
}

export function previewEnvironment(template: string | null): Record<string, string> {
  return template === null ? {} : { [PREVIEW_URL_TEMPLATE_ENV]: template };
}

export function previewNote(template: string, servingPort: number): string {
  const example = template.replace(PREVIEW_PORT_PLACEHOLDER, "3000");
  const hostSuffix = new URL(example).host.replace(/^[^.]+/, "");
  return `## Showing a running server

This machine is remote: the person cannot open its \`localhost\`. A server listening on port P here is reached at
\`${template.replace(PREVIEW_PORT_PLACEHOLDER, "P")}\` (port 3000: ${example}), which opens only for this machine's owner, signed in.
\`$${PREVIEW_URL_TEMPLATE_ENV}\` holds the same address with \`${PREVIEW_PORT_PLACEHOLDER}\` in place of P.

- When you report a running server, give that URL, never a \`localhost\` one.
- Bind the server to \`0.0.0.0\`, on a port from ${PREVIEW_MIN_PORT} to ${PREVIEW_MAX_PORT} other than ${servingPort}.
- If the server checks the request's host, allow \`${hostSuffix}\`.
- Never try to open a browser on this machine; the person opens the URL in their own.
`;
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

export async function seedPreviewNote(home: string, note: string | null): Promise<void> {
  await placeNote(join(home, CLAUDE_INSTRUCTIONS), note, true);
  await placeNote(join(home, CODEX_INSTRUCTIONS), note, true);
  await placeNote(join(home, OPENCODE_INSTRUCTIONS), note, false);
}
