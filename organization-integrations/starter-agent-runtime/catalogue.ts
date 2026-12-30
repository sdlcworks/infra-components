import { z } from "zod";

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

const MODEL_SHAPE = {
  context_window_tokens: 1_000_000,
  max_output_tokens: 128_000,
  input_modalities: ["text", "image"],
  effort_levels: [...EFFORT_LEVELS],
} as const;

export const STARTER_MODELS = [
  { id: "claude-opus-5-5", title: "Claude Opus 5.5", ...MODEL_SHAPE, refusal_fallback: false },
  { id: "claude-fable-5-2", title: "Claude Fable 5.2", ...MODEL_SHAPE, refusal_fallback: false },
  { id: "claude-sonnet-5-5", title: "Claude Sonnet 5.5", ...MODEL_SHAPE, refusal_fallback: false },
  { id: "claude-opus-5", title: "Claude Opus 5", ...MODEL_SHAPE, refusal_fallback: false },
  { id: "claude-haiku-5-5", title: "Claude Haiku 5.5", ...MODEL_SHAPE, refusal_fallback: false },
] as const;

export const DEFAULT_MODEL = "claude-opus-5-5";
export const DEFAULT_EFFORT: EffortLevel = "medium";
export const DEFAULT_MAX_OUTPUT_TOKENS = 16000;
export const DEFAULT_HISTORY_WINDOW_MESSAGES = 200;
export const BIND_CONFIGURATION_NONCONFORMING = "bind-configuration-nonconforming";

const modelLiterals = STARTER_MODELS.map((model) =>
  z.literal(model.id).meta({
    title: model.title,
    "x-sdlc-model": {
      context_window_tokens: model.context_window_tokens,
      max_output_tokens: model.max_output_tokens,
      input_modalities: [...model.input_modalities],
      effort_levels: [...model.effort_levels],
      refusal_fallback: model.refusal_fallback,
    },
  })
) as unknown as [z.ZodLiteral<string>, z.ZodLiteral<string>, ...z.ZodLiteral<string>[]];

export const starterBindConfigurationSchema = z.object({
  model: z.union(modelLiterals).optional().meta({
    description: "The Claude model the agent reasons with.",
    default: DEFAULT_MODEL,
  }),
  effort: z.enum(EFFORT_LEVELS).optional().meta({
    description: "How much reasoning effort the model spends per turn.",
    default: DEFAULT_EFFORT,
  }),
  max_output_tokens: z.number().int().min(1024).max(128000).optional().meta({
    description: "Upper bound on tokens produced in one reasoning turn.",
    default: DEFAULT_MAX_OUTPUT_TOKENS,
  }),
  history_window_messages: z.number().int().min(1).max(1000).optional().meta({
    description: "How many of the thread's most recent messages form the context.",
    default: DEFAULT_HISTORY_WINDOW_MESSAGES,
  }),
}).strict();

export type StarterCapacity = {
  model: string;
  effort: EffortLevel;
  max_output_tokens: number;
  history_window_messages: number;
  refusal_fallback: boolean;
};

export function resolveCapacity(
  configuration: unknown,
): { ok: true; capacity: StarterCapacity } | { ok: false; fact: typeof BIND_CONFIGURATION_NONCONFORMING } {
  const parsed = starterBindConfigurationSchema.safeParse(configuration);
  if (!parsed.success) return { ok: false, fact: BIND_CONFIGURATION_NONCONFORMING };
  const model = parsed.data.model ?? DEFAULT_MODEL;
  const entry = STARTER_MODELS.find((candidate) => candidate.id === model);
  if (entry === undefined) return { ok: false, fact: BIND_CONFIGURATION_NONCONFORMING };
  return {
    ok: true,
    capacity: {
      model,
      effort: parsed.data.effort ?? DEFAULT_EFFORT,
      max_output_tokens: parsed.data.max_output_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      history_window_messages: parsed.data.history_window_messages ?? DEFAULT_HISTORY_WINDOW_MESSAGES,
      refusal_fallback: entry.refusal_fallback,
    },
  };
}

export const capacityCeilingSchema = z.object({
  effort_ceiling: z.enum(EFFORT_LEVELS).optional(),
  max_output_tokens_ceiling: z.number().int().positive().optional(),
}).strict();

export type CapacityCeiling = z.infer<typeof capacityCeilingSchema>;
