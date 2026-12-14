import Anthropic from "@anthropic-ai/sdk";
import type { StarterCapacity } from "../catalogue.ts";
import type { ReasoningTurn } from "./context.ts";
import type { ActOutcome } from "./platform.ts";

export type Material = { provider_label: string; revision: string; credential: Record<string, unknown> | null };

export type CognitionAnswer =
  | { outcome: "answered"; text: string; model: string; consumption?: { input_tokens: number; output_tokens: number } }
  | { outcome: "refused-by-model" }
  | { outcome: "credential-refused" }
  | { outcome: "unavailable"; detail: string };

export type ModelTool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: { type: "ephemeral" };
};

export type Acting = {
  tools: ModelTool[];
  act(tool: string, input: unknown): Promise<ActOutcome>;
};

export interface Cognition {
  think(turn: ReasoningTurn, capacity: StarterCapacity, material: Material, acting?: Acting): Promise<CognitionAnswer>;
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
const TOOL_USE = "tool_use";
export const ACT_ROUNDS_LIMIT = 16;
export const ACT_RESULT_CHARACTER_LIMIT = 60_000;
export const ACT_ROUNDS_EXHAUSTED_NOTICE = `I stopped after ${ACT_ROUNDS_LIMIT} rounds of platform acts without finishing. Ask me to continue and I will pick up from what is now in the thread.`;
const TRUNCATION_MARK = "\n[truncated]";

export const starterCognitionText = (turn: ReasoningTurn) =>
  `Starter runtime here. I read ${turn.messageCount} message(s) in this thread; the latest says: "${turn.lastUserText.slice(0, LAST_USER_TEXT_LIMIT)}"`;

const starterCognition: Cognition = {
  think: async (turn) => ({ outcome: "answered", text: starterCognitionText(turn), model: STARTER_MODEL }),
};

type ModelBlock = { type: string; text?: string; id?: string; name?: string; input?: unknown };

type ModelAnswer = {
  model: string;
  stop_reason: string | null;
  content: ModelBlock[];
  usage: { input_tokens: number; output_tokens: number };
};

type Exchange = { role: "user" | "assistant"; content: unknown };
type Round = { messages: Exchange[]; tools?: ModelTool[] };
type Send = (round: Round) => Promise<ModelAnswer>;
type CreateParams = Parameters<Anthropic["messages"]["create"]>[0];
type StreamParams = Parameters<Anthropic["messages"]["stream"]>[0];
type BetaCreateParams = Parameters<Anthropic["beta"]["messages"]["create"]>[0];
type BetaStreamParams = Parameters<Anthropic["beta"]["messages"]["stream"]>[0];

const textOf = (answer: ModelAnswer) =>
  answer.content.flatMap((block) => block.type === "text" && block.text !== undefined ? [block.text] : []).join("");

const bounded = (text: string) =>
  text.length > ACT_RESULT_CHARACTER_LIMIT ? `${text.slice(0, ACT_RESULT_CHARACTER_LIMIT)}${TRUNCATION_MARK}` : text;

async function converse(turn: ReasoningTurn, send: Send, acting?: Acting): Promise<CognitionAnswer> {
  const messages: Exchange[] = turn.messages.map((message) => ({ role: message.role, content: message.text }));
  const tools = acting !== undefined && acting.tools.length > 0 ? acting.tools : undefined;
  const consumption = { input_tokens: 0, output_tokens: 0 };
  for (let round = 0; ; round += 1) {
    let response: ModelAnswer;
    try {
      response = await send({ messages, ...(tools ? { tools } : {}) });
    } catch (error) {
      if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
        return { outcome: "credential-refused" };
      }
      if (error instanceof Anthropic.APIError) return { outcome: "unavailable", detail: error.message };
      throw error;
    }
    consumption.input_tokens += response.usage.input_tokens;
    consumption.output_tokens += response.usage.output_tokens;
    if (response.stop_reason === REFUSAL_STOP_REASON) return { outcome: "refused-by-model" };
    const uses = response.content.filter((block) => block.type === TOOL_USE);
    if (acting === undefined || response.stop_reason !== TOOL_USE || uses.length === 0) {
      return { outcome: "answered", text: textOf(response), model: response.model, consumption };
    }
    if (round >= ACT_ROUNDS_LIMIT) {
      const partial = textOf(response).trim();
      const text = partial.length > 0 ? `${partial}\n\n${ACT_ROUNDS_EXHAUSTED_NOTICE}` : ACT_ROUNDS_EXHAUSTED_NOTICE;
      return { outcome: "answered", text, model: response.model, consumption };
    }
    messages.push({ role: "assistant", content: response.content });
    const results = [];
    for (const use of uses) {
      const outcome = await acting.act(String(use.name), use.input ?? {});
      results.push({
        type: "tool_result",
        tool_use_id: use.id,
        content: bounded(outcome.text),
        ...(outcome.refused ? { is_error: true } : {}),
      });
    }
    messages.push({ role: "user", content: results });
  }
}

function anthropicCognition(anthropicFetch?: typeof fetch): Cognition {
  return {
    think: async (turn, capacity, material, acting) => {
      const client = new Anthropic({
        apiKey: String(material.credential?.[ANTHROPIC_KEY_ELEMENT]),
        fetch: anthropicFetch,
        maxRetries: MAX_RETRIES,
      });
      const streamed = capacity.max_output_tokens > STREAMING_THRESHOLD_TOKENS;
      const send: Send = async (round) => {
        const request = {
          model: capacity.model,
          max_tokens: capacity.max_output_tokens,
          system: turn.system,
          messages: round.messages,
          ...(round.tools ? { tools: round.tools } : {}),
          thinking: { type: "adaptive" as const },
          output_config: { effort: capacity.effort },
        };
        if (capacity.refusal_fallback) {
          const params = { ...request, betas: [SERVER_SIDE_FALLBACK_BETA], fallbacks: DEFAULT_FALLBACKS };
          const answer = streamed
            ? await client.beta.messages.stream(params as unknown as BetaStreamParams).finalMessage()
            : await client.beta.messages.create(params as unknown as BetaCreateParams);
          return answer as unknown as ModelAnswer;
        }
        const answer = streamed
          ? await client.messages.stream(request as unknown as StreamParams).finalMessage()
          : await client.messages.create(request as unknown as CreateParams);
        return answer as unknown as ModelAnswer;
      };
      return converse(turn, send, acting);
    },
  };
}

export function openrouterModelId(model: string): string {
  const versioned = model.match(/^claude-(.+)-(\d+)-(\d+)$/);
  if (versioned) return `anthropic/claude-${versioned[1]}-${versioned[2]}.${versioned[3]}`;
  return `anthropic/${model}`;
}

function openrouterCognition(wireFetch?: typeof fetch, wireModel?: string): Cognition {
  return {
    think: async (turn, capacity, material, acting) => {
      const client = new Anthropic({
        apiKey: String(material.credential?.[OPENROUTER_KEY_ELEMENT]),
        baseURL: OPENROUTER_BASE_URL,
        fetch: wireFetch,
        maxRetries: MAX_RETRIES,
      });
      const send: Send = async (round) => {
        const answer = await client.messages.create({
          model: wireModel ?? openrouterModelId(capacity.model),
          max_tokens: Math.min(capacity.max_output_tokens, OPENROUTER_MAX_OUTPUT_TOKENS),
          system: turn.system,
          messages: round.messages,
          ...(round.tools ? { tools: round.tools } : {}),
        } as unknown as CreateParams);
        return answer as unknown as ModelAnswer;
      };
      return converse(turn, send, acting);
    },
  };
}

export function cognitionFor(
  providerLabel: string,
  opts?: { anthropicFetch?: typeof fetch; openrouterWireModel?: string },
): Cognition | null {
  if (providerLabel === STARTER_LABEL) return starterCognition;
  if (providerLabel === ANTHROPIC_LABEL) return anthropicCognition(opts?.anthropicFetch);
  if (providerLabel === OPENROUTER_LABEL) return openrouterCognition(opts?.anthropicFetch, opts?.openrouterWireModel);
  return null;
}
