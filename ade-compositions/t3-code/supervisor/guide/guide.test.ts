// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { previewNote } from "../t3/preview.ts";
import {
  CLAUDE_INSTRUCTIONS, CODEX_INSTRUCTIONS, GUIDE_SKILL, machineNote, OPENCODE_INSTRUCTIONS, seedGuide,
} from "./guide.ts";

const START = "<!-- sdlc:preview-address -->";
const END = "<!-- /sdlc:preview-address -->";
const preview = previewNote("https://edge.dev0.sdlc.works", 6768);
const note = machineNote(preview);
const shipped = await readFile(new URL("./SKILL.md", import.meta.url), "utf8");

async function holderHome(t: TestContext): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "guide-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function place(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

test("the note gives the boundaries and the skill file, then how to show a running server", () => {
  assert.ok(note.startsWith("## Working on the SDLC platform\n"));
  assert.ok(note.includes(`\`~/${GUIDE_SKILL}\``));
  assert.ok(note.endsWith(`asks you to.\n\n${preview}`));
});

test("finishing work means pushing it, to the environment's own branch and never by force", () => {
  const read = (text: string) => text.replace(/\s+/g, " ");
  assert.ok(read(note).includes("Finishing includes pushing."));
  assert.ok(read(note).includes("commit it and run `git push` in each repository you changed, before you say it is done."));
  assert.ok(read(note).includes("Never push another branch, and never force."));
  assert.ok(shipped.indexOf("## When you finish work") > 0);
  assert.ok(shipped.indexOf("## When you finish work") < shipped.indexOf("## Send work upstream"));
  for (const text of [note, shipped]) {
    assert.doesNotMatch(text, /git push (?:origin|-)/);
    assert.doesNotMatch(text, /--force|push -f\b/);
  }
});

test("the shipped skill is one Claude discovers and never sends an agent to a provider", () => {
  assert.ok(shipped.startsWith("---\nname: sdlc\n"));
  assert.ok(!shipped.includes("gh pr"));
  assert.ok(!shipped.includes("api.github.com"));
  assert.ok(!shipped.replace(/\s+/g, " ").includes("If that section is missing"));
});

test("a fresh home gains the skill and both notes, once, and leaves OpenCode reading Claude's file", async t => {
  const home = await holderHome(t);
  const files = [GUIDE_SKILL, CLAUDE_INSTRUCTIONS, CODEX_INSTRUCTIONS].map(file => join(home, file));
  const inodes = () => Promise.all(files.map(async file => (await stat(file)).ino));
  await seedGuide(home, preview);
  assert.equal(await readFile(join(home, GUIDE_SKILL), "utf8"), shipped);
  assert.equal(await readFile(join(home, CLAUDE_INSTRUCTIONS), "utf8"), `${START}\n${note}${END}\n`);
  assert.equal(await readFile(join(home, CODEX_INSTRUCTIONS), "utf8"), `${START}\n${note}${END}\n`);
  await assert.rejects(access(join(home, OPENCODE_INSTRUCTIONS)));
  const before = await inodes();
  await seedGuide(home, preview);
  assert.deepEqual(await inodes(), before);
  assert.deepEqual((await readdir(join(home, ".claude"))).sort(), ["CLAUDE.md", "skills"]);
  assert.deepEqual(await readdir(join(home, ".claude/skills/sdlc")), ["SKILL.md"]);
});

test("an earlier preview-only note becomes the one guide note, with the person's text around it intact", async t => {
  const home = await holderHome(t);
  const claude = join(home, CLAUDE_INSTRUCTIONS);
  await place(claude, `Mine above.\n\n${START}\n${preview}${END}\nMine below.\n`);
  await seedGuide(home, preview);
  assert.equal(await readFile(claude, "utf8"), `Mine above.\n\n${START}\n${note}${END}\nMine below.\n`);
});

test("a changed skill file is restored and the person's other skills are untouched", async t => {
  const home = await holderHome(t);
  const mine = join(home, ".claude/skills/mine/SKILL.md");
  const beside = join(home, ".claude/skills/sdlc/notes.md");
  await place(join(home, GUIDE_SKILL), "changed\n");
  await place(mine, "Mine.\n");
  await place(beside, "Beside.\n");
  await seedGuide(home, preview);
  assert.equal(await readFile(join(home, GUIDE_SKILL), "utf8"), shipped);
  assert.equal(await readFile(mine, "utf8"), "Mine.\n");
  assert.equal(await readFile(beside, "utf8"), "Beside.\n");
});

test("the person's own instructions survive, and the note replaces an address an earlier run wrote", async t => {
  const home = await holderHome(t);
  const claude = join(home, CLAUDE_INSTRUCTIONS);
  const opencode = join(home, OPENCODE_INSTRUCTIONS);
  const earlier = "A server is reached at `https://{port}-b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works`,\n"
    + "which opens only for this machine's owner, signed in.\n";
  await place(claude, `Mine above.\n\n${START}\n${earlier}${END}\nMine below.\n`);
  await place(opencode, "OpenCode mine.\n");
  await chmod(claude, 0o600);
  await seedGuide(home, preview);
  const text = await readFile(claude, "utf8");
  assert.equal(text, `Mine above.\n\n${START}\n${note}${END}\nMine below.\n`);
  assert.ok(!text.includes("b51446") && !text.includes("signed in"));
  assert.equal((await stat(claude)).mode & 0o777, 0o600);
  assert.ok((await readFile(opencode, "utf8")).startsWith("OpenCode mine.\n\n"));
  assert.ok((await readFile(opencode, "utf8")).includes(note));
});

test("a note whose end was deleted never swallows what the person wrote after it", async t => {
  const home = await holderHome(t);
  const claude = join(home, CLAUDE_INSTRUCTIONS);
  await place(claude, `${START}\nMine.\n`);
  await seedGuide(home, preview);
  await seedGuide(home, preview);
  const text = await readFile(claude, "utf8");
  assert.ok(text.includes("\nMine.\n"));
  assert.equal(text.split(note).length, 2);
});

test("a linked instructions file is written through its link", async t => {
  const home = await holderHome(t);
  await place(join(home, "dotfiles/CLAUDE.md"), "Mine.\n");
  await mkdir(join(home, ".claude"));
  await symlink(join(home, "dotfiles/CLAUDE.md"), join(home, CLAUDE_INSTRUCTIONS));
  await seedGuide(home, preview);
  assert.ok((await lstat(join(home, CLAUDE_INSTRUCTIONS))).isSymbolicLink());
  assert.ok((await readFile(join(home, "dotfiles/CLAUDE.md"), "utf8")).includes(note));
});
