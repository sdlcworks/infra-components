import { describe, expect, test } from "bun:test";
import { resolveCapacity, type StarterCapacity } from "../../organization-integrations/starter-agent-runtime/catalogue";
import type { Material } from "../../organization-integrations/starter-agent-runtime/harness/face";
import { seed, type Seeded } from "../../organization-integrations/starter-agent-runtime/harness/seeding";

const AGENT = "0197f3c2-7a51-7c33-9f0e-3b1f0e6a9d42";
const paths = { workspace: "/work/a", configDir: "/home/agents/a/config", charterFile: "/home/agents/a/charter.md", permissionsFile: "/home/agents/a/permissions.json" };
const opts = { paths, starterCognitionUrl: "http://127.0.0.1:3775" };
const openrouter: Material = { provider_label: "openrouter", revision: "r1", credential: { OPENROUTER_API_KEY: "or-key" } };
const anthropic: Material = { provider_label: "anthropic", revision: "r1", credential: { ANTHROPIC_API_KEY: "an-key" } };

const capacityOf = (configuration: unknown): StarterCapacity => {
  const resolved = resolveCapacity(configuration);
  if (!resolved.ok) throw new Error("capacity");
  return resolved.capacity;
};
const environmentOf = ({ instance }: Seeded) => Object.fromEntries(instance.environment.map(({ name, value }) => [name, value]));
const TIERS = ["ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"];

describe("seeding", () => {
  test("anthropic speaks the bound model under the lease alone", () => {
    const seeded = seed(AGENT, anthropic, capacityOf({ max_output_tokens: 64000 }), { ...opts, openrouterWireModel: "z-ai/glm-5.3" });
    const environment = environmentOf(seeded);
    expect(seeded.model).toBe("claude-opus-5-5");
    expect(environment.ANTHROPIC_API_KEY).toBe("an-key");
    expect("ANTHROPIC_AUTH_TOKEN" in environment || "ANTHROPIC_BASE_URL" in environment).toBe(false);
    expect(environment.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("64000");
    expect(seeded.instance.environment.find(({ name }) => name === "ANTHROPIC_API_KEY")!.sensitive).toBe(true);
  });

  test("openrouter speaks the elected wire model under the lease, with no other credential", () => {
    const seeded = seed(AGENT, openrouter, capacityOf({ max_output_tokens: 64000 }), { ...opts, openrouterWireModel: "z-ai/glm-5.3" });
    const environment = environmentOf(seeded);
    expect(seeded.model).toBe("z-ai/glm-5.3");
    expect(seeded.instance.config.customModels).toEqual(["z-ai/glm-5.3"]);
    for (const tier of TIERS) expect(environment[tier]).toBe("z-ai/glm-5.3");
    expect(environment.ANTHROPIC_BASE_URL).toBe("https://openrouter.ai/api");
    expect(environment.ANTHROPIC_AUTH_TOKEN).toBe("or-key");
    expect(environment.ANTHROPIC_API_KEY).toBe("");
    expect(environment.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("16000");
  });

  test("without an election openrouter maps the bound model", () => {
    expect(seed(AGENT, openrouter, capacityOf({}), opts).model).toBe("anthropic/claude-opus-5.5");
    expect(seed(AGENT, openrouter, capacityOf({ model: "claude-opus-5" }), opts).model).toBe("anthropic/claude-opus-5");
  });

  test("starter speaks to the loopback endpoint and holds no provider credential", () => {
    const seeded = seed(AGENT, { provider_label: "starter", revision: "r", credential: null }, capacityOf({}), opts);
    const environment = environmentOf(seeded);
    expect(seeded.model).toBe("starter");
    expect(environment.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:3775");
    expect(environment.ANTHROPIC_AUTH_TOKEN).toBe("starter");
    expect(environment.ANTHROPIC_API_KEY).toBe("");
  });

  test("a changed revision or ceiling names a different instance, at most 64 characters", () => {
    const base = seed(AGENT, openrouter, capacityOf({}), opts).instanceId;
    expect(seed(AGENT, openrouter, capacityOf({}), opts).instanceId).toBe(base);
    const revised = seed(AGENT, { ...openrouter, revision: "r2" }, capacityOf({}), opts).instanceId;
    const lowered = seed(AGENT, openrouter, capacityOf({ max_output_tokens: 2048 }), opts).instanceId;
    expect(new Set([base, revised, lowered]).size).toBe(3);
    for (const instanceId of [base, revised, lowered]) {
      expect(instanceId).toMatch(new RegExp(`^agent-${AGENT}-[0-9a-f]{12}$`));
      expect(instanceId.length).toBeLessThanOrEqual(64);
    }
  });

  test("the launch arguments carry the closed tool list and dontAsk", () => {
    expect(seed(AGENT, anthropic, capacityOf({}), opts).instance.config).toMatchObject({
      homePath: paths.configDir,
      launchArgs: `--tools Read,Edit,Write,Glob,Grep --permission-mode dontAsk --settings ${paths.permissionsFile} --append-system-prompt-file ${paths.charterFile}`,
    });
  });
});
