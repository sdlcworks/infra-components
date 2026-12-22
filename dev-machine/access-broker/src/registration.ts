import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrokerConfig } from "./config.ts";
import { BROKER_CALLBACK_PATH, BROKER_CLIENT_NAME } from "./constants.ts";
import { discover, platformRequest, type Discovered } from "./discovery.ts";
import { authorizeUrl, exchangeCode, OAuthRefused, PlatformUnavailable, refresh, REFRESH_GRANT_TYPE, type TokenSet } from "./oauth.ts";
import { randomToken } from "./pkce.ts";

export type OAuthClient = { clientId: string; redirectUri: string };
export type ClientRecord = OAuthClient & { registeredAt: string };
export type ClientStore = {
  read(): Promise<ClientRecord | undefined>;
  write(record: ClientRecord): Promise<void>;
};

export function fileClientStore(stateDir: string): ClientStore {
  const path = join(stateDir, "client.json");
  return {
    async read() {
      let content: string;
      try {
        content = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw new Error("client-record-unavailable");
      }
      try {
        const { clientId, redirectUri, registeredAt } = JSON.parse(content) as Partial<ClientRecord>;
        if (typeof clientId === "string" && clientId.trim() && typeof redirectUri === "string"
          && typeof registeredAt === "string" && Number.isFinite(Date.parse(registeredAt))) {
          return { clientId, redirectUri, registeredAt };
        }
      } catch {
        throw new Error("client-record-invalid");
      }
      throw new Error("client-record-invalid");
    },
    async write(record) {
      const temporary = join(stateDir, `.client-${randomToken(12)}.json`);
      try {
        await mkdir(stateDir, { recursive: true, mode: 0o700 });
        await writeFile(temporary, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
        await rename(temporary, path);
      } catch {
        await rm(temporary, { force: true }).catch(() => {});
        throw new Error("client-record-unavailable");
      }
    },
  };
}

export async function ensureClient(
  config: BrokerConfig,
  discovered: Discovered,
  store: ClientStore,
  fetch = globalThis.fetch,
  rejectedClientId?: string,
): Promise<OAuthClient> {
  const redirectUri = config.apexOrigin + BROKER_CALLBACK_PATH;
  if (config.clientId) return { clientId: config.clientId, redirectUri };
  const previous = await store.read();
  if (previous?.redirectUri === redirectUri && previous.clientId !== rejectedClientId) return previous;

  let clientId: unknown;
  try {
    const response = await platformRequest(fetch, discovered.registrationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: BROKER_CLIENT_NAME,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", REFRESH_GRANT_TYPE],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: config.oauthScope,
      }),
    });
    if (response.ok) ({ client_id: clientId } = await response.json());
  } catch {
    throw new Error("client-registration-refused");
  }
  if (typeof clientId !== "string" || !clientId.trim()) throw new Error("client-registration-refused");
  const record = { clientId, redirectUri, registeredAt: new Date().toISOString() };
  await store.write(record);
  return record;
}

export class PlatformOAuth {
  private readonly config: BrokerConfig;
  private readonly fetch: typeof globalThis.fetch;
  private discovered: Discovered;
  private client: OAuthClient;
  private recovery?: Promise<void>;

  private constructor(config: BrokerConfig, fetch: typeof globalThis.fetch, discovered: Discovered, client: OAuthClient) {
    this.config = config;
    this.fetch = fetch;
    this.discovered = discovered;
    this.client = client;
  }

  static async start(config: BrokerConfig, fetch = globalThis.fetch): Promise<PlatformOAuth> {
    const discovered = await discover(config.platformOrigin, fetch);
    const client = await ensureClient(config, discovered, fileClientStore(config.stateDir), fetch);
    return new PlatformOAuth(config, fetch, discovered, client);
  }

  authorize(state: string, challenge: string): { clientId: string; url: string } {
    const { clientId, redirectUri } = this.client;
    return {
      clientId,
      url: authorizeUrl({
        endpoint: this.discovered.authorizationEndpoint,
        clientId, redirectUri,
        scope: this.config.oauthScope,
        state, challenge,
        resource: this.discovered.resource,
      }),
    };
  }

  async exchange(clientId: string, code: string, verifier: string): Promise<TokenSet> {
    if (clientId !== this.client.clientId) throw new OAuthRefused("invalid_client");
    try {
      return await exchangeCode({
        tokenEndpoint: this.discovered.tokenEndpoint, resource: this.discovered.resource,
        clientId, redirectUri: this.client.redirectUri, code, verifier,
      }, this.fetch);
    } catch (error) {
      if (error instanceof OAuthRefused && error.code === "invalid_client") await this.recover(clientId);
      throw error;
    }
  }

  async refresh(clientId: string, refreshToken: string): Promise<TokenSet> {
    if (clientId !== this.client.clientId) throw new PlatformUnavailable();
    try {
      return await refresh({
        tokenEndpoint: this.discovered.tokenEndpoint, resource: this.discovered.resource,
        clientId, refreshToken,
      }, this.fetch);
    } catch (error) {
      if (error instanceof OAuthRefused && error.code === "invalid_client") await this.recover(clientId);
      throw error;
    }
  }

  private async recover(rejectedClientId: string): Promise<void> {
    if (this.client.clientId !== rejectedClientId) return;
    this.recovery ??= this.replaceClient(rejectedClientId).finally(() => { this.recovery = undefined; });
    await this.recovery;
  }

  private async replaceClient(rejectedClientId: string): Promise<void> {
    try {
      const discovered = await discover(this.config.platformOrigin, this.fetch);
      const client = await ensureClient(
        this.config, discovered, fileClientStore(this.config.stateDir), this.fetch, rejectedClientId,
      );
      this.discovered = discovered;
      this.client = client;
    } catch {
      throw new PlatformUnavailable();
    }
  }
}
