import { hasKeys } from "../protocol.ts";

export const PROVIDED_INSTANCE_LABEL_PREFIX = "SDLC-provided";
export const PROVIDER_HARNESS = { openrouter: "opencode" } as const;
export type ProviderKey = keyof typeof PROVIDER_HARNESS;
export type FacetSet = { facets: Array<{ provider: ProviderKey; api_key: string }> };
export type ProviderInstance = { providerKey: string; instanceId: string; status: "configured" | "failed"; detail: string | null };

export interface ProviderInstanceSeeder {
  apply(facet: FacetSet): Promise<ProviderInstance[]>;
  retire(providerKey: string): Promise<{ instanceId: string; retired: boolean }>;
}

export class FacetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FacetError";
  }
}

export function parseFacet(text: string): FacetSet {
  if (text === "") return { facets: [] };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new FacetError("facet-malformed");
  }
  if (!hasKeys(value, ["facets"]) || !Array.isArray(value.facets)) throw new FacetError("facet-malformed");
  const facets: FacetSet["facets"] = [];
  const seen = new Set<ProviderKey>();
  for (const entry of value.facets) {
    if (!hasKeys(entry, ["provider", "api_key"])) throw new FacetError("facet-malformed");
    const { provider, api_key } = entry;
    if (provider !== "openrouter") throw new FacetError("facet-provider-unsupported");
    if (typeof api_key !== "string" || !api_key.trim()) throw new FacetError("facet-key-absent:" + provider);
    if (seen.has(provider)) throw new FacetError("facet-provider-duplicate:" + provider);
    seen.add(provider);
    facets.push({ provider, api_key });
  }
  return { facets };
}

export class UndiscoveredSeeder implements ProviderInstanceSeeder {
  async apply(facet: FacetSet): Promise<ProviderInstance[]> {
    return facet.facets.map(({ provider }) => ({
      providerKey: provider, instanceId: "provided-" + provider, status: "failed", detail: "seeding-surface-undiscovered",
    }));
  }

  async retire(providerKey: string): Promise<{ instanceId: string; retired: boolean }> {
    if (!Object.hasOwn(PROVIDER_HARNESS, providerKey)) return { instanceId: "", retired: false };
    return { instanceId: "provided-" + providerKey, retired: true };
  }
}
