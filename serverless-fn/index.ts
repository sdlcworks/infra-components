import * as https from "node:https";
import * as dns from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import { createHash } from "crypto";
import { readFileSync, readdirSync, statSync, mkdtempSync, existsSync } from "fs";
import { execFileSync } from "child_process";
import { join, relative, extname } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";

import {
  InfraComponent,
  connectionHandler,
  DeploymentArtifactType,
} from "@sdlcworks/components";

import * as gcp from "@pulumi/gcp";
import * as cloudflare from "@pulumi/cloudflare";
import * as pulumi from "@pulumi/pulumi";

import {
  ServiceAccountCI,
  InternalServiceCI,
  BackendServiceCI,
  ServiceBindingCI,
  CloudRunServiceHTTPCI,
  CloudRunJobHTTPCI,
  HTTPPublicCI,
  R2BucketCI,
  PublicCI,
  PostgresCI,
} from "../_internal/interfaces";

import gcloudDeclaration from "../providers/gcloud";
import cloudflareDeclaration from "../providers/cloudflare";
import {
  mintGcpAccessToken,
  waitForCloudRunOperation,
} from "../_internal/gcp-helpers";


const DEFAULT_WORKER_SCRIPT = `export default {
  async fetch(request, env, ctx) {
    return new Response('Hello from Cloudflare Worker!\\n\\nThis is a placeholder script deployed without a build artifact.\\n\\nTo deploy your own code, provide a bundled JavaScript file as a build artifact.', {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
      },
    });
  },
};`;

function artifactFilePath(uri: string): string {
  return uri.startsWith("file://") ? fileURLToPath(uri) : uri;
}


const DEFAULT_CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

function cloudflareApiBase(credentials: Record<string, unknown>): string {
  const base = credentials.CLOUDFLARE_API_BASE;
  return typeof base === "string" && base.length > 0
    ? base.replace(/\/+$/, "")
    : DEFAULT_CLOUDFLARE_API_BASE;
}
const ASSETS_BINDING_NAME = "ASSETS";
const WORKER_MAIN_MODULE = "index.js";
const WORKER_ASSETS_WORKER_DIR = "worker";
const WORKER_ASSETS_ASSETS_DIR = "assets";
const WORKER_ASSETS_COMPATIBILITY_FLOOR = "2024-09-23";
const NODEJS_COMPAT_FLAG = "nodejs_compat";
const DEFAULT_COMPATIBILITY_DATE = "2024-01-01";
const DEFAULT_HTML_HANDLING = "auto-trailing-slash";
const STATIC_SITE_NOT_FOUND_HANDLING = "404-page";
const WORKER_ASSETS_NOT_FOUND_HANDLING = "none";
// Release PUTs the deployed script tuple out of band; Pulumi only bootstraps it.
const RELEASE_OWNED_SCRIPT_INPUTS = [
  "content",
  "contentFile",
  "contentSha256",
  "mainModule",
  "assets",
  "bindings",
  "compatibilityDate",
  "compatibilityFlags",
] as const;
const ESM_MODULE_CONTENT_TYPE = "application/javascript+module";
const SECRET_TEXT_BINDING = "secret_text";

const ASSET_MODES = ["script", "static-site", "worker-assets"] as const;
type AssetMode = (typeof ASSET_MODES)[number];

const WORKER_MODULE_CONTENT_TYPES: Record<string, string> = {
  js: ESM_MODULE_CONTENT_TYPE,
  mjs: ESM_MODULE_CONTENT_TYPE,
  cjs: "application/javascript",
  wasm: "application/wasm",
  map: "application/source-map",
  txt: "text/plain",
  html: "text/plain",
  sql: "text/plain",
};

const STATIC_SITE_WORKER_SCRIPT = `export default {
  async fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
};`;

const ASSET_MIME_TYPES: Record<string, string> = {
  html: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  json: "application/json",
  xml: "application/xml",
  txt: "text/plain",
  md: "text/markdown",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  pdf: "application/pdf",
  wasm: "application/wasm",
  map: "application/json",
};

function assetMime(filePath: string): string {
  const ext = extname(filePath).slice(1).toLowerCase();
  return ASSET_MIME_TYPES[ext] ?? "application/octet-stream";
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root)) {
    const full = join(root, entry);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function assetManifestHash(content: Buffer, filePath: string): string {
  const ext = extname(filePath).slice(1);
  return createHash("sha256")
    .update(content.toString("base64") + ext)
    .digest("hex")
    .slice(0, 32);
}

interface ScriptSettings {
  compatibility_date: string;
  compatibility_flags: string[];
  bindings: Record<string, unknown>[];
  assets?: { html_handling?: string; not_found_handling?: string };
  secret_refs?: { name: string; secret_name: string }[];
}

interface WorkerModule {
  name: string;
  content: Buffer | string;
  contentType: string;
}

const RELEASE_WITNESS_PATH = "/.well-known/sdlc-release";
const RELEASE_WITNESS_VERSION = 1;
const RELEASE_WITNESS_MODULE = "__sdlc_release_witness.js";
const PROOF_TIMEOUT_MS = 5_000;
const PROOF_ATTEMPTS = 30;
const PROOF_RETRY_MS = 2_000;
const PROOF_MAX_BYTES = 4_096;
const PROOF_REFUSAL = "public-release-proof-refused";
const ROUTE_REFUSAL = "public-release-route-conflict";

const PublicReleaseProofSchema = z.object({
  url: z.string(),
  route: z.object({ zoneId: z.string().regex(/^[a-zA-Z0-9_-]+$/), pattern: z.string() }),
});
type PublicReleaseProof = z.infer<typeof PublicReleaseProofSchema>;
type ReleaseWitness = { version: number; release_identity: string; digest: string };

function proofOrigin(proof: PublicReleaseProof): URL {
  const url = new URL(proof.url);
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
    url.search || url.hash || url.pathname !== "/" ||
    (proof.url !== url.origin && proof.url !== url.origin + "/") ||
    !url.hostname.includes(".") || url.hostname.endsWith(".") ||
    /(^|\.)(localhost|local|internal|test|invalid)$/.test(url.hostname) ||
    isIP(url.hostname.replace(/^\[|\]$/g, "")) || proof.route.pattern !== `${url.hostname}/*`) {
    throw new Error(`${PROOF_REFUSAL}: expected exact public HTTPS origin and matching route`);
  }
  return url;
}

function releaseWitness(path: string, digest: string | undefined, release: string | undefined): ReleaseWitness {
  const parts = /^(?:(md5|sha256):)?([a-f0-9]+)$/i.exec(digest ?? "");
  const canonical = parts?.[2]?.toLowerCase() ?? "";
  const algorithm = parts?.[1]?.toLowerCase() ?? (canonical.length === 32 ? "md5" : "sha256");
  const size = algorithm === "md5" ? 32 : 64;
  if (!release?.trim() || !parts || canonical.length !== size) {
    throw new Error(`${PROOF_REFUSAL}: admitted MD5 or SHA-256 digest and release identity required`);
  }
  if (createHash(algorithm).update(readFileSync(path)).digest("hex") !== canonical) {
    throw new Error(`${PROOF_REFUSAL}: artifact-digest-mismatch`);
  }
  return { version: RELEASE_WITNESS_VERSION, release_identity: release, digest: `${algorithm}:${canonical}` };
}

function witnessModules(modules: WorkerModule[], witness?: ReleaseWitness): WorkerModule[] {
  if (!witness) return modules;
  if (modules.some((module) => module.name === RELEASE_WITNESS_MODULE)) {
    throw new Error(`${PROOF_REFUSAL}: reserved witness module already present`);
  }
  const content = `import original from './${WORKER_MAIN_MODULE}';
export * from './${WORKER_MAIN_MODULE}';
const witness = ${JSON.stringify(witness)};
function answer(request) {
  if (new URL(request.url).pathname === ${JSON.stringify(RELEASE_WITNESS_PATH)}) {
    return Response.json(witness, { headers: { 'Cache-Control': 'no-store' } });
  }
}
const wrapped = typeof original === 'function'
  ? class extends original { fetch(request, ...args) { return answer(request) ?? super.fetch(request, ...args); } }
  : { ...original, fetch(request, ...args) { return answer(request) ?? original.fetch.call(original, request, ...args); } };
export default wrapped;`;
  return [...modules, { name: RELEASE_WITNESS_MODULE, content, contentType: ESM_MODULE_CONTENT_TYPE }];
}

async function exactRoute(proof: PublicReleaseProof, scriptName: string, apiToken: string, apiBase: string): Promise<boolean> {
  const response = await fetch(`${apiBase}/zones/${proof.route.zoneId}/workers/routes`, {
    headers: { Authorization: `Bearer ${apiToken}` }, signal: AbortSignal.timeout(PROOF_TIMEOUT_MS), redirect: "error",
  });
  if (!response.ok) throw new Error(`${PROOF_REFUSAL}: route observation failed (${response.status})`);
  const payload = await response.json() as { success?: boolean; result?: { pattern: string; script?: string }[] };
  if (payload.success === false || !Array.isArray(payload.result)) throw new Error(`${PROOF_REFUSAL}: invalid route observation`);
  const matches = payload.result.filter((route) => route.pattern === proof.route.pattern);
  if (matches.length > 1 || matches.some((route) => route.script !== scriptName)) throw new Error(`${ROUTE_REFUSAL}: exact route has a foreign holder`);
  return matches.length === 1;
}

async function reconcileRoute(proof: PublicReleaseProof, scriptName: string, apiToken: string, apiBase: string): Promise<void> {
  if (await exactRoute(proof, scriptName, apiToken, apiBase)) return;
  try {
    await fetch(`${apiBase}/zones/${proof.route.zoneId}/workers/routes`, {
      method: "POST", headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pattern: proof.route.pattern, script: scriptName }),
      signal: AbortSignal.timeout(PROOF_TIMEOUT_MS), redirect: "error",
    });
  } catch {}
  if (!await exactRoute(proof, scriptName, apiToken, apiBase)) throw new Error(`${PROOF_REFUSAL}: route creation unconfirmed`);
}

const forbiddenAddresses = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) forbiddenAddresses.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16]] as const) forbiddenAddresses.addSubnet(address, prefix, "ipv6");

function publicAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? !forbiddenAddresses.check(address, "ipv4") :
    family === 6 && /^[23][a-fA-F0-9]{3}:/.test(address) && !forbiddenAddresses.check(address, "ipv6");
}

async function publicWitness(url: URL): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      agent: false,
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      lookup: (hostname, options, callback) => {
        dns.lookup(hostname, { all: true }).then((addresses) => {
          if (hostname !== url.hostname || !addresses.length || addresses.some(({ address }) => !publicAddress(address))) {
            callback(new Error(`${PROOF_REFUSAL}: private or alternate destination`), "", 4);
            return;
          }
          if (options.all) callback(null, addresses);
          else callback(null, addresses[0]!.address, addresses[0]!.family);
        }, (error) => callback(error, "", 4));
      },
    }, (response) => {
      if (response.statusCode !== 200) {
        request.destroy(new Error(`${PROOF_REFUSAL}: witness HTTP ${response.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > PROOF_MAX_BYTES) request.destroy(new Error(`${PROOF_REFUSAL}: oversized witness`));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { reject(new Error(`${PROOF_REFUSAL}: invalid witness`)); }
      });
    });
    const timeout = setTimeout(() => request.destroy(new Error(`${PROOF_REFUSAL}: witness timeout`)), PROOF_TIMEOUT_MS);
    request.on("error", reject);
    request.on("close", () => clearTimeout(timeout));
  });
}

async function observePublicRelease(proof: PublicReleaseProof, witness: ReleaseWitness): Promise<void> {
  const url = new URL(RELEASE_WITNESS_PATH, proofOrigin(proof));
  let lastError: unknown;
  for (let attempt = 0; attempt < PROOF_ATTEMPTS; attempt++) {
    try {
      const observed = await publicWitness(url) as Partial<ReleaseWitness> | null;
      if (observed?.version === witness.version && observed.release_identity === witness.release_identity && observed.digest === witness.digest) return;
      throw new Error(`${PROOF_REFUSAL}: release witness mismatch`);
    } catch (error) { lastError = error; }
    if (attempt + 1 < PROOF_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, PROOF_RETRY_MS));
  }
  throw lastError;
}

interface DeployArgs {
  accountId: string;
  scriptName: string;
  apiToken: string;
  apiBase: string;
  artifactPath: string;
  witness?: ReleaseWitness;
  settings: ScriptSettings;
  bindings: Record<string, unknown>[];
}

function workerModuleContentType(filePath: string): string {
  const ext = extname(filePath).slice(1).toLowerCase();
  return WORKER_MODULE_CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function requireSecretValue(
  credentials: Record<string, unknown>,
  name: string,
  secretName: string,
): string {
  const value = credentials[secretName];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `serverless-fn(cloudflare): secret '${name}' names credential key '${secretName}', which the bound credential does not carry`,
    );
  }
  return value;
}

function deployBindings(
  settings: ScriptSettings,
  credentials: Record<string, unknown>,
): Record<string, unknown>[] {
  return [
    ...settings.bindings,
    ...(settings.secret_refs ?? []).map((ref) => ({
      type: SECRET_TEXT_BINDING,
      name: ref.name,
      text: requireSecretValue(credentials, ref.name, ref.secret_name),
    })),
  ];
}

function extractArtifact(artifactPath: string, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("tar", ["-xzf", artifactPath, "-C", dir]);
  return dir;
}

const ASSET_ROOT_RULE_FILES = ["_headers", "_redirects"] as const;

type AssetRootRules = Partial<Record<(typeof ASSET_ROOT_RULE_FILES)[number], string>>;

function isRuleUrlLine(line: string): boolean {
  return line.startsWith("/") || /^https?:\/\//i.test(line);
}

function assetRootRules(root: string): AssetRootRules {
  const rules: AssetRootRules = {};
  for (const name of ASSET_ROOT_RULE_FILES) {
    const file = join(root, name);
    if (!existsSync(file) || !statSync(file).isFile()) continue;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
    } catch {
      throw new Error(`serverless-fn(cloudflare): asset root ${name} is not valid UTF-8`);
    }
    if (name === "_headers") {
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (line === "" || line.startsWith("#")) continue;
        if (isRuleUrlLine(line)) break;
        throw new Error(
          `serverless-fn(cloudflare): asset root _headers declares a header before any URL line: '${line}'`,
        );
      }
    }
    rules[name] = text;
  }
  return rules;
}

function assetsMetadata(
  settings: ScriptSettings,
  jwt: string,
  notFoundDefault: string,
  rules: AssetRootRules,
): { jwt: string; config: Record<string, string> } {
  return {
    jwt,
    config: {
      html_handling: settings.assets?.html_handling ?? DEFAULT_HTML_HANDLING,
      not_found_handling: settings.assets?.not_found_handling ?? notFoundDefault,
      ...rules,
    },
  };
}

async function uploadAssetManifest(
  accountId: string,
  scriptName: string,
  apiToken: string,
  apiBase: string,
  distDir: string,
  rules: AssetRootRules,
): Promise<string> {
  const ruleFiles = Object.keys(rules);
  const files = walkFiles(distDir).filter(
    (file) => !ruleFiles.includes(relative(distDir, file)),
  );
  const byHash = new Map<string, { path: string; content: Buffer }>();
  const manifest: Record<string, { hash: string; size: number }> = {};

  for (const file of files) {
    const content = readFileSync(file);
    const hash = assetManifestHash(content, file);
    const key = "/" + relative(distDir, file).split("\\").join("/");
    manifest[key] = { hash, size: content.length };
    byHash.set(hash, { path: file, content });
  }

  console.error(
    `static-assets: ${files.length} files in manifest for worker '${scriptName}'`,
  );

  const sessionResponse = await fetch(
    `${apiBase}/accounts/${accountId}/workers/scripts/${scriptName}/assets-upload-session`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ manifest }),
    },
  );
  if (!sessionResponse.ok) {
    throw new Error(
      `assets-upload-session failed (${sessionResponse.status}): ${await sessionResponse.text()}`,
    );
  }
  const session = (await sessionResponse.json()) as {
    result: { jwt: string; buckets?: string[][] };
  };

  let completionJwt = session.result.jwt;
  const buckets = session.result.buckets ?? [];

  for (const bucket of buckets) {
    const form = new FormData();
    for (const hash of bucket) {
      const entry = byHash.get(hash);
      if (!entry) throw new Error(`asset bucket names unknown hash ${hash}`);
      form.append(
        hash,
        new Blob([entry.content.toString("base64")], {
          type: assetMime(entry.path),
        }),
        hash,
      );
    }
    const uploadResponse = await fetch(
      `${apiBase}/accounts/${accountId}/workers/assets/upload?base64=true`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${session.result.jwt}` },
        body: form,
      },
    );
    if (!uploadResponse.ok) {
      throw new Error(
        `asset upload failed (${uploadResponse.status}): ${await uploadResponse.text()}`,
      );
    }
    const uploadResult = (await uploadResponse.json()) as {
      result?: { jwt?: string };
    };
    if (uploadResult.result?.jwt) completionJwt = uploadResult.result.jwt;
  }

  return completionJwt;
}

async function putWorkerScript(
  accountId: string,
  scriptName: string,
  apiToken: string,
  apiBase: string,
  metadata: Record<string, unknown>,
  modules: WorkerModule[],
  witness?: ReleaseWitness,
): Promise<void> {
  modules = witnessModules(modules, witness);
  if (witness) {
    metadata.main_module = RELEASE_WITNESS_MODULE;
    const assets = metadata.assets as { config: Record<string, unknown> } | undefined;
    if (assets) assets.config.run_worker_first = [RELEASE_WITNESS_PATH];
  }
  const form = new FormData();
  form.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
  );
  for (const module of modules) {
    form.append(
      module.name,
      new Blob([typeof module.content === "string" ? module.content : new Uint8Array(module.content)], { type: module.contentType }),
      module.name,
    );
  }
  const response = await fetch(
    `${apiBase}/accounts/${accountId}/workers/scripts/${scriptName}`,
    {
      method: "PUT",
      headers: { Authorization: `Bearer ${apiToken}` },
      body: form,
    },
  );
  if (!response.ok) {
    throw new Error(
      `serverless-fn(cloudflare): worker script upload failed (${response.status}): ${await response.text()}`,
    );
  }
}

function baseMetadata(settings: ScriptSettings): Record<string, unknown> {
  return {
    main_module: WORKER_MAIN_MODULE,
    compatibility_date: settings.compatibility_date,
    compatibility_flags: settings.compatibility_flags,
  };
}

async function deployScript(args: DeployArgs): Promise<void> {
  await putWorkerScript(
    args.accountId,
    args.scriptName,
    args.apiToken,
    args.apiBase,
    { ...baseMetadata(args.settings), bindings: args.bindings },
    [
      {
        name: WORKER_MAIN_MODULE,
        content: readFileSync(args.artifactPath, "utf-8"),
        contentType: ESM_MODULE_CONTENT_TYPE,
      },
    ],
    args.witness,
  );
}

async function deployStaticSite(args: DeployArgs): Promise<void> {
  const distDir = extractArtifact(args.artifactPath, "sdlc-static-site-");
  const rules = assetRootRules(distDir);
  const jwt = await uploadAssetManifest(
    args.accountId,
    args.scriptName,
    args.apiToken,
    args.apiBase,
    distDir,
    rules,
  );
  await putWorkerScript(
    args.accountId,
    args.scriptName,
    args.apiToken,
    args.apiBase,
    {
      ...baseMetadata(args.settings),
      bindings: [...args.bindings, { type: "assets", name: ASSETS_BINDING_NAME }],
      assets: assetsMetadata(args.settings, jwt, STATIC_SITE_NOT_FOUND_HANDLING, rules),
    },
    [
      {
        name: WORKER_MAIN_MODULE,
        content: STATIC_SITE_WORKER_SCRIPT,
        contentType: ESM_MODULE_CONTENT_TYPE,
      },
    ],
    args.witness,
  );
}

async function deployWorkerWithAssets(args: DeployArgs): Promise<void> {
  const root = extractArtifact(args.artifactPath, "sdlc-worker-assets-");
  const workerDir = join(root, WORKER_ASSETS_WORKER_DIR);
  const assetsDir = join(root, WORKER_ASSETS_ASSETS_DIR);
  if (!existsSync(join(workerDir, WORKER_MAIN_MODULE))) {
    throw new Error(
      `serverless-fn(cloudflare): worker-assets artifact carries no ${WORKER_ASSETS_WORKER_DIR}/${WORKER_MAIN_MODULE} entry module`,
    );
  }
  if (!existsSync(assetsDir) || !statSync(assetsDir).isDirectory()) {
    throw new Error(
      `serverless-fn(cloudflare): worker-assets artifact carries no ${WORKER_ASSETS_ASSETS_DIR}/ directory`,
    );
  }
  const modules: WorkerModule[] = walkFiles(workerDir).map((file) => ({
    name: relative(workerDir, file).split("\\").join("/"),
    content: readFileSync(file),
    contentType: workerModuleContentType(file),
  }));
  const rules = assetRootRules(assetsDir);
  const jwt = await uploadAssetManifest(
    args.accountId,
    args.scriptName,
    args.apiToken,
    args.apiBase,
    assetsDir,
    rules,
  );
  await putWorkerScript(
    args.accountId,
    args.scriptName,
    args.apiToken,
    args.apiBase,
    {
      ...baseMetadata(args.settings),
      bindings: [...args.bindings, { type: "assets", name: ASSETS_BINDING_NAME }],
      assets: assetsMetadata(args.settings, jwt, WORKER_ASSETS_NOT_FOUND_HANDLING, rules),
    },
    modules,
    args.witness,
  );
  console.error(
    `worker-assets: worker '${args.scriptName}' deployed with ${modules.length} modules`,
  );
}


const IngressType = z.enum([
  "INGRESS_TRAFFIC_ALL",
  "INGRESS_TRAFFIC_INTERNAL_ONLY",
  "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER",
]);

const VpcEgressType = z.enum(["ALL_TRAFFIC", "PRIVATE_RANGES_ONLY"]);

const ExecutionEnvironment = z.enum([
  "EXECUTION_ENVIRONMENT_GEN1",
  "EXECUTION_ENVIRONMENT_GEN2",
]);


const EnvVarSchema = z.object({
  name: z.string(),
  value: z.string(),
});

const SecretEnvVarSchema = z.object({
  name: z.string(),
  secretName: z.string(),
  version: z.string().default("latest"),
});

const ResourceLimitsSchema = z.object({
  cpu: z.string().default("1000m"),
  memory: z.string().default("512Mi"),
});

const VpcAccessSchema = z.object({
  subnetId: z.string(),
  egress: VpcEgressType.default("PRIVATE_RANGES_ONLY"),
});

const LoadBalancerIntegrationSchema = z.object({
  enabled: z.boolean().default(false),
});


const CloudflareRoutingSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("route"),
    zoneId: z.string(),
    pattern: z.string(),
  }),
  z.object({
    type: z.literal("customDomain"),
    zoneId: z.string(),
    hostname: z.string(),
  }),
  z.object({
    type: z.literal("subdomain"),
    enabled: z.boolean().default(true),
    previewsEnabled: z.boolean().default(false),
  }),
]);


const R2BindingSchema = z.object({
  name: z.string().describe("Binding name accessible in Worker code"),
  bucketName: z
    .string()
    .describe("R2 bucket name (use ${outputs.bucket.name})"),
});

const WorkerServiceBindingSchema = z.object({
  name: z.string().describe("Binding name accessible in Worker code"),
  service: z.string().describe("Worker script name to bind to"),
  environment: z.string().optional().describe("Optional environment name"),
});

const KVBindingSchema = z.object({
  name: z.string().describe("Binding name accessible in Worker code"),
  namespaceId: z.string().describe("KV namespace ID"),
});

const D1BindingSchema = z.object({
  name: z.string().describe("Binding name accessible in Worker code"),
  databaseId: z.string().describe("D1 database ID"),
});

const QueueBindingSchema = z.object({
  name: z.string().describe("Binding name accessible in Worker code"),
  queueName: z.string().describe("Queue name"),
});

const CloudflareBindingsSchema = z.object({
  r2: z.array(R2BindingSchema).default([]).describe("R2 bucket bindings"),
  services: z
    .array(WorkerServiceBindingSchema)
    .default([])
    .describe("Worker service bindings"),
  kv: z.array(KVBindingSchema).default([]).describe("KV namespace bindings"),
  d1: z.array(D1BindingSchema).default([]).describe("D1 database bindings"),
  queues: z.array(QueueBindingSchema).default([]).describe("Queue bindings"),
});

const CloudflareObservabilitySchema = z.object({
  enabled: z.boolean().default(false),
  headSamplingRate: z.number().min(0).max(1).default(1),
  logs: z
    .object({
      enabled: z.boolean().default(false),
      invocationLogs: z.boolean().default(false),
    })
    .optional(),
});

const CloudflarePlacementSchema = z.object({
  mode: z.enum(["smart", "off"]).default("off"),
});

const CloudflareLimitsSchema = z.object({
  cpuMs: z.number().min(5).max(30000).default(50),
});


const IngressRuleSchema = z.object({
  host: z.string(),
  path: z.string().default("/"),
});

const AllocationSchema = z.object({
  serviceName: z.string(),
  region: z.string(),
  serviceUri: z.string(),
  ingressHosts: z.array(z.string()).default([]),
  serviceAccountEmail: z.string().optional(),
});

const CloudRunIdentitySchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("default") }).strict(),
  z.object({ mode: z.literal("dedicated") }).strict(),
  z.object({ mode: z.literal("existing"), email: z.string().email() }).strict(),
]);

export const HttpServiceSchema = z.object({
  publicReleaseProof: PublicReleaseProofSchema.optional(),
  service: z.string().optional(),
  region: z.string().default("us-central1"),
  containerPort: z.number().default(8080),
  cpu: z.string().default("1"),
  memory: z.string().default("512Mi"),
  minInstances: z.number().min(0).default(0),
  maxInstances: z.number().min(1).default(100),
  concurrency: z.number().min(1).optional(),
  cpuIdle: z.boolean().default(true),
  startupCpuBoost: z.boolean().default(true),
  ingress: z.object({
    rules: z.array(IngressRuleSchema).default([]),
  }).optional(),
  traffic: z.enum(["all", "internal", "internal-and-cloud-load-balancing"]).default("all"),
  public: z.boolean().default(true),
  identity: CloudRunIdentitySchema.optional(),
  vpcAccess: z
    .object({
      network: z.string().optional(),
      subnetwork: z.string().min(1),
      egress: z.enum(["private-ranges-only", "all-traffic"]).default("private-ranges-only"),
    })
    .strict()
    .optional(),
  cloudSqlInstances: z.array(z.string().regex(/^[^:]+:[^:]+:[^:]+$/)).default([]),
  secretEnvironmentVariables: z
    .array(z.object({ name: z.string().min(1), secret: z.string().min(1), version: z.string().default("latest") }).strict())
    .default([]),
  timeoutSeconds: z.number().int().min(1).max(3600).default(300),
  executionEnvironment: z.enum(["gen1", "gen2"]).optional(),
  healthCheckPath: z.string().startsWith("/").optional(),
  labels: z.record(z.string(), z.string()).default({}),
});

export type HttpService = z.infer<typeof HttpServiceSchema>;

const INGRESS_FOR_TRAFFIC: Record<HttpService["traffic"], string> = {
  all: "INGRESS_TRAFFIC_ALL",
  internal: "INGRESS_TRAFFIC_INTERNAL_ONLY",
  "internal-and-cloud-load-balancing": "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER",
};

const CLOUD_SQL_VOLUME = "cloudsql";
const CLOUD_SQL_MOUNT = "/cloudsql";

export function resolvedIdentity(spec: HttpService): z.infer<typeof CloudRunIdentitySchema> {
  const needsGrants = spec.cloudSqlInstances.length > 0 || spec.secretEnvironmentVariables.length > 0;
  const identity = spec.identity ?? (needsGrants ? { mode: "dedicated" as const } : { mode: "default" as const });
  if (identity.mode === "default" && needsGrants) {
    throw new Error(
      "serverless-fn(gcloud): Cloud SQL instances and secrets need a service identity that can be granted access; use identity mode \"dedicated\" or \"existing\"",
    );
  }
  return identity;
}

export function serviceAccountIdFor(resourceName: string): string {
  return `run-${createHash("sha256").update(resourceName).digest("hex").slice(0, 16)}`;
}

export function cloudRunTemplate(
  spec: HttpService,
  image: string,
  env: Record<string, string>,
  serviceAccount: pulumi.Input<string> | undefined,
) {
  const cpuFractional = parseFloat(spec.cpu) < 1;
  const plainEnv = Object.entries(env)
    .filter(([key]) => !spec.secretEnvironmentVariables.some((secret) => secret.name === key))
    .map(([name, value]) => ({ name, value }));
  const secretEnv = spec.secretEnvironmentVariables.map((secret) => ({
    name: secret.name,
    valueSource: { secretKeyRef: { secret: secret.secret, version: secret.version } },
  }));
  const envs = [...plainEnv, ...secretEnv];
  const usesCloudSql = spec.cloudSqlInstances.length > 0;
  return {
    serviceAccount,
    timeout: `${spec.timeoutSeconds}s`,
    executionEnvironment: spec.executionEnvironment
      ? `EXECUTION_ENVIRONMENT_${spec.executionEnvironment.toUpperCase()}`
      : undefined,
    maxInstanceRequestConcurrency: spec.concurrency,
    scaling: { minInstanceCount: spec.minInstances, maxInstanceCount: spec.maxInstances },
    vpcAccess: spec.vpcAccess
      ? {
          networkInterfaces: [{ network: spec.vpcAccess.network, subnetwork: spec.vpcAccess.subnetwork }],
          egress: spec.vpcAccess.egress === "all-traffic" ? "ALL_TRAFFIC" : "PRIVATE_RANGES_ONLY",
        }
      : undefined,
    volumes: usesCloudSql
      ? [{ name: CLOUD_SQL_VOLUME, cloudSqlInstance: { instances: spec.cloudSqlInstances } }]
      : undefined,
    containers: [
      {
        image,
        resources: {
          limits: { cpu: spec.cpu, memory: spec.memory },
          cpuIdle: cpuFractional || spec.cpuIdle,
          startupCpuBoost: cpuFractional ? false : spec.startupCpuBoost,
        },
        ports: { name: "http1", containerPort: spec.containerPort },
        envs: envs.length > 0 ? envs : undefined,
        volumeMounts: usesCloudSql ? [{ name: CLOUD_SQL_VOLUME, mountPath: CLOUD_SQL_MOUNT }] : undefined,
        startupProbe: spec.healthCheckPath
          ? { httpGet: { path: spec.healthCheckPath, port: spec.containerPort } }
          : undefined,
      },
    ],
  };
}

type RunEnv = { name: string; value?: string; valueSource?: unknown };

export function redeployedTemplate<T extends { containers?: Array<Record<string, unknown>> }>(
  template: T,
  image: string,
  env: Record<string, string>,
): T {
  const { revision: _revision, ...reusable } = template as T & { revision?: unknown };
  const [first = {}, ...rest] = template.containers ?? [];
  const existing = (first.env ?? []) as RunEnv[];
  const kept = existing.filter((entry) => entry.valueSource !== undefined);
  const secretNames = new Set(kept.map((entry) => entry.name));
  const plain = Object.entries(env)
    .filter(([name]) => !secretNames.has(name))
    .map(([name, value]) => ({ name, value }));
  return { ...reusable, containers: [{ ...first, image, env: [...kept, ...plain] }, ...rest] } as T;
}


const ConfigSchema = z.object({
    region: z.string().default("us-central1").optional(),

    ingress: IngressType.default("INGRESS_TRAFFIC_ALL").optional(),

    vpcAccess: VpcAccessSchema.optional(),

    containerPort: z.number().default(8080).optional(),
    secretEnvironmentVariables: z.array(SecretEnvVarSchema).default([]),

    resources: ResourceLimitsSchema.default({
      cpu: "1000m",
      memory: "512Mi",
    }).optional(),

    minScale: z.number().min(0).default(0).optional(),
    maxScale: z.number().min(1).default(100).optional(),
    maxConcurrency: z.number().min(1).default(80).optional(),

    executionEnvironment: ExecutionEnvironment.default(
      "EXECUTION_ENVIRONMENT_GEN2"
    ).optional(),

    requestTimeout: z.string().default("300s").optional(),
    startupTimeout: z.string().optional(),

    sessionAffinity: z.boolean().default(false).optional(),

    loadBalancerIntegration: LoadBalancerIntegrationSchema.optional(),

    environmentVariables: z.array(EnvVarSchema).default([]),

    accountId: z.string().optional(),
    routing: CloudflareRoutingSchema.optional(),
    compatibilityDate: z.string().default("2024-01-01").optional(),
    compatibilityFlags: z
      .array(z.string())
      .default(["nodejs_compat"])
      .optional(),
    cfLimits: CloudflareLimitsSchema.optional(),
    cfPlacement: CloudflarePlacementSchema.optional(),
    cfObservability: CloudflareObservabilitySchema.optional(),
    logpush: z.boolean().default(false).optional(),
    cfBindings: CloudflareBindingsSchema.optional().describe(
      "Cloudflare Worker bindings (R2, KV, D1, Queues, Services)"
    ),
    assetMode: z
      .enum(ASSET_MODES)
      .default("script")
      .optional()
      .describe(
        "script: deploy artifact is a bundled Worker module. static-site: deploy artifact is a tar.gz of a built static site served via Workers Static Assets. worker-assets: deploy artifact is a tar.gz with worker/ (entry worker/index.js plus modules) and assets/ (served via the ASSETS binding)"
      ),
    assetsConfig: z
      .object({
        htmlHandling: z
          .enum(["auto-trailing-slash", "force-trailing-slash", "drop-trailing-slash", "none"])
          .default("auto-trailing-slash"),
        notFoundHandling: z
          .enum(["none", "404-page", "single-page-application"])
          .default("404-page"),
      })
      .optional(),
  });

const component = new InfraComponent({
  metadata: {
    stateful: false,
    proxiable: true,
  },
  acceptedArtifactTypes: [
    DeploymentArtifactType.oci_spec_image,
    DeploymentArtifactType.file,
  ],
  connectionTypes: {
    internal: {
      description: "allows internal VPC communication to this service",
      interface: InternalServiceCI,
    },
    postgres: {
      description:
        "consumer-side: a Cloud Run service connects to a Postgres database",
      interface: PostgresCI,
    },
    "r2-bucket": {
      description:
        "consumer-side: a Cloud Run service connects to an R2 bucket",
      interface: R2BucketCI,
    },
  } as const,
  connectionInterfaces: [
    ServiceAccountCI,
    BackendServiceCI,
    CloudRunServiceHTTPCI,
    CloudRunJobHTTPCI,
    ServiceBindingCI,
    HTTPPublicCI,
    R2BucketCI,
    PublicCI,
  ],
  configSchema: ConfigSchema,
  appComponentTypes: {
    "http-service": HttpServiceSchema,
    "default": z.object({ publicReleaseProof: PublicReleaseProofSchema.optional() }),
  },
  outputSchema: z.object({
    id: z.string(),
    name: z.string(),
    uri: z.string(),
    latestReadyRevision: z.string(),
    location: z.string(),
    backendServiceId: z.string().optional(),
    negId: z.string().optional(),
  }),
});



component.implement(gcloudDeclaration, {
  stateSchema: z.object({
    serviceName: z.string(),
    region: z.string(),
    project: z.string(),
    serviceUri: z.string(),
    serviceAccountEmail: z.string(),
    containerPort: z.number(),
    backendServiceId: z.string().optional(),
    negId: z.string().optional(),
    httpTriggerSaEmail: z.string(),
    httpTriggerSaKeyJson: z.string(),
    allocations: z.record(z.string(), AllocationSchema).default({}),
  }),
  initialState: { allocations: {} },

  pulumi: async (ctx) => {
    const { $, state, buildArtifacts, envStore, provider: world, actor } = ctx;
    const config = ctx.inputs as unknown as z.infer<typeof ConfigSchema>;
    const {
      region = "us-central1",
      ingress = "INGRESS_TRAFFIC_ALL",
      vpcAccess,
      containerPort = 8080,
      environmentVariables,
      secretEnvironmentVariables,
      resources = { cpu: "1000m", memory: "512Mi" },
      minScale = 0,
      maxScale = 100,
      maxConcurrency = 80,
      executionEnvironment = "EXECUTION_ENVIRONMENT_GEN2",
      requestTimeout = "300s",
      startupTimeout,
      sessionAffinity = false,
      loadBalancerIntegration,
    } = config;

    const hasAppComponentTargets =
      Object.keys(buildArtifacts).length > 0 ||
      Object.keys(envStore).length > 0;

    if (hasAppComponentTargets) {
      const project = world.GCP_PROJECT_ID;
      state.region = region;
      state.project = project;
      state.containerPort = containerPort;
      return {
        id: pulumi.output(""),
        name: pulumi.output(""),
        uri: pulumi.output(""),
        latestReadyRevision: pulumi.output(""),
        location: pulumi.output(region),
        backendServiceId: pulumi.output(undefined),
        negId: pulumi.output(undefined),
      };
    }


    const gcpOpts: pulumi.CustomResourceOptions = { provider: actor };

    const componentEntries = Object.entries(buildArtifacts);
    const containerImage =
      componentEntries.length > 0
        ? componentEntries[0][1].artifact.uri
        : "us-docker.pkg.dev/cloudrun/container/hello";

    const serviceAccount = new gcp.serviceaccount.Account($`service-account`, {
      accountId: $`sa`,
      displayName: "Service account for Cloud Run service",
    }, gcpOpts);

    const envVars = [
      ...environmentVariables.map((env: z.infer<typeof EnvVarSchema>) => ({
        name: env.name,
        value: env.value,
      })),
      ...secretEnvironmentVariables.map((env: z.infer<typeof SecretEnvVarSchema>) => ({
        name: env.name,
        valueSource: {
          secretKeyRef: {
            secret: env.secretName,
            version: env.version,
          },
        },
      })),
    ];

    const service = new gcp.cloudrunv2.Service($`service`, {
      location: region,
      ingress: ingress,
      template: {
        executionEnvironment: executionEnvironment,
        serviceAccount: serviceAccount.email,
        sessionAffinity: sessionAffinity,
        timeout: requestTimeout,
        maxInstanceRequestConcurrency: maxConcurrency,
        scaling: {
          minInstanceCount: minScale,
          maxInstanceCount: maxScale,
        },
        vpcAccess: vpcAccess
          ? {
              networkInterfaces: [
                {
                  subnetwork: vpcAccess.subnetId,
                },
              ],
              egress: vpcAccess.egress,
            }
          : undefined,
        containers: [
          {
            image: containerImage,
            resources: {
              limits: {
                cpu: resources.cpu,
                memory: resources.memory,
              },
              startupCpuBoost: true,
            },
            ports: {
              name: "http1",
              containerPort,
            },
            envs: envVars.length > 0 ? envVars : undefined,
            startupProbe: startupTimeout
              ? {
                  timeoutSeconds: parseInt(startupTimeout),
                  tcpSocket: {
                    port: containerPort,
                  },
                }
              : undefined,
          },
        ],
      },
    }, gcpOpts);

    const project = world.GCP_PROJECT_ID;

    const httpTriggerSa = new gcp.serviceaccount.Account($`http-trigger-sa`, {
      accountId: $`http-sa`,
      displayName: "Service account for HTTP triggering of Cloud Run service",
    }, gcpOpts);

    new gcp.cloudrunv2.ServiceIamMember($`http-trigger-iam`, {
      location: region,
      name: service.name,
      role: "roles/run.invoker",
      member: pulumi.interpolate`serviceAccount:${httpTriggerSa.email}`,
    }, gcpOpts);

    const httpTriggerSaKey = new gcp.serviceaccount.Key($`http-trigger-sa-key`, {
      serviceAccountId: httpTriggerSa.name,
    }, gcpOpts);

    state.serviceName = service.name;
    state.region = region;
    state.project = project;
    state.serviceUri = service.uri;
    state.httpTriggerSaEmail = httpTriggerSa.email;
    state.httpTriggerSaKeyJson = httpTriggerSaKey.privateKey;

    state.serviceAccountEmail = serviceAccount.email;
    state.containerPort = containerPort;

    let backendServiceId: any;
    let negId: any;

    if (loadBalancerIntegration?.enabled) {
      const neg = new gcp.compute.RegionNetworkEndpointGroup($`neg`, {
        region: region,
        networkEndpointType: "SERVERLESS",
        cloudRun: {
          service: service.name,
        },
      }, gcpOpts);

      const backendService = new gcp.compute.BackendService(
        $`backend-service`,
        {
          protocol: "HTTP",
          loadBalancingScheme: "EXTERNAL_MANAGED",
          backends: [
            {
              group: neg.selfLink,
              balancingMode: "UTILIZATION",
              capacityScaler: 1.0,
            },
          ],
        },
        gcpOpts,
      );

      backendServiceId = backendService.selfLink;
      negId = neg.selfLink;

      state.backendServiceId = backendService.selfLink;
      state.negId = neg.selfLink;

      new gcp.cloudrunv2.ServiceIamMember($`lb-invoker`, {
        location: region,
        name: service.name,
        role: "roles/run.invoker",
        member: "allUsers",
      }, gcpOpts);
    }

    return {
      id: pulumi.output(service.id),
      name: pulumi.output(service.name),
      uri: pulumi.output(service.uri),
      latestReadyRevision: pulumi.output(service.latestReadyRevision),
      location: pulumi.output(service.location),
      backendServiceId: pulumi.output(backendServiceId),
      negId: pulumi.output(negId),
    };
  },

  allocateWithPulumiCtx: async ({
    name,
    deploymentConfig,
    state,
    $,
    buildArtifact,
    envStore,
  }) => {
    const spec = HttpServiceSchema.parse(deploymentConfig ?? {});
    const region = spec.region;
    const project = (state as any).project as string | undefined;

    if (
      buildArtifact &&
      buildArtifact.artifact.type !== DeploymentArtifactType.oci_spec_image
    ) {
      throw new Error(
        `serverless-fn(gcloud): expects an OCI image artifact for app component "${name}", ` +
          `received "${buildArtifact.artifact.type}".`,
      );
    }

    const containerImage =
      buildArtifact?.artifact?.uri ??
      "us-docker.pkg.dev/cloudrun/container/hello";

    const envForComponent = (envStore?.[name] ?? {}) as Record<string, string>;
    const identity = resolvedIdentity(spec);

    let serviceAccountEmail: pulumi.Input<string> | undefined;
    if (identity.mode === "dedicated") {
      const account = new gcp.serviceaccount.Account($`run-sa-${name}`, {
        accountId: serviceAccountIdFor($`run-sa-${name}`),
        displayName: `Cloud Run identity for ${name}`,
      });
      serviceAccountEmail = account.email;
    } else if (identity.mode === "existing") {
      serviceAccountEmail = identity.email;
    }

    const grants: pulumi.Resource[] = [];
    if (serviceAccountEmail !== undefined) {
      const member = pulumi.interpolate`serviceAccount:${serviceAccountEmail}`;
      if (spec.cloudSqlInstances.length > 0) {
        if (!project) {
          throw new Error("serverless-fn(gcloud): Cloud SQL access needs the project id from the gcloud credential");
        }
        grants.push(new gcp.projects.IAMMember($`cloudsql-client-${name}`, { project, role: "roles/cloudsql.client", member }));
      }
      for (const secret of spec.secretEnvironmentVariables) {
        grants.push(
          new gcp.secretmanager.SecretIamMember($`secret-access-${name}-${secret.name.toLowerCase()}`, {
            project,
            secretId: secret.secret,
            role: "roles/secretmanager.secretAccessor",
            member,
          }),
        );
      }
    }

    const service = new gcp.cloudrunv2.Service(
      $`service-${name}`,
      {
        location: region,
        ingress: INGRESS_FOR_TRAFFIC[spec.traffic],
        labels: Object.keys(spec.labels).length > 0 ? spec.labels : undefined,
        template: cloudRunTemplate(spec, containerImage, envForComponent, serviceAccountEmail) as any,
      },
      grants.length > 0 ? { dependsOn: grants } : undefined,
    );

    if (spec.public) {
      new gcp.cloudrunv2.ServiceIamMember($`public-invoker-${name}`, {
        location: region,
        name: service.name,
        role: "roles/run.invoker",
        member: "allUsers",
      });
    }

    if (!(state as any).allocations) {
      (state as any).allocations = {};
    }
    (state as any).allocations[name] = {
      serviceName: service.name,
      region,
      serviceUri: service.uri,
      ingressHosts: (spec.ingress?.rules ?? []).map((rule) => rule.host),
      serviceAccountEmail,
    };
  },

  connect: ({ state, selfComponentName }: any) => [
    connectionHandler({
      interface: InternalServiceCI,
      handler: async (_ctx: any) => {
        const allocations = (state.allocations ?? {}) as Record<string, any>;
        const a = allocations[selfComponentName];
        if (!a) {
          throw new Error(
            `serverless-fn(gcloud): no allocation found for '${selfComponentName}' — was it allocated via allocateWithPulumiCtx?`,
          );
        }
        return {
          uri: a.serviceUri,
          metadata: {
            uri: a.serviceUri,
            serviceName: a.serviceName,
          },
        };
      },
    }),
    connectionHandler({
      interface: CloudRunServiceHTTPCI,
      handler: async (_ctx: any) => {
        return {
          uri: state.serviceUri,
          metadata: {
            method: "POST" as const,
            serviceName: state.serviceName,
            location: state.region,
            project: state.project,
            auth: {
              type: "service_account_key" as const,
              serviceAccountEmail: state.httpTriggerSaEmail,
              serviceAccountKeyJson: state.httpTriggerSaKeyJson,
            },
          },
        };
      },
    }),
    connectionHandler({
      interface: PublicCI,
      handler: async (_ctx: any) => {
        const allocations = (state.allocations ?? {}) as Record<string, any>;
        const a = allocations[selfComponentName];
        if (!a) {
          throw new Error(
            `serverless-fn(gcloud): no allocation found for '${selfComponentName}' — was it allocated via allocateWithPulumiCtx?`,
          );
        }
        const host = pulumi
          .output(a.serviceUri)
          .apply((u: string) => {
            if (!u) return "";
            try {
              return new URL(u).hostname;
            } catch {
              return "";
            }
          });
        return {
          uri: a.serviceUri,
          metadata: {
            appComponentType: "http-service",
            host,
            serviceName: pulumi.output(a.serviceName),
            region: a.region,
            protocol: "https" as const,
            port: 443,
          },
        };
      },
    }),
  ],

  upsertArtifacts: async ({ buildArtifacts, state, envStore, provider, deploymentConfigs }) => {
    const componentEntries = Object.entries(buildArtifacts);
    for (const [componentName] of componentEntries) {
      if (deploymentConfigs?.[componentName]?.publicReleaseProof !== undefined) {
        throw new Error("public-release-proof-unsupported: gcloud does not implement public release proof");
      }
    }
    if (componentEntries.length === 0) {
      console.error("No artifacts to deploy");
      return;
    }

    const projectId = provider.GCP_PROJECT_ID;
    const saKey = provider.GCP_SERVICE_ACCOUNT_KEY;

    const accessToken = await mintGcpAccessToken(saKey);

    const allocations = (state.allocations ?? {}) as Record<
      string,
      { serviceName: string; region: string }
    >;

    for (const [componentName, artifactInfo] of componentEntries) {
      const allocation = allocations[componentName];
      if (!allocation) {
        console.error(
          `Skipping ${componentName}: no allocation metadata found in state — was this component allocated via allocateWithPulumiCtx?`,
        );
        continue;
      }

      if (
        artifactInfo.artifact.type !== DeploymentArtifactType.oci_spec_image
      ) {
        throw new Error(
          `serverless-fn(gcloud): expects an OCI image artifact for app component "${componentName}", ` +
            `received "${artifactInfo.artifact.type}".`,
        );
      }

      const { serviceName, region } = allocation;
      const imageUri = artifactInfo.artifact.uri;
      const envForComponent = (envStore[componentName] ?? {}) as Record<string, string>;

      console.error(
        `Deploying ${imageUri} → serverless-fn/${serviceName} in ${region} ` +
          `(env keys: ${Object.keys(envForComponent).join(", ") || "<none>"})`,
      );

      const serviceUrl = `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/services/${serviceName}`;
      const currentRes = await fetch(serviceUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!currentRes.ok) {
        throw new Error(
          `serverless-fn(gcloud): failed to read service '${serviceName}' (${currentRes.status}): ${await currentRes.text()}`,
        );
      }
      const current = (await currentRes.json()) as { template?: Record<string, unknown> };
      const patchRes = await fetch(`${serviceUrl}?updateMask=template`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          template: redeployedTemplate((current.template ?? {}) as any, imageUri, envForComponent),
        }),
      });

      if (!patchRes.ok) {
        throw new Error(
          `serverless-fn(gcloud): failed to patch service '${serviceName}' (${patchRes.status}): ${await patchRes.text()}`,
        );
      }

      const op = (await patchRes.json()) as { name?: string; done?: boolean };
      if (op.name && !op.done) {
        await waitForCloudRunOperation(op.name, accessToken);
      }

      console.error(`Successfully deployed ${imageUri} to ${serviceName}`);
    }
  },
}, ["infrastructure"] as const);


component.implement(cloudflareDeclaration, {
  stateSchema: z.object({
    scriptName: z.string(),
    accountId: z.string(),
    workerUri: z.string(),
    publicRoute: PublicReleaseProofSchema.shape.route.optional(),
    assetMode: z.enum(ASSET_MODES).optional(),
    scriptSettings: z
      .object({
        compatibility_date: z.string(),
        compatibility_flags: z.array(z.string()),
        bindings: z.array(z.record(z.string(), z.any())),
        assets: z
          .object({
            html_handling: z.string(),
            not_found_handling: z.string(),
          })
          .optional(),
        secret_refs: z
          .array(z.object({ name: z.string(), secret_name: z.string() }))
          .optional(),
      })
      .optional(),
    allocations: z.record(z.string(), z.object({
      scriptName: z.string(),
      accountId: z.string(),
      workerUri: z.string(),
    })).default({}),
  }),
  initialState: { allocations: {} },

  pulumi: async (ctx) => {
    const { $, state, buildArtifacts, provider: world } = ctx;
    const config = ctx.inputs as unknown as z.infer<typeof ConfigSchema>;
    const {
      accountId,
      routing,
      environmentVariables,
      compatibilityDate,
      compatibilityFlags,
      cfLimits,
      cfPlacement,
      cfObservability,
      logpush,
      cfBindings,
      assetMode,
      assetsConfig,
      secretEnvironmentVariables,
    } = config;
    const mode: AssetMode = assetMode ?? "script";
    const deploysContentAtRelease = mode !== "script";
    const isWorkerAssets = mode === "worker-assets";
    const credentials = world;
    const secretRefs = (secretEnvironmentVariables ?? []).map((secret: z.infer<typeof SecretEnvVarSchema>) => ({
      name: secret.name,
      secret_name: secret.secretName,
    }));
    const declaredDate = compatibilityDate || DEFAULT_COMPATIBILITY_DATE;
    const effectiveDate =
      isWorkerAssets && declaredDate < WORKER_ASSETS_COMPATIBILITY_FLOOR
        ? WORKER_ASSETS_COMPATIBILITY_FLOOR
        : declaredDate;
    const declaredFlags = compatibilityFlags || [NODEJS_COMPAT_FLAG];
    const effectiveFlags =
      isWorkerAssets && !declaredFlags.includes(NODEJS_COMPAT_FLAG)
        ? [...declaredFlags, NODEJS_COMPAT_FLAG]
        : declaredFlags;

    if (!accountId) {
      throw new Error("accountId is required for Cloudflare provider");
    }

    const cfOpts: pulumi.CustomResourceOptions = {
      provider: ctx.actor,
    };

    const scriptName = $`worker`;
    state.scriptName = scriptName;
    state.accountId = accountId;
    const retainedRouting = routing as z.infer<typeof CloudflareRoutingSchema> | undefined;
    state.publicRoute = retainedRouting?.type === "route" ? { zoneId: retainedRouting.zoneId, pattern: retainedRouting.pattern } : undefined;

    const componentEntries = Object.entries(buildArtifacts);
    let scriptFile: string | undefined;
    let scriptFileSha256: string | undefined;
    let scriptContent: string | undefined;

    if (componentEntries.length > 0 && !deploysContentAtRelease) {
      if (componentEntries.length !== 1) throw new Error(`${PROOF_REFUSAL}: ambiguous applications for one Worker`);
      const artifact = componentEntries[0]![1].artifact;

      if (artifact.type !== DeploymentArtifactType.file) {
        throw new Error(
          `serverless-fn(cloudflare): expects a file artifact (bundled Worker script), received "${artifact.type}". ` +
            `The cloudflare realization deploys a script file, not a container image.`,
        );
      }

      scriptFile = artifactFilePath(artifact.uri);
      const fileBuffer = readFileSync(scriptFile);
      scriptFileSha256 = createHash("sha256").update(fileBuffer).digest("hex");
    }

    if (!scriptFile) {
      scriptContent = DEFAULT_WORKER_SCRIPT;

      if (!deploysContentAtRelease) {
        console.warn(
          `No build artifact found for Cloudflare Worker '${scriptName}'. Using placeholder script.`
        );
      }
    }

    const bindings: cloudflare.types.input.WorkersScriptBinding[] = [
      ...environmentVariables.map((env: z.infer<typeof EnvVarSchema>) => ({
        name: env.name,
        text: env.value,
        type: "plain_text" as const,
      })),
      ...(cfBindings?.r2 || []).map((binding: z.infer<typeof R2BindingSchema>) => ({
        name: binding.name,
        bucketName: binding.bucketName,
        type: "r2_bucket" as const,
      })),
      ...(cfBindings?.services || []).map((binding: z.infer<typeof WorkerServiceBindingSchema>) => ({
        name: binding.name,
        service: binding.service,
        environment: binding.environment,
        type: "service" as const,
      })),
      ...(cfBindings?.kv || []).map((binding: z.infer<typeof KVBindingSchema>) => ({
        name: binding.name,
        namespaceId: binding.namespaceId,
        type: "kv_namespace" as const,
      })),
      ...(cfBindings?.d1 || []).map((binding: z.infer<typeof D1BindingSchema>) => ({
        name: binding.name,
        id: binding.databaseId,
        type: "d1" as const,
      })),
      ...(cfBindings?.queues || []).map((binding: z.infer<typeof QueueBindingSchema>) => ({
        name: binding.name,
        queueName: binding.queueName,
        type: "queue" as const,
      })),
      ...secretRefs.map((ref: { name: string; secret_name: string }) => ({
        name: ref.name,
        text: pulumi.secret(requireSecretValue(credentials, ref.name, ref.secret_name)),
        type: SECRET_TEXT_BINDING as "secret_text",
      })),
    ];

    state.assetMode = mode;
    state.scriptSettings = {
      compatibility_date: effectiveDate,
      compatibility_flags: effectiveFlags,
      ...(deploysContentAtRelease
        ? {
            assets: {
              html_handling: assetsConfig?.htmlHandling ?? DEFAULT_HTML_HANDLING,
              not_found_handling:
                assetsConfig?.notFoundHandling ??
                (isWorkerAssets
                  ? WORKER_ASSETS_NOT_FOUND_HANDLING
                  : STATIC_SITE_NOT_FOUND_HANDLING),
            },
          }
        : {}),
      ...(secretRefs.length > 0 ? { secret_refs: secretRefs } : {}),
      bindings: [
        ...environmentVariables.map((env: z.infer<typeof EnvVarSchema>) => ({
          type: "plain_text",
          name: env.name,
          text: env.value,
        })),
        ...(cfBindings?.r2 || []).map((binding: z.infer<typeof R2BindingSchema>) => ({
          type: "r2_bucket",
          name: binding.name,
          bucket_name: binding.bucketName,
        })),
        ...(cfBindings?.services || []).map((binding: z.infer<typeof WorkerServiceBindingSchema>) => ({
          type: "service",
          name: binding.name,
          service: binding.service,
          ...(binding.environment ? { environment: binding.environment } : {}),
        })),
        ...(cfBindings?.kv || []).map((binding: z.infer<typeof KVBindingSchema>) => ({
          type: "kv_namespace",
          name: binding.name,
          namespace_id: binding.namespaceId,
        })),
        ...(cfBindings?.d1 || []).map((binding: z.infer<typeof D1BindingSchema>) => ({
          type: "d1",
          name: binding.name,
          id: binding.databaseId,
        })),
        ...(cfBindings?.queues || []).map((binding: z.infer<typeof QueueBindingSchema>) => ({
          type: "queue",
          name: binding.name,
          queue_name: binding.queueName,
        })),
      ],
    };

    const worker = new cloudflare.WorkersScript($`script`, {
      accountId: accountId,
      scriptName: scriptName,
      ...(scriptFile ? { contentFile: scriptFile, contentSha256: scriptFileSha256 } : { content: scriptContent }),
      mainModule: WORKER_MAIN_MODULE,
      compatibilityDate: effectiveDate,
      compatibilityFlags: effectiveFlags,
      bindings: bindings.length > 0 ? bindings : undefined,
      limits: cfLimits
        ? {
            cpuMs: cfLimits.cpuMs,
          }
        : undefined,
      placement: cfPlacement
        ? {
            mode: cfPlacement.mode,
          }
        : undefined,
      observability: cfObservability
        ? {
            enabled: cfObservability.enabled,
            headSamplingRate: cfObservability.headSamplingRate,
            logs: cfObservability.logs
              ? {
                  enabled: cfObservability.logs.enabled,
                  invocationLogs: cfObservability.logs.invocationLogs,
                }
              : undefined,
          }
        : undefined,
      logpush: logpush || false,
    }, deploysContentAtRelease ? { ...cfOpts, ignoreChanges: [...RELEASE_OWNED_SCRIPT_INPUTS] } : cfOpts);

    const workerSubdomain = new cloudflare.WorkersScriptSubdomain($`subdomain`, {
      accountId: accountId,
      scriptName: scriptName,
      enabled: true,
      previewsEnabled: routing?.type === "subdomain" ? routing.previewsEnabled : false,
    }, { dependsOn: [worker], ...cfOpts });

    let workerUri: pulumi.Output<string>;
    if (routing?.type === "route") {
        new cloudflare.WorkersRoute($`route`, {
          zoneId: routing.zoneId,
          pattern: routing.pattern,
          script: scriptName,
        }, { dependsOn: [worker], ...cfOpts });
        workerUri = pulumi.output(`https://${routing.pattern.replace("/*", "")}`);
    } else if (routing?.type === "customDomain") {
        new cloudflare.WorkersCustomDomain($`domain`, {
          accountId,
          zoneId: routing.zoneId,
          hostname: routing.hostname,
          service: scriptName,
        }, { dependsOn: [worker], ...cfOpts });
        workerUri = pulumi.output(`https://${routing.hostname}`);
    } else {
      workerUri = pulumi.output(`https://${scriptName}.workers.dev`);
    }

    state.workerUri = workerUri;

    return {
      id: pulumi.output(worker.id),
      name: pulumi.output(worker.scriptName),
      uri: pulumi.output(workerUri),
      latestReadyRevision: pulumi.output(worker.id),
      location: pulumi.output("edge"),
      backendServiceId: pulumi.output(undefined),
      negId: pulumi.output(undefined),
    };
  },

  allocateWithPulumiCtx: async ({ name, state }: any) => {
    if (!state.allocations) state.allocations = {};
    state.allocations[name] = {
      scriptName: state.scriptName,
      accountId: state.accountId,
      workerUri: state.workerUri,
    };
  },

  connect: (({ state, selfComponentName }: any) => [
    connectionHandler({
      interface: ServiceBindingCI,
      handler: async (_ctx: any) => {
        return {
          uri: pulumi.interpolate`service:${state.scriptName}`,
          metadata: {
            scriptName: state.scriptName,
          },
        };
      },
    }),
    connectionHandler({
      interface: HTTPPublicCI,
      handler: async (_ctx: any) => {
        return {
          uri: state.workerUri,
          metadata: {
            method: "GET" as const,
          },
        };
      },
    }),
    connectionHandler({
      interface: PublicCI,
      handler: async (_ctx: any) => {
        const allocations = (state.allocations ?? {}) as Record<string, any>;
        const allocation = allocations[selfComponentName];
        if (!allocation) {
          throw new Error(
            `serverless-fn(cloudflare): no allocation found for '${selfComponentName}' — was it allocated via allocateWithPulumiCtx?`,
          );
        }
        const host = pulumi.output(allocation.workerUri).apply((uri: string) => {
          if (!uri) return "";
          try {
            const hostname = new URL(uri).hostname;
            return hostname.startsWith("*.") ? hostname.slice(2) : hostname;
          } catch {
            return "";
          }
        });
        return {
          uri: allocation.workerUri,
          metadata: {
            appComponentType: "http-service",
            host,
            protocol: "https" as const,
            port: 443,
          },
        };
      },
    }),
  ]),

  upsertArtifacts: async ({ buildArtifacts, state, provider, deploymentConfigs, releaseIdentities }) => {
    const componentEntries = Object.entries(buildArtifacts);
    if (componentEntries.length === 0) {
      console.error("No artifacts to deploy");
      return;
    }

    if (componentEntries.length !== 1) throw new Error(`${PROOF_REFUSAL}: ambiguous applications for one Worker`);
    const [componentName, artifactInfo] = componentEntries[0]!;
    const artifact = artifactInfo.artifact;
    const proofInput = deploymentConfigs?.[componentName]?.publicReleaseProof;
    const proof = proofInput === undefined ? undefined : PublicReleaseProofSchema.parse(proofInput);
    if (proof) {
      const origin = proofOrigin(proof);
      const retainedRoute = state.publicRoute as PublicReleaseProof["route"] | undefined;
      if ((retainedRoute && (retainedRoute.zoneId !== proof.route.zoneId || retainedRoute.pattern !== proof.route.pattern)) ||
        (state.workerUri && new URL(state.workerUri as string).origin !== origin.origin)) {
        throw new Error(`${PROOF_REFUSAL}: retained route identity disagrees`);
      }
    }
    if (artifact.type !== DeploymentArtifactType.file) {
      throw new Error(
        `serverless-fn(cloudflare): expects a file artifact (bundled Worker script), received "${artifact.type}". ` +
          `The cloudflare realization deploys a script file, not a container image.`,
      );
    }

    const localFilePath = artifactFilePath(artifact.uri);
    console.error(
      `Deploying artifact: ${localFilePath} to worker: ${state.scriptName}`
    );

    if (!state.scriptSettings) {
      throw new Error(
        `serverless-fn(cloudflare): no script settings recorded for '${state.scriptName}' — ` +
          `re-provision this branch once so the worker's compatibility flags and bindings ` +
          `are carried into deploys; uploading without them would strip the live worker's settings.`,
      );
    }

    const witness = proof ? releaseWitness(localFilePath, artifact.digest, releaseIdentities?.[componentName]) : undefined;
    const credentials = provider;
    const apiBase = cloudflareApiBase(credentials as Record<string, unknown>);
    if (proof) await exactRoute(proof, state.scriptName as string, credentials.CLOUDFLARE_API_TOKEN, apiBase);
    const settings = state.scriptSettings as ScriptSettings;
    const args: DeployArgs = {
      accountId: state.accountId as string,
      scriptName: state.scriptName as string,
      apiToken: credentials.CLOUDFLARE_API_TOKEN,
      apiBase,
      artifactPath: localFilePath,
      witness,
      settings,
      bindings: deployBindings(settings, credentials),
    };
    const mode: AssetMode =
      (state.assetMode as AssetMode | undefined) ??
      (settings.assets ? "static-site" : "script");

    if (mode === "worker-assets") await deployWorkerWithAssets(args);
    else if (mode === "static-site") await deployStaticSite(args);
    else await deployScript(args);

    if (proof && witness) {
      await reconcileRoute(proof, args.scriptName, args.apiToken, apiBase);
      await observePublicRelease(proof, witness);
    }

    console.error(`Successfully deployed worker script: ${args.scriptName} (${mode})`);
  },
}, ["workers"] as const);

export default component;
