import type { Tokens } from "../protocol.ts";

export interface ConsumptionReader {
  read(instanceIds: string[]): Promise<{
    observability: "per-instance" | "coarse" | "unavailable";
    byInstance: Record<string, { requests: number; tokens: Tokens | null }>;
  }>;
}

export class UnavailableConsumption implements ConsumptionReader {
  async read(): ReturnType<ConsumptionReader["read"]> {
    return { observability: "unavailable", byInstance: {} };
  }
}
