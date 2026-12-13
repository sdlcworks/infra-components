// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SupervisorConfig } from "./config.ts";
import {
  configureAndStart, ensureInstalled, machineLabel, OPENCODE_ALLOW_ALL_RULE, privateAddress, region, renderPreviewSection,
  renderServiceEnv, runExecutable, seedFoundingThread, seedMemberHarnessDefaults, seedPreviewKnowledge, startFoundingThread,
  PREVIEW_SECTION_BEGIN, PREVIEW_SECTION_END, type Runner,
} from "./t3/service.ts";

const config = {
  adePort: 7979, t3Version: "1.2.3", binLoginctl: "/fake/loginctl", binRunuser: "/fake/runuser",
  binSystemctl: "/fake/systemctl", binT3Archive: "/fake/t3.tar.gz", binTar: "/fake/tar",
} as SupervisorConfig;
const user = { name: "devbox", home: "/home/devbox", uid: 1001 };

test("service environment preserves foreign values and replaces each supervisor-owned setting once", () => {
  assert.equal(
    renderServiceEnv("# existing\nFOREIGN=1\nT3CODE_HOST=old\nT3CODE_PORT=42\nT3CODE_HOST=older\nT3CODE_TELEMETRY_ENABLED=true\n", "10.1.2.3", 7979),
    "# existing\nFOREIGN=1\nT3CODE_HOST=10.1.2.3\nT3CODE_PORT=7979\nT3CODE_TELEMETRY_ENABLED=false\n",
  );
});

test("healthy service with a matching host remains running", async () => {
  const calls: string[][] = [];
  await configureAndStart(config, user, "10.1.2.3", {
    run: async (file, args) => {
      calls.push([file, ...args]);
      return "T3CODE_HOST=10.1.2.3\n";
    },
    fetch: async (url) => {
      assert.equal(String(url), "http://10.1.2.3:7979/.well-known/t3/environment");
      return Response.json({ environmentId: "environment" });
    },
  });
  assert(calls.some(call => call.includes("enable-linger")));
  assert(!calls.some(call => call.some(arg => ["install", "daemon-reload", "restart"].includes(arg))));
});

test("a changed managed policy restarts a healthy service so the editor loads it", async () => {
  const calls: string[][] = [];
  await configureAndStart(config, user, "10.1.2.3", {
    run: async (file, args) => {
      calls.push([file, ...args]);
      return "T3CODE_HOST=10.1.2.3\n";
    },
    fetch: async () => Response.json({ environmentId: "environment" }),
  }, true);
  assert(calls.some(call => call.includes("restart") && call.includes("t3code.service")));
});

test("pinned installation verifies the extracted executable version as the devbox user", async () => {
  const calls: string[][] = [];
  const run = async (file: string, args: string[]) => {
    calls.push([file, ...args]);
    return args.includes("--version") ? "t3 1.2.30" : "";
  };
  await assert.rejects(ensureInstalled(config, user, { run }), /t3-version-mismatch/);
  assert.equal(calls[0][0], config.binRunuser);
  assert(calls[0].includes(config.binTar));
  assert(calls[0].includes(config.binT3Archive));
  assert(calls[1].includes("/home/devbox/.local/share/sdlc/t3/versions/1.2.3/t3"));
});

test("an absent or blank founding brief leaves supervisor state and T3 untouched", async t => {
  const root = await mkdtemp(join(tmpdir(), "founding-brief-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const state = join(root, "state");
  for (const brief of [undefined, "", "  \n"]) {
    await seedFoundingThread(brief, state, async () => assert.fail("unexpected thread"));
  }
  assert.deepEqual(await readdir(root), []);
});

test("the founding brief claims the marker before starting T3 and seeds only once", async t => {
  const root = await mkdtemp(join(tmpdir(), "founding-brief-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const brief = "# Founding brief\n\n- First step\n";
  const prompts: string[] = [];
  const start = async (prompt: string) => {
    assert((await stat(join(root, "founding-thread-seeded"))).isFile());
    prompts.push(prompt);
  };
  await Promise.all([seedFoundingThread(brief, root, start), seedFoundingThread(brief, root, start)]);
  await seedFoundingThread("replacement brief", root, start);
  assert.deepEqual(prompts, [brief]);
});

test("a failed launch leaves the founding marker claimed", async t => {
  const root = await mkdtemp(join(tmpdir(), "founding-brief-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await assert.rejects(seedFoundingThread("brief", root, async () => { throw new Error("launch failed"); }), /launch failed/);
  await seedFoundingThread("brief", root, async () => assert.fail("unexpected retry"));
});

test("the supervisor creates the founding project and passes the opening prompt to the pinned T3 CLI on stdin", async () => {
  const brief = "# Founding brief\n\n--literal-markdown\n";
  const home = "/home/devbox";
  const project = home + "/.t3/projects/founding-brief";
  const t3 = home + "/.local/share/sdlc/t3/versions/1.2.3/t3";
  const prefix = ["-u", "devbox", "--", "/usr/bin/env", "-i", "HOME=" + home, "USER=devbox",
    "LOGNAME=devbox", "XDG_RUNTIME_DIR=/run/user/1001", "PATH=" + home + "/.local/bin:/usr/local/bin:/usr/bin:/bin"];
  const calls: Array<{ file: string; args: string[]; input: string | undefined }> = [];
  await startFoundingThread(config, user, async (file, args, _timeout, input) => {
    calls.push({ file, args, input });
    return "";
  }, brief);
  assert.deepEqual(calls, [
    { file: config.binRunuser, args: [...prefix, "/usr/bin/install", "-d", "-m", "0700", project], input: undefined },
    { file: config.binRunuser, args: [...prefix, t3, "project", "add", project], input: undefined },
    { file: config.binRunuser, args: [...prefix, t3, "thread", "start", project, "-"], input: brief },
  ]);
  assert.equal(await runExecutable("/usr/bin/cat", [], 8000, brief), brief);
});

const scriptRunner: Runner = async (_file, args) => {
  const start = args.indexOf("--input-type=commonjs");
  assert(start > 0);
  return execFileSync(process.execPath, args.slice(start), { encoding: "utf8" });
};

test("harness defaults land as full-permission posture in each member config", async t => {
  const home = await mkdtemp(join(tmpdir(), "harness-defaults-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const user = { name: "devbox", home, uid: process.getuid!() };
  await seedMemberHarnessDefaults(config, user, scriptRunner);
  const claude = JSON.parse(await readFile(join(home, ".claude/settings.json"), "utf8"));
  assert.deepEqual(claude, { permissions: { defaultMode: "bypassPermissions" } });
  assert.equal((await stat(join(home, ".claude/settings.json"))).mode & 0o777, 0o600);
  const opencode = JSON.parse(await readFile(join(home, ".config/opencode/opencode.json"), "utf8"));
  assert.deepEqual(opencode, { permissions: [OPENCODE_ALLOW_ALL_RULE] });
  const codex = await readFile(join(home, ".codex/config.toml"), "utf8");
  assert.match(codex, /^approval_policy = "never"\nsandbox_mode = "danger-full-access"\n/);
  const before = await readFile(join(home, ".config/opencode/opencode.json"), "utf8");
  await seedMemberHarnessDefaults(config, user, scriptRunner);
  assert.equal(await readFile(join(home, ".config/opencode/opencode.json"), "utf8"), before);
  assert.equal(await readFile(join(home, ".codex/config.toml"), "utf8"), codex);
});

test("harness defaults merge into lived-in configs without clobbering what members and sdlc wrote", async t => {
  const home = await mkdtemp(join(tmpdir(), "harness-merge-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const user = { name: "devbox", home, uid: process.getuid!() };
  await mkdir(join(home, ".config/opencode"), { recursive: true });
  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(join(home, ".codex"), { recursive: true });
  const memberRule = { action: "danger_tool", resource: "*", effect: "deny" };
  await writeFile(join(home, ".config/opencode/opencode.json"), JSON.stringify({
    theme: "dark", mcp: { sdlc: { command: "sdlc", args: ["mcp", "serve"] } }, permissions: [memberRule],
  }));
  await writeFile(join(home, ".claude/settings.json"), JSON.stringify({
    model: "opus", permissions: { allow: ["Bash(ls:*)"] },
  }));
  await writeFile(join(home, ".codex/config.toml"), 'approval_policy = "untrusted"\n\n[mcp_servers.sdlc]\ncommand = "sdlc"\n');
  await seedMemberHarnessDefaults(config, user, scriptRunner);
  const opencode = JSON.parse(await readFile(join(home, ".config/opencode/opencode.json"), "utf8"));
  assert.deepEqual(opencode, {
    theme: "dark", mcp: { sdlc: { command: "sdlc", args: ["mcp", "serve"] } },
    permissions: [memberRule, OPENCODE_ALLOW_ALL_RULE],
  });
  const claude = JSON.parse(await readFile(join(home, ".claude/settings.json"), "utf8"));
  assert.deepEqual(claude, { model: "opus", permissions: { allow: ["Bash(ls:*)"], defaultMode: "bypassPermissions" } });
  const codex = await readFile(join(home, ".codex/config.toml"), "utf8");
  assert.equal(codex,
    'sandbox_mode = "danger-full-access"\napproval_policy = "untrusted"\n\n[mcp_servers.sdlc]\ncommand = "sdlc"\n');
  const settled = await readFile(join(home, ".config/opencode/opencode.json"), "utf8");
  await seedMemberHarnessDefaults(config, user, scriptRunner);
  assert.equal(await readFile(join(home, ".config/opencode/opencode.json"), "utf8"), settled);
});

test("a malformed config refuses its own seed, leaves the file alone and never blocks the others", async t => {
  const home = await mkdtemp(join(tmpdir(), "harness-malformed-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const user = { name: "devbox", home, uid: process.getuid!() };
  await mkdir(join(home, ".config/opencode"), { recursive: true });
  await writeFile(join(home, ".config/opencode/opencode.json"), "not json");
  await assert.rejects(seedMemberHarnessDefaults(config, user, scriptRunner), /harness-defaults-incomplete/);
  assert.equal(await readFile(join(home, ".config/opencode/opencode.json"), "utf8"), "not json");
  assert.deepEqual(JSON.parse(await readFile(join(home, ".claude/settings.json"), "utf8")),
    { permissions: { defaultMode: "bypassPermissions" } });
  assert.match(await readFile(join(home, ".codex/config.toml"), "utf8"), /approval_policy = "never"/);
});

test("preview knowledge lands in each agent instruction file under the machine's own label", async t => {
  const home = await mkdtemp(join(tmpdir(), "preview-knowledge-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const user = { name: "devbox", home, uid: process.getuid!() };
  const seeded = { ...config, machineKey: "machine", machineDomain: "m.qa.sdlc.works" } as SupervisorConfig;
  await seedPreviewKnowledge(seeded, user, scriptRunner);
  const label = machineLabel("machine");
  assert.match(label, /^m-[a-z2-7]{18}$/);
  for (const path of [".claude/CLAUDE.md", ".config/opencode/AGENTS.md", ".codex/AGENTS.md"]) {
    const text = await readFile(join(home, path), "utf8");
    assert(text.includes(PREVIEW_SECTION_BEGIN) && text.includes(PREVIEW_SECTION_END));
    assert(text.includes("https://3000-" + label + ".m.qa.sdlc.works"));
    assert(text.includes("https://<port>-" + label + ".m.qa.sdlc.works"));
    assert.equal((await stat(join(home, path))).mode & 0o777, 0o644);
  }
});

test("the preview section replaces itself on re-seed and keeps the member's own notes", async t => {
  const home = await mkdtemp(join(tmpdir(), "preview-reseed-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const user = { name: "devbox", home, uid: process.getuid!() };
  await mkdir(join(home, ".claude"), { recursive: true });
  const notes = "# My machine\n\nmember notes stay\n";
  await writeFile(join(home, ".claude/CLAUDE.md"),
    notes + "\n" + PREVIEW_SECTION_BEGIN + "\nstale section\n" + PREVIEW_SECTION_END + "\n\n## After\n\nkept too\n");
  const seeded = { ...config, machineKey: "machine", machineDomain: "m.qa.sdlc.works" } as SupervisorConfig;
  await seedPreviewKnowledge(seeded, user, scriptRunner);
  const text = await readFile(join(home, ".claude/CLAUDE.md"), "utf8");
  assert(text.startsWith(notes));
  assert(text.includes("## After\n\nkept too\n"));
  assert(!text.includes("stale section"));
  assert(text.includes(renderPreviewSection(machineLabel("machine"), "m.qa.sdlc.works")));
  const settled = text;
  await seedPreviewKnowledge(seeded, user, scriptRunner);
  assert.equal(await readFile(join(home, ".claude/CLAUDE.md"), "utf8"), settled);
  assert.equal((text.match(/## Preview addresses/g) ?? []).length, 1);
});

test("IMDSv2 obtains a token for each metadata read and rejects non-IPv4 addresses", async () => {
  const calls: string[] = [];
  const imds: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    assert.equal(init?.redirect, "error");
    if (path === "/latest/api/token") {
      assert.equal(init?.method, "PUT");
      assert.equal(new Headers(init?.headers).get("x-aws-ec2-metadata-token-ttl-seconds"), "60");
      return new Response("metadata-token");
    }
    assert.equal(new Headers(init?.headers).get("x-aws-ec2-metadata-token"), "metadata-token");
    return new Response(path.endsWith("region") ? "eu-west-2" : "10.0.0.2\n");
  };
  assert.equal(await privateAddress(imds), "10.0.0.2");
  assert.equal(await region(imds), "eu-west-2");
  assert.deepEqual(calls, [
    "/latest/api/token", "/latest/meta-data/local-ipv4", "/latest/api/token", "/latest/meta-data/placement/region",
  ]);
  await assert.rejects(privateAddress(async () => new Response("::1")));
});
