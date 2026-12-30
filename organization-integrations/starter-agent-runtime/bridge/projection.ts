import { actToolName } from "../conductor/platform.ts";
import type { AvailableAct } from "../conductor/wire.ts";

// The harness prefixes the mounted surface's name to every tool, and the wire admits 64 characters in all.
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,53}$/;
const STEWARD_ACTS = new Set(["notification.deliver"]);
const OBJECT_TYPE = "object";

export type ProjectedTool = { name: string; description: string; inputSchema: Record<string, unknown> };

function objectSchema(schema: unknown): Record<string, unknown> {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return { type: OBJECT_TYPE };
  const record = schema as Record<string, unknown>;
  if (record.type !== undefined && record.type !== OBJECT_TYPE) return { type: OBJECT_TYPE };
  return { ...record, type: OBJECT_TYPE };
}

export function projectActs(available: AvailableAct[]): { tools: ProjectedTool[]; acts: Map<string, string>; omitted: string[] } {
  const tools: ProjectedTool[] = [];
  const acts = new Map<string, string>();
  const omitted: string[] = [];
  for (const act of [...available].sort((a, b) => a.name.localeCompare(b.name))) {
    if (STEWARD_ACTS.has(act.name)) continue;
    const name = actToolName(act.name);
    if (!TOOL_NAME.test(name) || acts.has(name)) {
      omitted.push(act.name);
      continue;
    }
    acts.set(name, act.name);
    tools.push({ name, description: `[${act.kind}] ${act.description}`, inputSchema: objectSchema(act.input_schema) });
  }
  return { tools, acts, omitted };
}
