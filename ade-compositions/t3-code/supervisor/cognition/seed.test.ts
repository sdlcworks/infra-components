// sdlc:claim rel:env:platform-intent-surface=provided-cognition-facet=ade-compositions/t3-code
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ProviderEnvironmentSeeder } from "./env-seeder.ts";
import { FacetError, parseCarriage } from "./seed.ts";

const LATER = Date.parse("2026-12-22T01:00:00Z") / 1000;
const RELAY = { baseUrl: "http://127.0.0.1:40000/api/v1", standIn: "stand-in" };
const SEEDED = {
  OPENROUTER_API_KEY: "stand-in",
  OPENCODE_CONFIG_CONTENT: "{\"providers\":{\"openrouter\":{\"settings\":{\"baseURL\":\"http://127.0.0.1:40000/api/v1\"}}}}",
};

function carriage(value: unknown): string {
  return JSON.stringify({
    source: "provided-cognition", sourceIdentity: "issuance-1", expiresAt: "2026-12-22T01:00:00Z",
    value: typeof value === "string" ? value : JSON.stringify(value),
  });
}

function refused(text: string, reason: string): void {
  assert.throws(() => parseCarriage(text), (error: unknown) => error instanceof FacetError && error.message === reason);
}

test("seeds OpenCode from the canonical facet inside its carriage", async t => {
  const home = await mkdtemp(join(tmpdir(), "seed-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "userdata"), { recursive: true });
  await writeFile(join(home, "userdata/settings.json"), JSON.stringify({ theme: "dark", providerInstances: { mine: { driver: "claudeAgent" } } }));
  const facet = parseCarriage(carriage({ provider: "openrouter", access_token: "sk-or-1", expires_at_unix: LATER }));
  assert.deepEqual(facet, { provider: "openrouter", access_token: "sk-or-1", expires_at_unix: LATER });
  const seeder = new ProviderEnvironmentSeeder(home, RELAY);
  assert.equal(await seeder.apply(facet!), true);
  assert.deepEqual(seeder.environment(), SEEDED);
  const settings = JSON.parse(await readFile(join(home, "userdata/settings.json"), "utf8"));
  assert.equal(settings.theme, "dark");
  assert.deepEqual(settings.providerInstances, {
    mine: { driver: "claudeAgent" },
    "provided-openrouter": { driver: "opencode", displayName: "SDLC-provided", enabled: true },
  });
  assert.deepEqual(settings.defaultModelSelection, { instanceId: "provided-openrouter", model: "openrouter/anthropic/claude-sonnet-5.5" });
  assert.ok(!JSON.stringify(settings).includes("sk-or-1"));
  assert.equal(await seeder.apply(facet!), false);
});

test("a default model the person already chose is kept", async t => {
  const home = await mkdtemp(join(tmpdir(), "seed-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "userdata"), { recursive: true });
  const chosen = { instanceId: "mine", model: "claude-opus" };
  await writeFile(join(home, "userdata/settings.json"), JSON.stringify({ defaultModelSelection: chosen }));
  await new ProviderEnvironmentSeeder(home, RELAY).apply({ provider: "openrouter", access_token: "sk-1", expires_at_unix: LATER });
  const settings = JSON.parse(await readFile(join(home, "userdata/settings.json"), "utf8"));
  assert.deepEqual(settings.defaultModelSelection, chosen);
  assert.ok(Object.hasOwn(settings.providerInstances, "provided-openrouter"));
});

test("refuses the retired facets-array shape as facet-malformed", () => {
  refused(carriage({ facets: [{ provider: "openrouter", api_key: "sk" }] }), "facet-malformed");
  refused(JSON.stringify({ facets: [{ provider: "openrouter", api_key: "sk" }] }), "facet-malformed");
  refused(carriage("not json"), "facet-malformed");
  refused(carriage({ provider: "anthropic", access_token: "sk", expires_at_unix: LATER }), "facet-provider-unsupported");
});

test("an absent facet seeds nothing", () => {
  assert.equal(parseCarriage(""), null);
  assert.equal(parseCarriage("\n"), null);
});

test("a rotated access token changes nothing the orchestrator was started with", async t => {
  const home = await mkdtemp(join(tmpdir(), "seed-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const seeder = new ProviderEnvironmentSeeder(home, RELAY);
  await seeder.apply({ provider: "openrouter", access_token: "sk-1", expires_at_unix: LATER });
  assert.equal(await seeder.apply({ provider: "openrouter", access_token: "sk-2", expires_at_unix: LATER }), false);
  assert.deepEqual(seeder.environment(), SEEDED);
});
