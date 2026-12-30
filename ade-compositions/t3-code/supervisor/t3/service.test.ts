// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { privateAddress, runExecutable, seatToolPaths, servingAddress, t3Environment, T3Server } from "./service.ts";

test("T3 serves on every interface of the private port with telemetry off and the provider key in its environment", () => {
  assert.deepEqual(t3Environment("/holder", 6768, { OPENROUTER_API_KEY: "sk" }, []), {
    OPENROUTER_API_KEY: "sk", HOME: "/holder", PATH: "/holder/.local/bin:/usr/local/bin:/usr/bin:/bin",
    SDLC_CONFIG_CREDENTIAL_STORE: "file",
    T3CODE_HOME: "/holder/.t3", T3CODE_HOST: "0.0.0.0", T3CODE_PORT: "6768", T3CODE_TELEMETRY_ENABLED: "false",
    OPENCODE_DB: "/holder/.local/share/opencode/opencode.db",
  });
});

test("a seat's shells find the platform CLI after the holder's and host's own tools", () => {
  const env = t3Environment("/holder", 6768, {}, ["/nix/store/x-sdlc/bin", "/nix/store/y-git/bin"]);
  assert.equal(env.PATH, "/holder/.local/bin:/usr/local/bin:/usr/bin:/bin:/nix/store/x-sdlc/bin:/nix/store/y-git/bin");
  assert.equal(env.SDLC_CONFIG_CREDENTIAL_STORE, "file");
  assert.equal(env.HOME, "/holder");
});

test("a seat's tools are the CLI's directory and the first one holding an executable git", async t => {
  const root = await mkdtemp(join(tmpdir(), "seat-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [bare, inert, holding, later] = ["bare", "inert", "holding", "later"].map(name => join(root, name)) as [string, string, string, string];
  for (const directory of [bare, inert, holding, later]) await mkdir(directory);
  await writeFile(join(inert, "git"), "", { mode: 0o644 });
  await writeFile(join(holding, "git"), "", { mode: 0o755 });
  await writeFile(join(later, "git"), "", { mode: 0o755 });
  assert.deepEqual(await seatToolPaths("/opt/sdlc/bin/sdlc", [bare, inert, holding, later].join(":")), ["/opt/sdlc/bin", holding]);
  assert.deepEqual(await seatToolPaths(join(holding, "sdlc"), holding), [holding]);
  assert.deepEqual(await seatToolPaths("/opt/sdlc/bin/sdlc", bare), ["/opt/sdlc/bin"]);
  assert.deepEqual(await seatToolPaths("/opt/sdlc/bin/sdlc", undefined), ["/opt/sdlc/bin"]);
});

test("T3 runs as a child serving in the foreground and is stopped by signal", async () => {
  const signals: string[] = [];
  const spawned: Array<[string, string[]]> = [];
  const server = new T3Server("/holder/t3", (file, args) => {
    spawned.push([file, args]);
    const child = new EventEmitter() as ChildProcess;
    child.kill = (signal?: NodeJS.Signals | number) => { signals.push(String(signal)); child.emit("exit", 0); return true; };
    return child;
  });
  server.start({});
  server.start({});
  assert.deepEqual(spawned, [["/holder/t3", ["serve"]]]);
  assert.equal(server.running(), true);
  await server.stop(1000);
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(server.running(), false);
});

const request = (address: string): typeof fetch => (async (url: string | URL | Request, init?: RequestInit) => {
  if (String(url).endsWith("/api/token")) {
    assert.equal(init?.method, "PUT");
    return new Response("token");
  }
  assert.equal((init?.headers as Record<string, string>)["X-aws-ec2-metadata-token"], "token");
  return new Response(address);
}) as typeof fetch;

test("the private address is read through IMDSv2 and refused when malformed", async () => {
  assert.equal(await privateAddress(request("10.0.0.5")), "10.0.0.5");
  await assert.rejects(privateAddress(request("0.0.0.0")), /imds-address-malformed/);
  await assert.rejects(privateAddress((async () => { throw new Error("unreachable"); }) as typeof fetch), /unreachable/);
});

test("a grounded serving address is used without consulting IMDS", async () => {
  const refuse = (async () => { throw new Error("imds-consulted"); }) as typeof fetch;
  const serving = { scheme: "https" as const, host: "6768-sbx1.e2b.app", port: 443 };
  assert.deepEqual(await servingAddress({ serving, adePort: 6768 }, refuse), serving);
  assert.deepEqual(await servingAddress({ serving: null, adePort: 6768 }, request("10.0.0.5")), { scheme: "http", host: "10.0.0.5", port: 6768 });
});

test("a stopping resident is not held open by a command it runs", async () => {
  const controller = new AbortController();
  const running = runExecutable(process.execPath, ["-e", "setTimeout(()=>{},60000)"], {}, 60_000, controller.signal);
  const abortedAt = Date.now();
  controller.abort();
  await assert.rejects(running, /supervisor-executable-failed/);
  assert.ok(Date.now() - abortedAt < 1000);
});
