import { beforeEach, describe, expect, test } from "bun:test";
import {
  captured,
  loadCloudflareDns,
  namingTag,
  resetCaptured,
} from "./load-cloudflare-dns";

const ACTOR = { actor: "cloudflare" };

function provisionCtx(overrides: Record<string, unknown> = {}): any {
  return {
    $: namingTag,
    state: {},
    config: {
      domain: "simplefs.io",
      defaults: { proxied: true },
      records: {
        edge: { name: "*" },
        app: { name: "app", service: "sw-worker" },
      },
    },
    components: {
      edge: {
        uri: "https://worker.example",
        metadata: { host: "simplefs.io", protocol: "https", port: 443 },
      },
    },
    provider: {
      CLOUDFLARE_API_TOKEN: "cf-token",
      CLOUDFLARE_ACCOUNT_ID: "cf-account",
    },
    actor: ACTOR,
    ...overrides,
  };
}

describe("cloudflare-dns provision contract", () => {
  beforeEach(resetCaptured);

  test("returns results keyed by component names only", async () => {
    const register = (await loadCloudflareDns()).default;
    const provision = register.getProvision("cloudflare")!;
    const results = await provision(provisionCtx());
    expect(Object.keys(results)).toEqual(["edge"]);
    expect(captured.dnsRecords.length).toBe(1);
    expect(captured.workerCustomDomains.length).toBe(1);
  });

  test("acts through the injected convergence actor", async () => {
    const register = (await loadCloudflareDns()).default;
    const provision = register.getProvision("cloudflare")!;
    await provision(provisionCtx());
    expect(captured.cloudflareProviders.length).toBe(0);
    for (const record of captured.dnsRecords) expect(record.opts?.provider).toBe(ACTOR);
    for (const domain of captured.workerCustomDomains) expect(domain.opts?.provider).toBe(ACTOR);
  });
});
