// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolvePin, run } from "./resolve-t3-pin.ts";

const version = "0.1.13";
const archive = (arch: string) => `t3-${version}-linux-${arch}.tar.gz`;
const hash = "1".repeat(64);
const sums = `${hash}  ${archive("x64")}\n${"2".repeat(64)}  ${archive("arm64")}\n`;
const base = `https://github.com/pingdotgg/t3code/releases/download/v${version}/`;

function fixture(checksums = sums, listed = true): typeof fetch {
  const stable = {
    tag_name: `v${version}`, draft: false, prerelease: false,
    assets: [archive("x64"), archive("arm64"), "SHA256SUMS"].map(name => ({
      name, browser_download_url: base + name, digest: "sha256:" + "0".repeat(64),
    })),
  };
  return async (url, init) => {
    if (String(url).startsWith("https://api.github.com/")) {
      if (String(url).endsWith("/tags/v" + version)) return Response.json(stable);
      return Response.json([
        { tag_name: "v0.1.16", draft: false, prerelease: true },
        { tag_name: "v0.1.15", draft: true, prerelease: false },
        ...(listed ? [stable] : []),
      ]);
    }
    assert.equal(url, base + "SHA256SUMS");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    return new Response(checksums);
  };
}

test("selects the first stable release and uses only the published checksums", async () => {
  const pin = await resolvePin({ fetch: fixture(), token: "fixture-token", now: () => new Date(0) });
  assert.deepEqual(pin, {
    designated: true, channel: "stable", repository: "pingdotgg/t3code",
    version, tag: "v" + version, resolvedAt: "1970-01-01T00:00:00.000Z",
    assets: {
      "x86_64-linux": { name: archive("x64"), url: base + archive("x64"), sha256: hash },
      "aarch64-linux": { name: archive("arm64"), url: base + archive("arm64"), sha256: "2".repeat(64) },
    },
  });
});

test("refuses a release checksum file missing a required archive", async () => {
  await assert.rejects(resolvePin({ fetch: fixture(sums.split("\n")[0]) }), {
    message: "pin-asset-missing:" + archive("arm64"),
  });
});

test("checks a written exact pin and detects a changed digest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-pin-test-"));
  try {
    const out = join(dir, "pin.json");
    await run(["--version", version, "--out", out], { fetch: fixture(sums, false) });
    const before = await readFile(out, "utf8");
    await run(["--check", "--out", out], { fetch: fixture(sums, false) });
    await assert.rejects(run(["--check", "--out", out], { fetch: fixture(sums.replace(hash, "3".repeat(64))) }), {
      message: "pin-digest-mismatch:x86_64-linux",
    });
    assert.equal(await readFile(out, "utf8"), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
