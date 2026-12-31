import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadStockGuest } from "./load-aws-ec2";
import { keyedVolume, launchConfiguration, sha256 } from "./world";

const { awsStockCloudInitProgram, awsStockGuestProgram } = await loadStockGuest();

const node = execFileSync("sh", ["-c", "command -v node"], { encoding: "utf8" }).trim();
const memberPrefix = "task-runs/stock/scope/members/member-1";
const shapeDigest = "d".repeat(64);
const runPrefix = "task-runs/relationships/config/runs/example";
const program = "/nix/store/entry/bin/dev-machine";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const script = (body: string) => `#!${node}\nconst fs = require("fs"), path = require("path"), args = process.argv.slice(2);\nconst root = process.env.GUEST_ROOT;\nfs.appendFileSync(path.join(root, "calls"), JSON.stringify([path.basename(process.argv[1]), ...args]) + "\\n");\n${body}\n`;
const awsStandIn = script(`
const store = path.join(root, "store");
const option = (name) => args[args.indexOf(name) + 1];
if (args[0] === "s3" && args[1] === "presign") { console.log(process.env.STORE_ORIGIN + "/" + args[2].split("/").slice(3).join("/") + "?signed=" + Date.now()); process.exit(0); }
if (args[0] === "s3" && args[1] === "cp") {
  const at = args.findIndex((value) => value.startsWith("s3://"));
  fs.copyFileSync(path.join(store, args[at].split("/").slice(3).join("/")), args[at + 1]);
  process.exit(0);
}
if (args[1] === "put-object") {
  const target = path.join(store, option("--key"));
  if (args.includes("--if-none-match") && fs.existsSync(target)) process.exit(254);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(option("--body"), target);
  process.exit(0);
}
process.exit(2);`);

function guest(options: { nixFails?: boolean; refuseFirst?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ec2-stock-"));
  const workspace = join(root, "workspace");
  const bin = join(root, "bin");
  const closure = join(root, "closure");
  for (const directory of [workspace, bin, closure, join(root, "store"), join(root, "content")]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(closure, "file"), "x".repeat(4096));
  writeFileSync(join(root, "content", "flake.nix"), "{}");
  execFileSync("tar", ["-czf", join(workspace, "task.archive"), "-C", join(root, "content"), "."]);
  const install = (name: string, body: string) => { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); };
  install("aws", awsStandIn);
  install("nix", script(options.nixFails ? "process.exit(1);" : `console.log(JSON.stringify({ program: ${JSON.stringify(program)}, dependencies: ["/nix/store/dependency.drv"] }));`));
  install("nix-store", script(`if (args[0] === "--query") console.log(${JSON.stringify(closure)});`));
  install("systemctl", script(""));

  const requests: string[] = [];
  let refusals = options.refuseFirst ? 1 : 0;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/latest/api/token") return new Response("token");
    if (pathname === "/latest/meta-data/instance-id") return new Response("i-own");
    requests.push(pathname.slice(1));
    if (refusals-- > 0) return new Response("expired", { status: 403 });
    const file = join(root, "store", pathname);
    return existsSync(file) ? new Response(readFileSync(file)) : new Response("missing", { status: 404 });
  } });
  cleanups.push(() => { server.stop(true); rmSync(root, { recursive: true, force: true }); });

  const store = (key: string, document: unknown) => {
    const file = join(root, "store", key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof document === "string" ? document : JSON.stringify(document));
  };
  const stored = (key: string) => existsSync(join(root, "store", key)) ? JSON.parse(readFileSync(join(root, "store", key), "utf8")) : null;
  const configuration: any = launchConfiguration();
  configuration.guest = { ...configuration.guest, workspaceRoot: workspace, awsCliPath: join(bin, "aws") };
  writeFileSync(join(workspace, "stock.mjs"), awsStockGuestProgram(configuration));
  const origin = `http://127.0.0.1:${server.port}`;
  const start = () => {
    const child = spawn(node, [join(workspace, "stock.mjs")], { stdio: "ignore", env: {
      PATH: `${bin}:/usr/bin:/bin`, GUEST_ROOT: root, STORE_ORIGIN: origin, SDLC_INSTANCE_METADATA_ORIGIN: origin,
      SDLC_STOCK_SHAPE_DIGEST: shapeDigest, SDLC_STOCK_MEMBER_PREFIX: memberPrefix, SDLC_STOCK_FLAKE_SELECTOR: "dev-machine",
    } });
    cleanups.push(() => child.kill("SIGKILL"));
    return new Promise<number | null>((resolve) => child.once("exit", resolve));
  };
  const deliver = (instanceId = "i-own") => {
    store(`${runPrefix}/delivery.json`, { delivered: true });
    store(`${runPrefix}/guest/carriage.mjs`, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(root, "carried"))}, process.env.SDLC_DELIVERY);`);
    store(`${runPrefix}/launch-ready.json`, { instanceId, rootVolumeId: "vol-1", attachedVolumeId: null });
  };
  const claim = () => store(`${memberPrefix}/claim.json`, { version: 1, kind: "run", runId: "run-1", runPrefix, claimedAt: "2026-12-20T00:00:00.000Z" });
  const calls = (): string[][] => existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const testified = async () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const testimony = stored(`${memberPrefix}/testimony.json`);
      if (testimony) return testimony;
      await Bun.sleep(50);
    }
    throw new Error("the machine never testified");
  };
  return { root, workspace, closure, start, store, stored, deliver, claim, calls, requests, testified, carried: () => existsSync(join(root, "carried")) };
}
const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();

test("both programs are sound and name no run", () => {
  for (const attachedVolume of [{ mode: "none" }, keyedVolume]) {
    const configuration = { ...launchConfiguration(), attachedVolume } as any;
    const boot = awsStockCloudInitProgram(configuration, {
      shapePrefix: "task-runs/stock/scope/shapes/shape", memberPrefix, shapeDigest,
      archiveSha256: "a".repeat(64), runnerSha256: "b".repeat(64), guestSha256: "c".repeat(64), flakeSelector: "dev-machine",
    });
    const bootstrap = boot.match(/<<'SDLC_GUEST_BOOTSTRAP'\n([\s\S]*?)\nSDLC_GUEST_BOOTSTRAP\n/)![1]!;
    for (const shell of [boot, bootstrap]) execFileSync("bash", ["-n"], { input: shell });
    const stock = new TextDecoder().decode(awsStockGuestProgram(configuration));
    execFileSync(node, ["--check", "--input-type=module", "-"], { input: stock });
    for (const text of [boot, stock])
      for (const forbidden of ["run-1", "/runs/", "inputDocument", "accessKeyId", "secretAccessKey", "sessionToken"]) expect(text).not.toContain(forbidden);
  }
});

test("the boot script verifies its content and fetches only what it lacks", () => {
  const g = guest();
  const content = { "task/archive": readFileSync(join(g.workspace, "task.archive")), "runner/task-runner": Buffer.from("runner"), "guest/stock.mjs": Buffer.from("process.exit(0)") };
  for (const [key, bytes] of Object.entries(content)) g.store(`shape/${key}`, bytes.toString("latin1"));
  writeFileSync(join(g.root, "store/shape/task/archive"), content["task/archive"]);
  const configuration: any = launchConfiguration();
  configuration.guest = { ...configuration.guest, nodePath: node, workspaceRoot: g.workspace, awsCliPath: join(g.root, "bin/aws") };
  const bootstrap = (guestSha256: string) => awsStockCloudInitProgram(configuration, {
    shapePrefix: "shape", memberPrefix, shapeDigest, archiveSha256: sha256(content["task/archive"]), runnerSha256: sha256(content["runner/task-runner"]), guestSha256, flakeSelector: "dev-machine",
  }).match(/<<'SDLC_GUEST_BOOTSTRAP'\n([\s\S]*?)\nSDLC_GUEST_BOOTSTRAP\n/)![1]!;
  const boot = (guestSha256: string) => execFileSync("bash", ["-c", bootstrap(guestSha256)], { env: { GUEST_ROOT: g.root }, stdio: "ignore" });
  boot(sha256(content["guest/stock.mjs"]));
  expect(g.calls().map((call) => call.find((value) => value.startsWith("s3://")))).toEqual(["s3://carriage.test.invalid/shape/runner/task-runner", "s3://carriage.test.invalid/shape/guest/stock.mjs"]);
  boot(sha256(content["guest/stock.mjs"]));
  expect(g.calls()).toHaveLength(2);
  expect(() => boot("0".repeat(64))).toThrow();
});

test("the program is prepared by the runner's own law", async () => {
  const g = guest();
  g.start();
  expect(await g.testified()).toMatchObject({ version: 1, bootId, standing: "prepared", fault: null });
  const nix = g.calls().filter(([name]) => name === "nix" || name === "nix-store").map(([name, ...args]) => [name, args.at(-1), args[0]]);
  expect(nix).toEqual([
    ["nix", `${g.workspace}/prewarm#apps.${process.arch === "arm64" ? "aarch64" : "x86_64"}-linux.dev-machine.program`, "eval"],
    ["nix-store", "/nix/store/dependency.drv", "--realise"],
    ["nix-store", program, "--realise"],
    ["nix-store", program, "--query"],
  ]);
  expect(JSON.parse(readFileSync(join(g.workspace, "prepared.json"), "utf8"))).toEqual({ shapeDigest, bootId });
});

test("a machine whose program cannot be prepared never testifies prepared", async () => {
  const g = guest({ nixFails: true });
  expect(await g.start()).toBe(1);
  expect(g.stored(`${memberPrefix}/testimony.json`)).toMatchObject({ standing: "faulted", fault: "prewarm-failed" });
  expect(existsSync(join(g.workspace, "prepared.json"))).toBe(false);
});

test("a claimed machine takes only the run's own delivery", async () => {
  const g = guest();
  const ended = g.start();
  await g.testified();
  g.deliver();
  g.claim();
  expect(await ended).toBe(0);
  expect(g.carried()).toBe(true);
  expect(g.stored(`${memberPrefix}/taken.json`)).toMatchObject({ version: 1, bootId, preparedBootId: bootId });
  const asked = new Set([...g.requests, ...g.calls().flatMap((call) => call[2] === "cp" ? [call.find((value) => value.startsWith("s3://"))!.split("/").slice(3).join("/")] : [])].filter((key) => key.startsWith(runPrefix)));
  expect([...asked].sort()).toEqual(["delivery.json", "guest/carriage.mjs", "launch-ready.json"].map((key) => `${runPrefix}/${key}`));
});

test("a restarted machine neither prepares nor testifies again", async () => {
  const g = guest();
  writeFileSync(join(g.workspace, "prepared.json"), JSON.stringify({ shapeDigest, bootId: "earlier-boot" }));
  g.deliver();
  g.claim();
  expect(await g.start()).toBe(0);
  expect(g.calls().some(([name]) => name!.startsWith("nix"))).toBe(false);
  expect(g.stored(`${memberPrefix}/testimony.json`)).toBeNull();
  expect(g.stored(`${memberPrefix}/taken.json`)).toMatchObject({ bootId, preparedBootId: "earlier-boot" });
  expect(g.carried()).toBe(true);
});

test("a machine its run did not take powers off", async () => {
  const g = guest();
  g.deliver("i-another");
  g.claim();
  expect(await g.start()).toBe(0);
  expect(g.calls()).toContainEqual(["systemctl", "poweroff"]);
  expect(g.carried()).toBe(false);
});

test("an expired address is signed again", async () => {
  const g = guest({ refuseFirst: true });
  g.deliver();
  g.claim();
  expect(await g.start()).toBe(0);
  expect(g.calls().filter((call) => call[2] === "presign" && call[3]!.endsWith("claim.json"))).toHaveLength(2);
  expect(g.carried()).toBe(true);
});

test("a reaped machine runs nothing", async () => {
  const g = guest();
  g.deliver();
  g.store(`${memberPrefix}/claim.json`, { version: 1, kind: "reap", actIdentity: "reap-act", at: "2026-12-20T00:00:00.000Z" });
  expect(await g.start()).toBe(0);
  expect([...g.requests, ...g.calls().flat()].some((value) => value.includes(runPrefix))).toBe(false);
  expect(g.carried()).toBe(false);
});
