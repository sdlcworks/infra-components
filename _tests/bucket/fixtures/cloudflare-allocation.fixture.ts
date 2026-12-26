import { expect, test, beforeEach, mock } from "bun:test";
import { captured, resetCaptured, namingTag } from "../../pulumi-cloud-mocks";
const ACTOR = { actor: "cloudflare" };
const allocate = async (
  name = "first",
  publicAccess = false,
  credentials: Record<string, string> = {
    CLOUDFLARE_API_TOKEN: "synthetic-scoped",
    CLOUDFLARE_ACCOUNT_ID: "account",
  },
) => {
  const component = (await import("../../../bucket/index")).default;
  const state: any = {};
  await component.providers.cloudflare.allocateWithPulumiCtx!({
    name,
    deploymentConfig: { name: `bucket-${name}`, publicAccess },
    state,
    $: namingTag,
    provider: credentials,
    actor: ACTOR,
  } as any);
  return state;
};
beforeEach(resetCaptured);
test("private allocation acts through the injected actor", async () => {
  const state = await allocate();
  expect(captured.r2Buckets[0].opts?.provider).toBe(ACTOR);
  expect(captured.cloudflareProviders).toHaveLength(0);
  expect(captured.r2Domains).toHaveLength(0);
  expect(state.allocations.first.bucketName).toBe("bucket-first");
});
test("public domain shares the bucket actor and dependency", async () => {
  await allocate("public", true);
  expect(captured.r2Domains[0].opts?.provider).toBe(ACTOR);
  expect(captured.r2Domains[0].opts?.dependsOn).toHaveLength(1);
});
test("every allocation acts through the one actor", async () => {
  for (const n of ["one", "two", "three"]) await allocate(n);
  expect(captured.r2Buckets).toHaveLength(3);
  for (const bucket of captured.r2Buckets) expect(bucket.opts?.provider).toBe(ACTOR);
  expect(captured.cloudflareProviders).toHaveLength(0);
});

mock.module("@pulumi/aws", () => ({s3:{}}));
