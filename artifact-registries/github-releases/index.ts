import githubDeclaration, {
  GITHUB_API_BASE_URL,
  GITHUB_RELEASE_ORIGIN_REFUSAL,
} from "../../providers/github";

import { z } from "zod";
import { createReadStream, statSync } from "node:fs";
import { request } from "node:https";
import {
  ArtifactRegistry,
  DeploymentArtifactType,
} from "@sdlcworks/components";
import * as pulumi from "@pulumi/pulumi";

const registry = new ArtifactRegistry({
  acceptedArtifactTypes: [DeploymentArtifactType.file],
  configSchema: z.object({
    /** GitHub org or user (e.g., "systemsway-qa") */
    owner: z.string(),
    /** GitHub repo name (e.g., "sdlc") */
    repo: z.string(),
  }),
  stateSchema: z.object({
    /** Persisted from config so publish() can access it */
    owner: z.string(),
    repo: z.string(),
  }),
});

registry.implement(githubDeclaration, {
  provision: async ({ config, state }) => {
    // No cloud resources needed — GitHub Releases is built into GitHub.
    // Persist config values to state so they're available during publish().
    state.owner = pulumi.output(config.owner);
    state.repo = pulumi.output(config.repo);
  },
  publish: async ({
    componentName,
    artifacts,
    version,
    tag,
    state,
    provider,
  }) => {
    if (provider.GITHUB_BASE_URL !== GITHUB_API_BASE_URL) {
      throw new Error(GITHUB_RELEASE_ORIGIN_REFUSAL);
    }
    const { owner, repo } = state;

    // Get GH_TOKEN from cloud_credentials (provider: "github")
    const ghToken = provider.GH_TOKEN;

    const tagName = `${componentName}/${tag}`;

    const headers = {
      Authorization: `Bearer ${ghToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };

    // Create the release exactly once per invocation. If a release for the tag
    // already exists (e.g. a retry), reuse it so asset uploads are idempotent
    // against prior partial runs.
    const checkRes = await fetch(
      `${GITHUB_API_BASE_URL}repos/${owner}/${repo}/releases/tags/${encodeURIComponent(
        tagName,
      )}`,
      { headers, redirect: "error" },
    );

    let release: { upload_url: string };
    if (checkRes.ok) {
      release = await checkRes.json();
      console.error(
        `GitHub Release '${tagName}' already exists, uploading assets to it`,
      );
    } else {
      const createRes = await fetch(
        `${GITHUB_API_BASE_URL}repos/${owner}/${repo}/releases`,
        {
          method: "POST",
          redirect: "error",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            tag_name: tagName,
            name: `${componentName} v${version}`,
            draft: false,
            prerelease: false,
            generate_release_notes: true,
          }),
        },
      );

      if (!createRes.ok) {
        const err = await createRes.text();
        throw new Error(
          `Failed to create GitHub Release '${tagName}': ${createRes.status} ${err}`,
        );
      }

      release = await createRes.json();
      console.error(`Created GitHub Release '${tagName}'`);
    }

    const uploadUrl = typeof release.upload_url === "string"
      ? URL.parse(release.upload_url.replace("{?name,label}", ""))
      : null;
    if (!uploadUrl || uploadUrl.protocol !== "https:" ||
        uploadUrl.origin !== "https://uploads.github.com" ||
        uploadUrl.username || uploadUrl.password) {
      throw new Error("github-release-upload-origin-unsupported");
    }

    // Upload each labelled artifact as a release asset. artifact.uri is an
    // absolute local temp file path (downloaded from S3 by the Go CLI). The
    // asset name is keyed by the build label so multi-platform releases
    // (e.g. CLI binaries) don't collide within the shared release tag.
    const uploaded: Record<string, { uri: string }> = {};
    for (const [label, artifact] of Object.entries(artifacts)) {
      const assetName = `${componentName}-${label}`;

      // node:https streams the body from disk without buffering it and
      // carries no default deadline — the runtime is node (fetch/undici's
      // 300s body timeout killed these multi-hundred-MB uploads), so the
      // upload must bypass fetch entirely.
      uploadUrl.searchParams.set("name", assetName);
      const uploadRes = await new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = request(
            {
              method: "POST",
              hostname: uploadUrl.hostname,
              path: `${uploadUrl.pathname}${uploadUrl.search}`,
              headers: {
                ...headers,
                "Content-Type": "application/octet-stream",
                "Content-Length": statSync(artifact.uri).size,
              },
            },
            (res) => {
              let body = "";
              res.on("data", (chunk) => (body += chunk));
              res.on("end", () =>
                resolve({ status: res.statusCode ?? 0, body }),
              );
            },
          );
          req.on("error", reject);
          createReadStream(artifact.uri).on("error", reject).pipe(req);
        },
      );

      if (uploadRes.status < 200 || uploadRes.status >= 300) {
        throw new Error(
          `Failed to upload release asset '${assetName}': ${uploadRes.status} ${uploadRes.body}`,
        );
      }

      const asset = JSON.parse(uploadRes.body) as {
        browser_download_url: string;
      };
      console.error(`Uploaded '${assetName}' to ${asset.browser_download_url}`);
      uploaded[label] = { uri: asset.browser_download_url };
    }

    return { artifacts: uploaded };
  },
}, ["release-publish"] as const);

export default registry;
