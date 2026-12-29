import type { StarterCapacity } from "../catalogue.ts";

export type Material = { provider_label: string; revision: string; credential: Record<string, unknown> | null };
export type MountedSurface = { url: string; headers: Record<string, string> };
export type ThreadCharge = { agentId: string; charter: string; surface: MountedSurface };
export type Telling = { key: string; text: string; transcript?: string };
export type Consumption = { input_tokens: number; output_tokens: number };

export type Expression =
  | { outcome: "answered"; text: string; model: string; consumption?: Consumption }
  | { outcome: "refused-by-model" }
  | { outcome: "credential-refused" }
  | { outcome: "unavailable"; detail: string }
  | { outcome: "stopped" };

export interface EmbodimentHarness {
  supports(providerLabel: string): boolean;
  charge(charge: ThreadCharge): Promise<void>;
  converse(agentId: string, material: Material, capacity: StarterCapacity, telling: Telling, signal: AbortSignal): Promise<Expression>;
  retire(agentId: string): Promise<void>;
}
