import type { BrokerConfig } from "./config.ts";
import { BROKER_CALLBACK_PATH } from "./constants.ts";
import { discover, type Discovered } from "./discovery.ts";
import { authorizeUrl, exchangeCode, OAuthRefused, PlatformUnavailable, refresh, type TokenSet } from "./oauth.ts";

export class PlatformOAuth {
  private readonly config: BrokerConfig;
  private readonly fetch: typeof globalThis.fetch;
  private readonly redirectUri: string;
  private discovered: Discovered;
  private recovery?: Promise<void>;

  private constructor(config: BrokerConfig, fetch: typeof globalThis.fetch, discovered: Discovered) {
    this.config = config;
    this.fetch = fetch;
    this.discovered = discovered;
    this.redirectUri = config.apexOrigin + BROKER_CALLBACK_PATH;
  }

  static async start(config: BrokerConfig, fetch = globalThis.fetch): Promise<PlatformOAuth> {
    return new PlatformOAuth(config, fetch, await discover(config.platformOrigin, fetch));
  }

  get endpoints(): Discovered {
    return this.discovered;
  }

  authorize(state: string, challenge: string): { clientId: string; url: string } {
    const { clientId } = this.config;
    return {
      clientId,
      url: authorizeUrl({
        endpoint: this.discovered.authorizationEndpoint,
        clientId, redirectUri: this.redirectUri,
        scope: this.config.oauthScope,
        state, challenge,
        resource: this.discovered.resource,
      }),
    };
  }

  async exchange(clientId: string, code: string, verifier: string): Promise<TokenSet> {
    if (clientId !== this.config.clientId) throw new OAuthRefused("invalid_client");
    try {
      return await exchangeCode({
        tokenEndpoint: this.discovered.tokenEndpoint, resource: this.discovered.resource,
        clientId, redirectUri: this.redirectUri, code, verifier,
      }, this.fetch);
    } catch (error) {
      if (error instanceof OAuthRefused && error.code === "invalid_client") await this.rediscover();
      throw error;
    }
  }

  async refresh(clientId: string, refreshToken: string): Promise<TokenSet> {
    if (clientId !== this.config.clientId) throw new PlatformUnavailable();
    try {
      return await refresh({
        tokenEndpoint: this.discovered.tokenEndpoint, resource: this.discovered.resource,
        clientId, refreshToken,
      }, this.fetch);
    } catch (error) {
      if (error instanceof OAuthRefused && error.code === "invalid_client") await this.rediscover();
      throw error;
    }
  }

  private async rediscover(): Promise<void> {
    this.recovery ??= discover(this.config.platformOrigin, this.fetch)
      .then((discovered) => { this.discovered = discovered; })
      .catch(() => { throw new PlatformUnavailable(); })
      .finally(() => { this.recovery = undefined; });
    await this.recovery;
  }
}
