import { isLoopback } from "./config.ts";
import { AUTHORIZATION_SERVER_METADATA_PATH, PROTECTED_RESOURCE_METADATA_PATH } from "./constants.ts";

const PLATFORM_REQUEST_TIMEOUT_MILLISECONDS = 5000;

export type Discovered = {
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
};

export function platformRequest(fetch: typeof globalThis.fetch, url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(PLATFORM_REQUEST_TIMEOUT_MILLISECONDS),
  });
}

function trustedUrl(value: unknown, allowLoopback: boolean): string {
  const url = typeof value === "string" && URL.parse(value);
  if (!url || url.username || url.password || url.href.includes("#")) throw new Error("discovery-incomplete");
  if (url.protocol !== "https:" && !(allowLoopback && url.protocol === "http:" && isLoopback(url))) {
    throw new Error("discovery-incomplete");
  }
  return url.href;
}

async function metadata(fetch: typeof globalThis.fetch, url: string): Promise<Record<string, unknown>> {
  const response = await platformRequest(fetch, url);
  if (!response.ok) throw new Error("discovery-incomplete");
  const value: unknown = await response.json();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("discovery-incomplete");
  return value as Record<string, unknown>;
}

export async function discover(platformOrigin: string, fetch = globalThis.fetch): Promise<Discovered> {
  try {
    const allowLoopback = isLoopback(new URL(platformOrigin));
    const protectedMetadata = await metadata(fetch, platformOrigin + PROTECTED_RESOURCE_METADATA_PATH);
    const resource = trustedUrl(protectedMetadata.resource, allowLoopback);
    const servers = protectedMetadata.authorization_servers;
    const issuer = trustedUrl(Array.isArray(servers) ? servers[0] : undefined, allowLoopback);
    if (issuer.includes("?")) throw new Error("discovery-incomplete");
    const document = await metadata(fetch, issuer.replace(/\/$/, "") + AUTHORIZATION_SERVER_METADATA_PATH);
    return {
      resource,
      authorizationEndpoint: trustedUrl(document.authorization_endpoint, allowLoopback),
      tokenEndpoint: trustedUrl(document.token_endpoint, allowLoopback),
      registrationEndpoint: trustedUrl(document.registration_endpoint, allowLoopback),
    };
  } catch {
    throw new Error("discovery-incomplete");
  }
}
