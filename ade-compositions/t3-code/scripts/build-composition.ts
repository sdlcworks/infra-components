import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

const compositionRoot = fileURLToPath(new URL("../", import.meta.url));
const name = "t3-code";
const revision = 15;
const entryPoint = "supervisor/main.ts";
const packageManifest = "composition-manifest.json";
const boundMeaning = ".sdlc-task-meaning.json";

type TreeEntry = {
  path: string;
  type: "file" | "directory";
  mode: number;
  content_sha256: string | null;
  link_target: null;
};
type TaskMetadata = {
  constraints: {
    os: "linux";
    arch: "x86-64" | "aarch64";
    cpu: number;
    memory: number;
    disk: number;
    "network-egress": "open" | "none";
    "network-ingress": "none" | "public-endpoint";
    recovery: "none" | "restartable" | "resumable";
  };
  inputs: Record<string, {
    type: "string" | "integer" | "boolean";
    required?: boolean;
    default?: string | number | boolean;
    confidential?: boolean;
  }>;
};

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function byteOrder(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/gu, character =>
    "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
}

function readRegular(path: string, info: Stats): Buffer {
  if (info.isSymbolicLink()) throw new Error("composition-symlink:" + path);
  if (!info.isFile()) throw new Error("composition-non-regular:" + path);
  if ((info.mode & 0o111) !== 0) throw new Error("composition-executable:" + path);
  const bytes = readFileSync(join(compositionRoot, path));
  if (!isUtf8(bytes)) throw new Error("composition-non-utf8:" + path);
  return bytes;
}

function readProgram(): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const path of ["flake.nix", "flake.lock", "t3-pin.json", "claude-pin.json", "opencode-pin.json"]) {
    files.set(path, readRegular(path, lstatSync(join(compositionRoot, path))));
  }

  function visit(path: string): void {
    if (path.includes("\\")) throw new Error("composition-path-invalid:" + path);
    const absolute = join(compositionRoot, path);
    const info = lstatSync(absolute);
    if (!info.isDirectory()) {
      files.set(path, readRegular(path, info));
      return;
    }
    for (const child of readdirSync(absolute, { encoding: "buffer" })) {
      if (!isUtf8(child)) throw new Error("composition-non-utf8:" + path + "/" + child.toString("hex"));
      const childName = child.toString("utf8");
      if (childName.startsWith(".") || ["node_modules", "test", "tests", "__tests__"].includes(childName) ||
          /\.(test|spec)\.[^.]+$/.test(childName)) continue;
      visit(path + "/" + childName);
    }
  }

  visit("supervisor");
  if (!files.has(entryPoint)) throw new Error("composition-entry-absent:" + entryPoint);
  return files;
}

function stageProgram(root: string, files: Map<string, Buffer>): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const directories = new Set<string>();
  for (const [path, content] of files) {
    const parent = posix.dirname(path);
    mkdirSync(join(root, parent), { recursive: true });
    writeFileSync(join(root, path), content);
    entries.push({ path, type: "file", mode: 0o644, content_sha256: sha256(content), link_target: null });
    for (let directory = parent; directory !== "."; directory = posix.dirname(directory)) {
      directories.add(directory);
    }
  }
  for (const path of directories) {
    entries.push({ path, type: "directory", mode: 0o755, content_sha256: null, link_target: null });
  }
  return entries.sort((left, right) => byteOrder(left.path, right.path));
}

function evaluate(root: string, selector: string): string {
  return execFileSync("nix", [
    "eval", "--json", "--extra-experimental-features", "nix-command flakes", "--no-update-lock-file", "--no-write-lock-file",
    "path:" + root + "#" + selector,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

function resolveMeaning(root: string) {
  const { constraints, inputs } = JSON.parse(evaluate(root, "sdlcTask")) as TaskMetadata;
  const system = { "x86-64": "x86_64-linux", aarch64: "aarch64-linux" }[constraints.arch];
  const entryLocus: unknown = JSON.parse(evaluate(root, "apps." + system + ".default.program"));
  const entry = typeof entryLocus === "string" && /^(\/nix\/store\/[^/]+)\/bin\/ade-supervisor$/.exec(entryLocus);
  if (!entry) throw new Error("composition-entry-invalid");
  return {
    constraints: {
      os: constraints.os,
      arch: constraints.arch,
      cpu_cores: constraints.cpu,
      memory_mib: constraints.memory,
      disk_gib: constraints.disk,
      egress: constraints["network-egress"],
      ingress: constraints["network-ingress"],
      confidential_inputs: Object.values(inputs).some(input => input.confidential) || undefined,
      recovery: constraints.recovery,
    },
    inputs: Object.keys(inputs).sort(byteOrder).map(name => {
      const input = inputs[name];
      return {
        name,
        type: input.type,
        required: input.required || undefined,
        default: input.default === undefined ? undefined : String(input.default),
        confidential: input.confidential || undefined,
      };
    }),
    entry_locus: entryLocus,
    closure_identity: entry[1],
    output_schema: { type: "object", additionalProperties: false },
  };
}

function capture(root: string, paths: string[], manifest: string, value: unknown): Buffer {
  writeFileSync(join(root, manifest), canonicalJson(value));
  return execFileSync("tar", [
    "--create", "--file=-", "--format=ustar", "--blocking-factor=1", "--directory", root,
    "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "--mode=a=rwX,go-w",
    "--no-recursion", "--null", "--files-from=-",
  ], {
    env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" },
    input: [...paths, manifest].sort(byteOrder).join("\0") + "\0",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function writeArchive(path: string, archive: Buffer) {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, archive, { flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function build(destination: string) {
  const files = readProgram();
  const pin = JSON.parse(files.get("t3-pin.json")!.toString("utf8")) as { designated?: boolean; version?: string } | null;
  if (pin?.designated !== true || typeof pin.version !== "string" || !/^\d+\.\d+\.\d+$/.test(pin.version)) {
    throw new Error("composition-pin-undesignated-or-invalid");
  }

  const root = mkdtempSync(join(tmpdir(), "t3-composition-"));
  try {
    const entries = stageProgram(root, files);
    const meaning = resolveMeaning(root);
    const manifest = {
      name,
      version: pin.version + "-r" + revision,
      tree_sha256: sha256(canonicalJson({ version: 1, entries })),
      entry_point: entryPoint,
    };
    const paths = entries.map(entry => entry.path);
    const platformArchive = capture(root, paths, boundMeaning, { ...meaning, ...manifest });
    const archive = gzipSync(capture(root, paths, packageManifest, manifest), { level: 9 });
    archive[9] = 255;

    mkdirSync(destination, { recursive: true });
    const platformArchivePath = join(destination, name + "-" + manifest.version + ".tar");
    const archivePath = platformArchivePath + ".gz";
    writeArchive(platformArchivePath, platformArchive);
    writeArchive(archivePath, archive);
    return {
      archive_path: archivePath,
      archive_sha256: sha256(archive),
      platform_archive_path: platformArchivePath,
      platform_archive_sha256: sha256(platformArchive),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

try {
  const { values } = parseArgs({ options: { out: { type: "string", default: "." } } });
  console.log(JSON.stringify(build(resolve(values.out))));
} catch (error) {
  console.error(error instanceof Error ? error.message : "composition-build-failed");
  process.exitCode = 1;
}
