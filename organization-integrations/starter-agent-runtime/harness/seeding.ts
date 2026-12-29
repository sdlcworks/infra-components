import { createHash } from "node:crypto";
import type { StarterCapacity } from "../catalogue.ts";
import type { Material } from "./face.ts";

export type AgentPaths = { workspace: string; configDir: string; charterFile: string; permissionsFile: string };
export type ProviderInstance = {
  driver: "claudeAgent";
  displayName: string;
  enabled: true;
  environment: { name: string; value: string; sensitive: boolean }[];
  config: { homePath: string; launchArgs: string; customModels: string[] };
};
export type Seeded = { instanceId: string; instance: ProviderInstance; model: string };
export type SeedOptions = { paths: AgentPaths; openrouterWireModel?: string; starterCognitionUrl: string };

export const ANTHROPIC_LABEL = "anthropic";
export const OPENROUTER_LABEL = "openrouter";
export const STARTER_LABEL = "starter";
export const STARTER_MODEL = "starter";
export const SUPPORTED_LABELS: readonly string[] = [ANTHROPIC_LABEL, OPENROUTER_LABEL, STARTER_LABEL];

const KEY_VARIABLE = "ANTHROPIC_API_KEY";
const BEARER_VARIABLE = "ANTHROPIC_AUTH_TOKEN";
const BASE_URL_VARIABLE = "ANTHROPIC_BASE_URL";
const OPENROUTER_KEY_ELEMENT = "OPENROUTER_API_KEY";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api";
const OPENROUTER_MAX_OUTPUT_TOKENS = 16000;
const SEEDING_DIGEST_LENGTH = 12;
const SENSITIVE = new Set([KEY_VARIABLE, BEARER_VARIABLE]);
const MODEL_TIERS = ["OPUS", "SONNET", "HAIKU"] as const;

const DRIVER_ENVIRONMENT = {
  CLAUDE_CODE_MAX_RETRIES: "4",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false",
  ENABLE_TOOL_SEARCH: "false",
  MAX_MCP_OUTPUT_TOKENS: "50000",
};

// THREAD_SUBSTRATE_BOUND: a thread reads and writes its own workspace and invokes its own mounted acts, nothing else.
const SUBSTRATE_TOOLS = "Read,Edit,Write,Glob,Grep";
const UNLISTED_IS_REFUSED = "dontAsk";

type Wire = { model: string; maxOutputTokens: number; environment: Record<string, string> };

export function openrouterModelId(model: string): string {
  const versioned = model.match(/^claude-(.+)-(\d+)-(\d+)$/);
  if (versioned) return `anthropic/claude-${versioned[1]}-${versioned[2]}.${versioned[3]}`;
  return `anthropic/${model}`;
}

function wireOf(material: Material, capacity: StarterCapacity, opts: SeedOptions): Wire {
  switch (material.provider_label) {
    case ANTHROPIC_LABEL:
      return {
        model: capacity.model,
        maxOutputTokens: capacity.max_output_tokens,
        environment: { [KEY_VARIABLE]: String(material.credential?.[KEY_VARIABLE]) },
      };
    case OPENROUTER_LABEL:
      return {
        model: opts.openrouterWireModel ?? openrouterModelId(capacity.model),
        maxOutputTokens: Math.min(capacity.max_output_tokens, OPENROUTER_MAX_OUTPUT_TOKENS),
        environment: {
          [BASE_URL_VARIABLE]: OPENROUTER_BASE_URL,
          [BEARER_VARIABLE]: String(material.credential?.[OPENROUTER_KEY_ELEMENT]),
          [KEY_VARIABLE]: "",
        },
      };
    case STARTER_LABEL:
      return {
        model: STARTER_MODEL,
        maxOutputTokens: capacity.max_output_tokens,
        environment: { [BASE_URL_VARIABLE]: opts.starterCognitionUrl, [BEARER_VARIABLE]: STARTER_LABEL, [KEY_VARIABLE]: "" },
      };
    default:
      throw new Error(`cognition-provider-unsupported:${material.provider_label}`);
  }
}

export function seed(agentId: string, material: Material, capacity: StarterCapacity, opts: SeedOptions): Seeded {
  const { model, maxOutputTokens, environment } = wireOf(material, capacity, opts);
  const digest = createHash("sha256")
    .update(JSON.stringify([material.provider_label, material.revision, model, maxOutputTokens]))
    .digest("hex")
    .slice(0, SEEDING_DIGEST_LENGTH);
  const variables = {
    ...environment,
    ...DRIVER_ENVIRONMENT,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOutputTokens),
    ...Object.fromEntries(MODEL_TIERS.map((tier) => [`ANTHROPIC_DEFAULT_${tier}_MODEL`, model])),
  };
  const { paths } = opts;
  return {
    instanceId: `agent-${agentId}-${digest}`,
    model,
    instance: {
      driver: "claudeAgent",
      displayName: agentId,
      enabled: true,
      environment: Object.entries(variables).map(([name, value]) => ({ name, value, sensitive: SENSITIVE.has(name) })),
      config: {
        homePath: paths.configDir,
        launchArgs: [
          "--tools", SUBSTRATE_TOOLS,
          "--permission-mode", UNLISTED_IS_REFUSED,
          "--settings", paths.permissionsFile,
          "--append-system-prompt-file", paths.charterFile,
        ].join(" "),
        customModels: [model],
      },
    },
  };
}
