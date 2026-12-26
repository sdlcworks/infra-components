import { afterEach, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { RequestOptions } from "node:https";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import "../pulumi-cloud-mocks";

const token = "synthetic-release-token";
const apiOrigin = "https://api.github.com/";
const assetUri = "https://github.com/owner/repo/releases/download/tool/v1/tool-linux";
const uploadPath = "/repos/owner/repo/releases/42/assets";
const originalFetch = globalThis.fetch;
const uploadCalls: RequestOptions[] = [];
let uploadStatus = 201;

mock.module("node:https", () => ({
  request: (options: RequestOptions, respond: (response: EventEmitter) => void) => {
    uploadCalls.push(options);
    const body: Buffer[] = [];
    return new Writable({
      write(chunk: Buffer, _encoding, callback) {
        body.push(chunk);
        callback();
      },
      final(callback) {
        if (Buffer.concat(body).length !== options.headers?.["Content-Length"]) {
          callback(new Error("upload body length mismatch"));
          return;
        }
        const response = Object.assign(new EventEmitter(), { statusCode: uploadStatus });
        respond(response);
        response.emit("data", JSON.stringify({ browser_download_url: assetUri }));
        response.emit("end");
        callback();
      },
    });
  },
}));

afterEach(() => {
  globalThis.fetch = originalFetch;
  uploadCalls.length = 0;
  uploadStatus = 201;
});

async function context(baseUrl = apiOrigin) {
  const { DeploymentArtifactType } = await import("@sdlcworks/components");
  return {
    componentName: "tool",
    artifacts: { linux: {
      uri: fileURLToPath(import.meta.url),
      type: DeploymentArtifactType.file,
      publishConfig: {},
    } },
    version: "1.0.0",
    tag: "v1",
    state: { owner: "owner", repo: "repo" },
    provider: { GH_TOKEN: token, GITHUB_BASE_URL: baseUrl, GITHUB_TOKEN_SCOPES: [] },
  };
}

async function publisher() {
  const { default: registry } = await import("../../artifact-registries/github-releases");
  const publish = registry.getPublish("github");
  if (!publish) throw new Error("missing GitHub publisher");
  return publish;
}

for (const releaseExists of [false, true]) {
  test(`publishes through the registry when the release exists: ${releaseExists}`, async () => {
    const calls: string[] = [];
    const release = { upload_url: `https://uploads.github.com${uploadPath}{?name,label}` };
    globalThis.fetch = (async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
      if (init?.method === "POST") {
        expect(JSON.parse(String(init.body)).tag_name).toBe("tool/v1");
      }
      return releaseExists || init?.method === "POST"
        ? Response.json(release)
        : new Response(null, { status: 404 });
    }) as typeof fetch;
    expect(await (await publisher())(await context())).toEqual({
      artifacts: { linux: { uri: assetUri } },
    });
    expect(calls).toEqual([
      `GET ${apiOrigin}repos/owner/repo/releases/tags/tool%2Fv1`,
      ...(releaseExists ? [] : [`POST ${apiOrigin}repos/owner/repo/releases`]),
    ]);
    expect(uploadCalls).toEqual([expect.objectContaining({
      method: "POST",
      hostname: "uploads.github.com",
      path: `${uploadPath}?name=tool-linux`,
      headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
    })]);
  });
}

test("refuses enterprise release publication before any request", async () => {
  const fetch = mock(() => Promise.reject(new Error("unexpected request")));
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  const { default: declaration } = await import("../../providers/github");
  const enterprise = await context("https://enterprise.example/api/v3/");
  expect(await declaration.validateCapability("release-publish", enterprise.provider)).toEqual({
    outcome: "refused", reason: "github-release-publish-origin-unsupported",
  });
  await expect((await publisher())(enterprise)).rejects.toThrow("github-release-publish-origin-unsupported");
  expect(fetch).not.toHaveBeenCalled();
  expect(uploadCalls).toEqual([]);
});

test.each([
  "https://uploads.github.com.example.test/assets",
  "http://uploads.github.com/assets",
  "https://uploads.github.com:444/assets",
  "https://user@uploads.github.com/assets",
])("refuses an incompatible upload destination %s", async (uploadUrl) => {
  globalThis.fetch = (async () => Response.json({ upload_url: uploadUrl })) as unknown as typeof fetch;
  await expect((await publisher())(await context())).rejects.toThrow("github-release-upload-origin-unsupported");
  expect(uploadCalls).toEqual([]);
});

test("does not follow upload redirects", async () => {
  uploadStatus = 307;
  globalThis.fetch = (async () => Response.json({
    upload_url: `https://uploads.github.com${uploadPath}{?name,label}`,
  })) as unknown as typeof fetch;
  await expect((await publisher())(await context())).rejects.toThrow("307");
  expect(uploadCalls).toHaveLength(1);
});

for (const redirectedMethod of ["GET", "POST"]) {
  test(`refuses a redirect during the release ${redirectedMethod}`, async () => {
    const methods: string[] = [];
    globalThis.fetch = (async (_url, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method !== redirectedMethod) return new Response(null, { status: 404 });
      expect(init?.redirect).toBe("error");
      throw new TypeError("unexpected redirect");
    }) as typeof fetch;
    await expect((await publisher())(await context())).rejects.toThrow("unexpected redirect");
    expect(methods).toEqual(redirectedMethod === "GET" ? ["GET"] : ["GET", "POST"]);
    expect(uploadCalls).toEqual([]);
  });
}
