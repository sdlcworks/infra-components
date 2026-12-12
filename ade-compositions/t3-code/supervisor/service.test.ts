// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SupervisorConfig } from "./config.ts";
import { BROWSER_HOST_PACKAGES, configureAndStart, ensureInstalled, prepareBrowserHost, privateAddress, region, renderServiceEnv, runExecutable, seedFoundingThread, startFoundingThread } from "./t3/service.ts";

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

test("the browser host is prepared as root with its libraries, then T3's own setup", async () => {
  const calls: string[][] = [];
  let failures = 1;
  await prepareBrowserHost(config, user, async (file, args) => {
    calls.push([file, ...args]);
    if (file === process.execPath && failures-- > 0) throw new Error("dpkg-locked");
    return "";
  }, 3, 0);
  assert.equal(calls.length, 3);
  assert.equal(calls[0]![0], process.execPath);
  assert.deepEqual(JSON.parse(calls[1]!.at(-1)!), BROWSER_HOST_PACKAGES);
  assert.ok(!calls.some(call => call.includes("/fake/runuser")));
  assert.deepEqual(calls[2], ["/home/devbox/.local/share/sdlc/t3/versions/1.2.3/t3", "browser", "setup", "--base-dir", "/home/devbox/.t3"]);
});

test("the browser host installer only installs what is missing, choosing the names apt offers", async () => {
  const root = await mkdtemp(join(tmpdir(), "browser-host-"));
  try {
    const { writeFile, chmod, readFile } = await import("node:fs/promises");
    const log = join(root, "log");
    for (const [name, body] of Object.entries({
      "dpkg-query": `echo "$@" >> ${log}; case "$3" in libnss3|fontconfig) printf "install ok installed";; esac`,
      "apt-cache": `echo apt-cache "$@" >> ${log}; case "$2" in *t64) exit 100;; esac; echo "Package: $2"`,
      "apt-get": `echo apt-get "$@" >> ${log}`,
    })) {
      await writeFile(join(root, name), "#!/bin/sh\n" + body + "\n");
      await chmod(join(root, name), 0o755);
    }
    const { execFileSync } = await import("node:child_process");
    let script = "";
    await prepareBrowserHost(config, user, async (file, args) => {
      if (file === process.execPath) script = args[2]!;
      return "";
    });
    execFileSync(process.execPath, ["--input-type=commonjs", "-e", script.replace('PATH: "/usr/local/sbin', `PATH: "${root}:/usr/local/sbin`), "--", JSON.stringify(BROWSER_HOST_PACKAGES)]);
    const lines = (await readFile(log, "utf8")).trim().split("\n");
    const install = lines.find(line => line.startsWith("apt-get install"))!;
    assert.ok(lines.includes("apt-get update"));
    assert.ok(!install.includes(" libnss3") && !install.includes(" fontconfig"));
    assert.ok(install.includes(" libglib2.0-0 ") && install.includes(" libasound2 ") && install.endsWith(" fonts-liberation"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
