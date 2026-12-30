import { createHash } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import claudePin from "./claude-pin.json";
import t3Pin from "./t3-pin.json";

const PLATFORM = "aarch64-linux";
const EXECUTABLE = 0o755;

type Asset = { name: string; url: string; sha256: string };

async function fetched({ name, url, sha256 }: Asset): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${name}: ${response.status}`);
  const content = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(content).digest("hex");
  if (digest !== sha256) throw new Error(`${name}: sha256 ${digest} is not the pinned ${sha256}`);
  return content;
}

const directory = process.argv[2];
if (directory === undefined) throw new Error("usage: fetch-pins.ts <dir>");

const t3 = path.join(directory, "t3");
const bin = path.join(directory, "bin");
for (const created of [t3, bin]) await mkdir(created, { recursive: true });

const archive = path.join(directory, t3Pin.assets[PLATFORM].name);
await writeFile(archive, await fetched(t3Pin.assets[PLATFORM]));
const unpacked = Bun.spawnSync(["tar", "-xzf", archive, "-C", t3, "--strip-components=1", "--no-same-owner"], { stderr: "inherit" });
if (!unpacked.success) throw new Error(`${archive}: not unpacked`);
await rm(archive);

const claude = path.join(bin, claudePin.assets[PLATFORM].name);
await writeFile(claude, await fetched(claudePin.assets[PLATFORM]));
await chmod(claude, EXECUTABLE);
