import Anthropic from "@anthropic-ai/sdk";
import type { StarterCapacity } from "../catalogue.ts";
import type { ReasoningTurn } from "./context.ts";

export type Material = { provider_label: string; revision: string; credential: Record<string, unknown> | null };

export type CognitionAnswer =
  | { outcome: "answered"; text: string; model: string; consumption?: { input_tokens: number; output_tokens: number } }
  | { outcome: "refused-by-model" }
  | { outcome: "credential-refused" }
  | { outcome: "unavailable"; detail: string };

export interface Cognition {
  think(turn: ReasoningTurn, capacity: StarterCapacity, material: Material): Promise<CognitionAnswer>;
}

export const ANTHROPIC_LABEL = "anthropic";
export const OPENROUTER_LABEL = "openrouter";
export const STARTER_LABEL = "starter";
export const STARTER_MODEL = "starter";
const ANTHROPIC_KEY_ELEMENT = "ANTHROPIC_API_KEY";
const OPENROUTER_KEY_ELEMENT = "OPENROUTER_API_KEY";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api";
const OPENROUTER_MAX_OUTPUT_TOKENS = 16000;
const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";
const DEFAULT_FALLBACKS = "default" as const;
const STREAMING_THRESHOLD_TOKENS = 16000;
const MAX_RETRIES = 2;
const REFUSAL_STOP_REASON = "refusal";
const LAST_USER_TEXT_LIMIT = 200;

export const starterCognitionText = (turn: ReasoningTurn) =>
  `Starter runtime here. I read ${turn.messageCount} message(s) in this thread; the latest says: "${turn.lastUserText.slice(0, LAST_USER_TEXT_LIMIT)}"`;

const starterCognition: Cognition = {
  think: async (turn) => ({ outcome: "answered", text: starterCognitionText(turn), model: STARTER_MODEL }),
};

type ModelAnswer = {
  model: string;
  stop_reason: string | null;
  content: Array<{ type: string; text?: string }>;
  usage: { input_tokens: number; output_tokens: number };
};

function anthropicCognition(anthropicFetch?: typeof fetch): Cognition {
  return {
    think: async (turn, capacity, material) => {
      const client = new Anthropic({
        apiKey: String(material.credential?.[ANTHROPIC_KEY_ELEMENT]),
        fetch: anthropicFetch,
        maxRetries: MAX_RETRIES,
      });
      const request = {
        model: capacity.model,
        max_tokens: capacity.max_output_tokens,
        system: turn.system,
        messages: turn.messages.map((message) => ({ role: message.role, content: message.text })),
        thinking: { type: "adaptive" as const },
        output_config: { effort: capacity.effort },
      };
      const streamed = capacity.max_output_tokens > STREAMING_THRESHOLD_TOKENS;
      let response: ModelAnswer;
      try {
        if (capacity.refusal_fallback) {
          const params = { ...request, betas: [SERVER_SIDE_FALLBACK_BETA], fallbacks: DEFAULT_FALLBACKS };
          response = streamed
            ? await client.beta.messages.stream(params).finalMessage()
            : await client.beta.messages.create(params);
        } else {
          response = streamed
            ? await client.messages.stream(request).finalMessage()
            : await client.messages.create(request);
        }
      } catch (error) {
        if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
          return { outcome: "credential-refused" };
        }
        if (error instanceof Anthropic.APIError) return { outcome: "unavailable", detail: error.message };
        throw error;
      }
      if (response.stop_reason === REFUSAL_STOP_REASON) return { outcome: "refused-by-model" };
      return {
        outcome: "answered",
        text: response.content.flatMap((block) => block.type === "text" && block.text !== undefined ? [block.text] : []).join(""),
        model: response.model,
        consumption: { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens },
      };
    },
  };
}

export function openrouterModelId(model: string): string {
  const versioned = model.match(/^claude-(.+)-(\d+)-(\d+)$/);
  if (versioned) return `anthropic/claude-${versioned[1]}-${versioned[2]}.${versioned[3]}`;
  return `anthropic/${model}`;
}

function openrouterCognition(wireFetch?: typeof fetch): Cognition {
  return {
    think: async (turn, capacity, material) => {
      const client = new Anthropic({
        apiKey: String(material.credential?.[OPENROUTER_KEY_ELEMENT]),
        baseURL: OPENROUTER_BASE_URL,
        fetch: wireFetch,
        maxRetries: MAX_RETRIES,
      });
      let response: ModelAnswer;
      try {
        response = await client.messages.create({
          model: openrouterModelId(capacity.model),
          max_tokens: Math.min(capacity.max_output_tokens, OPENROUTER_MAX_OUTPUT_TOKENS),
          system: turn.system,
          messages: turn.messages.map((message) => ({ role: message.role, content: message.text })),
        });
      } catch (error) {
        if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
          return { outcome: "credential-refused" };
        }
        if (error instanceof Anthropic.APIError) return { outcome: "unavailable", detail: error.message };
        throw error;
      }
      if (response.stop_reason === REFUSAL_STOP_REASON) return { outcome: "refused-by-model" };
      return {
        outcome: "answered",
        text: response.content.flatMap((block) => block.type === "text" && block.text !== undefined ? [block.text] : []).join(""),
        model: response.model,
        consumption: { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens },
      };
    },
  };
}

export function cognitionFor(providerLabel: string, opts?: { anthropicFetch?: typeof fetch }): Cognition | null {
  if (providerLabel === STARTER_LABEL) return starterCognition;
  if (providerLabel === ANTHROPIC_LABEL) return anthropicCognition(opts?.anthropicFetch);
  if (providerLabel === OPENROUTER_LABEL) return openrouterCognition(opts?.anthropicFetch);
  return null;
}
