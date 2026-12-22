import { hasKeys, isInteger } from "../protocol.ts";

export const PROVIDED_INSTANCE_LABEL_PREFIX = "SDLC-provided";
export const PROVIDER_HARNESS = { openrouter: "opencode" } as const;
export type ProviderKey = keyof typeof PROVIDER_HARNESS;
export type CanonicalFacet = { provider: ProviderKey; access_token: string; expires_at_unix: number };

export interface ProviderInstanceSeeder {
  apply(facet: CanonicalFacet): Promise<boolean>;
  environment(): Record<string, string>;
}

export class FacetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FacetError";
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new FacetError("facet-malformed");
  }
}

export function parseCarriage(text: string, nowMs: number): CanonicalFacet | null {
  if (!text.trim()) return null;
  const carriage = parseJson(text);
  if (!hasKeys(carriage, ["source", "sourceIdentity", "expiresAt", "value"]) || typeof carriage.value !== "string") {
    throw new FacetError("facet-malformed");
  }
  const facet = parseJson(carriage.value);
  if (!hasKeys(facet, ["provider", "access_token", "expires_at_unix"]) ||
      typeof facet.access_token !== "string" || !facet.access_token.trim() || !isInteger(facet.expires_at_unix)) {
    throw new FacetError("facet-malformed");
  }
  if (facet.provider !== "openrouter") throw new FacetError("facet-provider-unsupported");
  if (facet.expires_at_unix * 1000 <= nowMs) throw new FacetError("facet-expired");
  return { provider: facet.provider, access_token: facet.access_token, expires_at_unix: facet.expires_at_unix };
}
