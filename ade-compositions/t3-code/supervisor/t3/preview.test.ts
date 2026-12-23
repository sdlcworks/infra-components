// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { grounding } from "../resident-fixture.test.ts";
import {
  CLAUDE_INSTRUCTIONS, CODEX_INSTRUCTIONS, OPENCODE_INSTRUCTIONS, previewEnvironment, previewNote, previewUrlTemplate, seedPreviewNote,
} from "./preview.ts";
import { t3Environment } from "./service.ts";

const TEMPLATE = "https://{port}-b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works";
const note = previewNote(TEMPLATE, 6768);

async function holderHome(t: TestContext): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "preview-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function place(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

test("the preview template is the run's own edge name behind a port label, in the environment T3 serves with", () => {
  assert.equal(previewUrlTemplate(grounding), TEMPLATE);
  assert.equal(previewUrlTemplate({ ...grounding, serving: { scheme: "http", host: "10.0.0.9", port: 6768 } }), TEMPLATE);
  assert.equal(t3Environment("/holder", 6768, previewEnvironment(TEMPLATE), []).SDLC_PREVIEW_URL_TEMPLATE, TEMPLATE);
});

test("a machine registered over https has no preview address, because the edge serves none for it", () => {
  assert.equal(previewUrlTemplate({ ...grounding, serving: { scheme: "https", host: "6768-sbx1.e2b.app", port: 443 } }), null);
  assert.deepEqual(previewEnvironment(null), {});
});

test("the note gives the machine's address, the ports the edge admits and the host to allow", () => {
  assert.ok(note.includes("`https://P-b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works`"));
  assert.ok(note.includes("https://3000-b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works)"));
  assert.ok(note.includes("from 1024 to 65535 other than 6768"));
  assert.ok(note.includes("allow `.edge.dev0.sdlc.works`"));
});

test("the note is seeded once and leaves OpenCode reading Claude's file", async t => {
  const home = await holderHome(t);
  await seedPreviewNote(home, note);
  const seeded = await readFile(join(home, CLAUDE_INSTRUCTIONS), "utf8");
  assert.ok(seeded.includes(note));
  assert.equal(await readFile(join(home, CODEX_INSTRUCTIONS), "utf8"), seeded);
  await assert.rejects(access(join(home, OPENCODE_INSTRUCTIONS)));
  const before = await stat(join(home, CLAUDE_INSTRUCTIONS));
  await seedPreviewNote(home, note);
  assert.equal(await readFile(join(home, CLAUDE_INSTRUCTIONS), "utf8"), seeded);
  assert.equal((await stat(join(home, CLAUDE_INSTRUCTIONS))).ino, before.ino);
  assert.deepEqual(await readdir(join(home, ".claude")), ["CLAUDE.md"]);
});

test("the person's own instructions survive, and a later run's address replaces the earlier one in place", async t => {
  const home = await holderHome(t);
  const claude = join(home, CLAUDE_INSTRUCTIONS);
  const opencode = join(home, OPENCODE_INSTRUCTIONS);
  await place(claude, "Mine above.");
  await place(opencode, "OpenCode mine.\n");
  await chmod(claude, 0o600);
  await seedPreviewNote(home, note);
  await writeFile(claude, await readFile(claude, "utf8") + "Mine below.\n");
  const later = previewNote(TEMPLATE.replace("b51446", "c62557"), 6768);
  await seedPreviewNote(home, later);
  const text = await readFile(claude, "utf8");
  assert.ok(text.startsWith("Mine above.\n\n") && text.endsWith("Mine below.\n"));
  assert.ok(text.includes(later) && !text.includes("b51446"));
  assert.equal((await stat(claude)).mode & 0o777, 0o600);
  assert.ok((await readFile(opencode, "utf8")).startsWith("OpenCode mine.\n\n"));
  assert.ok((await readFile(opencode, "utf8")).includes(later));
});

test("a machine without a preview address loses an earlier note and gains no files", async t => {
  const home = await holderHome(t);
  await seedPreviewNote(home, null);
  assert.deepEqual(await readdir(home), []);
  await place(join(home, CLAUDE_INSTRUCTIONS), "Mine.\n");
  await seedPreviewNote(home, note);
  await seedPreviewNote(home, null);
  assert.equal((await readFile(join(home, CLAUDE_INSTRUCTIONS), "utf8")).trim(), "Mine.");
});

test("a note whose end was deleted never swallows what the person wrote after it", async t => {
  const home = await holderHome(t);
  const claude = join(home, CLAUDE_INSTRUCTIONS);
  await place(claude, "<!-- sdlc:preview-address -->\nMine.\n");
  await seedPreviewNote(home, note);
  await seedPreviewNote(home, note);
  const text = await readFile(claude, "utf8");
  assert.ok(text.includes("\nMine.\n"));
  assert.equal(text.split(note).length, 2);
});

test("a linked instructions file is written through its link", async t => {
  const home = await holderHome(t);
  await place(join(home, "dotfiles/CLAUDE.md"), "Mine.\n");
  await mkdir(join(home, ".claude"));
  await symlink(join(home, "dotfiles/CLAUDE.md"), join(home, CLAUDE_INSTRUCTIONS));
  await seedPreviewNote(home, note);
  assert.ok((await lstat(join(home, CLAUDE_INSTRUCTIONS))).isSymbolicLink());
  assert.ok((await readFile(join(home, "dotfiles/CLAUDE.md"), "utf8")).includes(note));
});
