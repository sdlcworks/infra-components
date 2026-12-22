import { BEARER_TOKEN_PATTERN, PKCE_METHOD } from "./constants.ts";
import { platformRequest } from "./discovery.ts";

export const REFRESH_GRANT_TYPE = "refresh_token";

export class GrantEnded extends Error {
  constructor() {
    super("grant-ended");
    this.name = "GrantEnded";
  }
}

export class PlatformUnavailable extends Error {
  constructor() {
    super("platform-unavailable");
    this.name = "PlatformUnavailable";
  }
}

export class OAuthRefused extends Error {
  readonly code: string;

  constructor(code: string) {
    super("oauth-refused");
    this.name = "OAuthRefused";
    this.code = code;
  }
}

export type TokenSet = { accessToken: string; refreshToken: string; expiresIn: number };

export function authorizeUrl(input: {
  endpoint: string; clientId: string; redirectUri: string; scope: string;
  state: string; challenge: string; resource: string;
}): string {
  const url = new URL(input.endpoint);
  const params = {
    response_type: "code",
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    scope: input.scope,
    state: input.state,
    code_challenge: input.challenge,
    code_challenge_method: PKCE_METHOD,
    resource: input.resource,
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.href;
}

type TokenRequest = { tokenEndpoint: string; clientId: string; resource: string };

export function exchangeCode(
  input: TokenRequest & { redirectUri: string; code: string; verifier: string },
  fetch = globalThis.fetch,
): Promise<TokenSet> {
  return requestTokens(input, fetch, {
    grant_type: "authorization_code",
    redirect_uri: input.redirectUri,
    code: input.code,
    code_verifier: input.verifier,
  });
}

export function refresh(input: TokenRequest & { refreshToken: string }, fetch = globalThis.fetch): Promise<TokenSet> {
  return requestTokens(input, fetch, {
    grant_type: REFRESH_GRANT_TYPE,
    refresh_token: input.refreshToken,
  });
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && BEARER_TOKEN_PATTERN.test(value);
}

async function requestTokens(input: TokenRequest, fetch: typeof globalThis.fetch, grant: Record<string, string>): Promise<TokenSet> {
  let response: Response;
  let payload: Record<string, unknown>;
  try {
    response = await platformRequest(fetch, input.tokenEndpoint, {
      method: "POST",
      body: new URLSearchParams({ ...grant, client_id: input.clientId, resource: input.resource }),
    });
    if (response.status >= 500 || response.status === 429) throw new PlatformUnavailable();
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new PlatformUnavailable();
    payload = value as Record<string, unknown>;
  } catch {
    throw new PlatformUnavailable();
  }
  if (!response.ok) {
    const code = payload.error;
    if (code === "invalid_grant") throw new GrantEnded();
    throw new OAuthRefused(typeof code === "string" ? code : "token-refused");
  }
  const { access_token, refresh_token, expires_in, token_type } = payload;
  if (!isToken(access_token) || !isToken(refresh_token)
    || typeof expires_in !== "number" || !Number.isSafeInteger(expires_in) || expires_in <= 0
    || typeof token_type !== "string" || token_type.toLowerCase() !== "bearer") {
    throw new OAuthRefused("token-response-invalid");
  }
  return { accessToken: access_token, refreshToken: refresh_token, expiresIn: expires_in };
}
