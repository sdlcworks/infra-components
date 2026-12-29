import { actToolName } from "./platform.ts";
import type { AvailableAct } from "./wire.ts";

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const CONDUCTOR_ACTS = new Set(["notification.deliver"]);
const OBJECT_TYPE = "object";

type ModelTool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: { type: "ephemeral" };
};

export type ActTools = { tools: ModelTool[]; acts: Map<string, string> };

function inputSchema(schema: unknown): Record<string, unknown> {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return { type: OBJECT_TYPE };
  const record = schema as Record<string, unknown>;
  if (record.type !== undefined && record.type !== OBJECT_TYPE) return { type: OBJECT_TYPE };
  return { ...record, type: OBJECT_TYPE };
}

export function actTools(acts: AvailableAct[]): ActTools {
  const tools: ModelTool[] = [];
  const named = new Map<string, string>();
  for (const act of [...acts].sort((a, b) => a.name.localeCompare(b.name))) {
    if (CONDUCTOR_ACTS.has(act.name)) continue;
    const name = actToolName(act.name);
    if (!TOOL_NAME.test(name) || named.has(name)) continue;
    named.set(name, act.name);
    tools.push({ name, description: `[${act.kind}] ${act.description}`, input_schema: inputSchema(act.input_schema) });
  }
  const last = tools[tools.length - 1];
  if (last !== undefined) last.cache_control = { type: "ephemeral" };
  return { tools, acts: named };
}
