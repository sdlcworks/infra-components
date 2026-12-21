import { beforeEach, expect, mock, test } from "bun:test";

type Construction = { pkg: string; name: string; args: Record<string, unknown>; opts: unknown; instance: object };
const constructions: Construction[] = [];

const recordingProvider = (pkg: string) => ({
  Provider: class {
    constructor(name: string, args: Record<string, unknown>, opts?: unknown) {
      constructions.push({ pkg, name, args, opts, instance: this });
    }
  },
});

mock.module("@pulumi/aws", () => recordingProvider("aws"));
mock.module("@pulumi/gcp", () => recordingProvider("gcp"));
mock.module("@pulumi/cloudflare", () => recordingProvider("cloudflare"));
mock.module("@pulumi/hcloud", () => recordingProvider("hcloud"));
mock.module("@pulumi/mongodbatlas", () => recordingProvider("mongodbatlas"));
mock.module("@pulumi/pulumi", () => ({}));
mock.module("../../../_internal/gcp-helpers", () => ({ mintGcpAccessToken: async () => "t" }));

const declaration = async (label: string) => (await import(`../../../providers/${label}/index`)).default;

const initialized = async (label: string, material: Record<string, string>) => {
  const result = await (await declaration(label)).initialize(material, {} as any);
  expect(result.outcome).toBe("initialized");
  return result.world;
};

type Credentialed = { label: string; pkg: string; material: Record<string, string>; args: Record<string, unknown> };

const credentialed: Credentialed[] = [
  {
    label: "aws",
    pkg: "aws",
    material: { AWS_ACCESS_KEY_ID: "ak", AWS_SECRET_ACCESS_KEY: "sk", AWS_SESSION_TOKEN: "st", AWS_REGION: "ap-south-1" },
    args: { accessKey: "ak", secretKey: "sk", token: "st", region: "ap-south-1" },
  },
  {
    label: "gcloud",
    pkg: "gcp",
    material: { GCP_PROJECT_ID: "proj", GCP_SERVICE_ACCOUNT_KEY: "{}", GCP_REGION: "asia-south1" },
    args: { project: "proj", credentials: "{}", region: "asia-south1" },
  },
  {
    label: "cloudflare",
    pkg: "cloudflare",
    material: { CLOUDFLARE_API_TOKEN: "cf", CLOUDFLARE_ACCOUNT_ID: "acct" },
    args: { apiToken: "cf" },
  },
  {
    label: "hetzner",
    pkg: "hcloud",
    material: { HCLOUD_TOKEN: "hz" },
    args: { token: "hz" },
  },
  {
    label: "mongodbatlas",
    pkg: "mongodbatlas",
    material: { MONGODB_ATLAS_PUBLIC_KEY: "pub", MONGODB_ATLAS_PRIVATE_KEY: "priv", MONGODB_ATLAS_ORG_ID: "org" },
    args: { publicKey: "pub", privateKey: "priv" },
  },
];

const worldOnly = [
  "azure", "discord", "github", "gitlab", "google-workspace", "local-linux", "local-macos", "machine-local", "npm",
  "slack", "tailscale",
];

beforeEach(() => {
  constructions.length = 0;
});

test("each credentialed declaration constructs its actor from the initialized world under the engine identity", async () => {
  for (const { label, pkg, material, args } of credentialed) {
    const world = await initialized(label, material);
    constructions.length = 0;
    const actor = (await declaration(label)).constructActor(world, { name: "sdlc-actor-x" });
    expect(constructions).toHaveLength(1);
    const [construction] = constructions;
    expect(actor).toBe(construction.instance);
    expect(construction.pkg).toBe(pkg);
    expect(construction.name).toBe("sdlc-actor-x");
    expect(construction.opts).toBeUndefined();
    expect(construction.args).toEqual(args);
  }
});

test("optional world fields reach the actor as undefined", async () => {
  const awsWorld = await initialized("aws", { AWS_ACCESS_KEY_ID: "ak", AWS_SECRET_ACCESS_KEY: "sk", AWS_REGION: "ap-south-1" });
  (await declaration("aws")).constructActor(awsWorld, { name: "a" });
  expect(Object.keys(constructions[0].args)).toContain("token");
  expect(constructions[0].args).toEqual({ accessKey: "ak", secretKey: "sk", token: undefined, region: "ap-south-1" });

  const gcloudWorld = await initialized("gcloud", { GCP_PROJECT_ID: "proj", GCP_SERVICE_ACCOUNT_KEY: "{}" });
  (await declaration("gcloud")).constructActor(gcloudWorld, { name: "g" });
  expect(Object.keys(constructions[1].args)).toContain("region");
  expect(constructions[1].args).toEqual({ project: "proj", credentials: "{}", region: undefined });
});

test("world-only declarations construct no actor", async () => {
  for (const label of worldOnly) {
    expect((await declaration(label)).constructActor({}, { name: "n" })).toBeUndefined();
  }
  expect(constructions).toHaveLength(0);
});

test("initialization and capability validation never construct an actor", async () => {
  for (const { label, material } of credentialed) await initialized(label, material);
  expect(constructions).toHaveLength(0);
});
