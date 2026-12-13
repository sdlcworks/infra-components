import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const REPOSITORY = "pingdotgg/t3code";
const RELEASES_ENDPOINT = `https://api.github.com/repos/${REPOSITORY}/releases`;
export const RELEASES_API = RELEASES_ENDPOINT + "?per_page=60";
export const CHANNEL_STABLE = "stable";
export const SHA256SUMS = "SHA256SUMS";
export const PIN_SCHEMA_KEYS = ["designated", "channel", "repository", "tag", "version", "resolvedAt", "assets"];
const VERSION = /^\d+\.\d+\.\d+$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ARCHIVES = { "x86_64-linux": "x64", "aarch64-linux": "arm64" } as const;
const systems = Object.keys(ARCHIVES) as Array<keyof typeof ARCHIVES>;
const DEFAULT_OUTPUT = fileURLToPath(new URL("../t3-pin.json", import.meta.url));

type Asset = { name: string; browser_download_url: string };
type Release = { draft: boolean; prerelease: boolean; tag_name: string; assets: Asset[] };
type PinAsset = { name: string; url: string; sha256: string };
type Pin = {
  designated: true;
  channel: typeof CHANNEL_STABLE;
  repository: typeof REPOSITORY;
  tag: string;
  version: string;
  resolvedAt: string;
  assets: Record<keyof typeof ARCHIVES, PinAsset>;
};
type Options = { fetch?: typeof fetch; token?: string; now?: () => Date; version?: string };

export async function resolvePin({
  fetch: request = fetch, token, now = () => new Date(), version: requestedVersion,
}: Options = {}): Promise<Pin> {
  if (requestedVersion !== undefined && !VERSION.test(requestedVersion)) throw new Error("pin-version-invalid");
  const headers = new Headers({ accept: "application/vnd.github+json" });
  if (token) headers.set("authorization", "Bearer " + token);
  const endpoint = requestedVersion === undefined ? RELEASES_API : RELEASES_ENDPOINT + "/tags/v" + requestedVersion;
  const response = await request(endpoint, { headers, redirect: "error" });
  if (requestedVersion !== undefined && response.status === 404) throw new Error("pin-release-not-found");
  if (!response.ok) throw new Error("pin-release-fetch-failed:" + response.status);
  const result: unknown = await response.json();
  const releases = (requestedVersion === undefined ? result : [result]) as Release[];
  if (!Array.isArray(releases)) throw new Error("pin-release-list-invalid");
  const release = releases.find(item => item?.draft === false && item.prerelease === false &&
    (requestedVersion === undefined || item.tag_name === "v" + requestedVersion));
  if (!release) throw new Error("pin-release-not-found");
  const tag = release.tag_name;
  const version = typeof tag === "string" && tag.startsWith("v") ? tag.slice(1) : "";
  if (!VERSION.test(version)) throw new Error("pin-version-invalid");
  const asset = (name: string): string => {
    const url = `https://github.com/${REPOSITORY}/releases/download/${tag}/${name}`;
    if (!Array.isArray(release.assets) || !release.assets.some(item => item?.name === name && item.browser_download_url === url)) {
      throw new Error("pin-asset-missing:" + name);
    }
    return url;
  };
  const checksums = await request(asset(SHA256SUMS));
  if (!checksums.ok) throw new Error("pin-checksums-fetch-failed:" + checksums.status);
  const digests = new Map<string, string>();
  for (const line of (await checksums.text()).split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})  (\S+)$/.exec(line);
    if (!match) continue;
    const [, digest, name] = match;
    const sha256 = digest.toLowerCase();
    if (digests.has(name) && digests.get(name) !== sha256) throw new Error("pin-checksum-conflict:" + name);
    digests.set(name, sha256);
  }
  const assets = {} as Pin["assets"];
  for (const system of systems) {
    const name = `t3-${version}-linux-${ARCHIVES[system]}.tar.gz`;
    const sha256 = digests.get(name);
    if (!sha256) throw new Error("pin-asset-missing:" + name);
    assets[system] = { name, url: asset(name), sha256 };
  }
  return { designated: true, channel: CHANNEL_STABLE, repository: REPOSITORY, tag, version, resolvedAt: now().toISOString(), assets };
}

export async function run(args: string[], options: Omit<Options, "version"> = {}): Promise<void> {
  const { values } = parseArgs({ args, options: {
    channel: { type: "string", default: CHANNEL_STABLE },
    version: { type: "string" },
    check: { type: "boolean" },
    out: { type: "string", default: DEFAULT_OUTPUT },
  } });
  if (values.channel !== CHANNEL_STABLE) throw new Error("pin-channel-unsupported");
  const out = resolve(values.out);
  if (values.check) {
    const pin = JSON.parse(await readFile(out, "utf8")) as Pin;
    if (!pin || Object.keys(pin).length !== PIN_SCHEMA_KEYS.length ||
        !PIN_SCHEMA_KEYS.every(key => Object.hasOwn(pin, key)) ||
        pin.designated !== true || pin.channel !== CHANNEL_STABLE || pin.repository !== REPOSITORY ||
        typeof pin.version !== "string" || !VERSION.test(pin.version) || pin.tag !== "v" + pin.version ||
        (values.version !== undefined && values.version !== pin.version)) {
      throw new Error("pin-undesignated-or-invalid");
    }
    const current = await resolvePin({ ...options, version: pin.version });
    for (const system of systems) {
      const digest = pin.assets?.[system]?.sha256;
      if (typeof digest !== "string" || !DIGEST.test(digest) || digest !== current.assets[system].sha256) {
        throw new Error("pin-digest-mismatch:" + system);
      }
    }
    return;
  }

  const pin = await resolvePin({ ...options, version: values.version });
  const temporary = out + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(pin, null, 2) + "\n", { flag: "wx" });
    await rename(temporary, out);
  } finally {
    await rm(temporary, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2), { token: process.env.GITHUB_TOKEN }).catch(error => {
    console.error(error instanceof Error ? error.message : "pin-resolution-failed");
    process.exitCode = 1;
  });
}
