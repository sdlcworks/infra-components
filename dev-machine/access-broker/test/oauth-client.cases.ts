import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import test from "node:test";
import { ConfigError, loadConfig } from "../src/config.ts";
import { discover } from "../src/discovery.ts";
import { GrantEnded, OAuthRefused, PlatformUnavailable, refresh } from "../src/oauth.ts";
import { createPkce } from "../src/pkce.ts";
import { resolvePrincipal } from "../src/principal.ts";
import { PlatformOAuth } from "../src/registration.ts";
import { brokerEnv } from "./fixtures.ts";
import { ACCESS_TOKEN, platformEnv, platformFixture, PRINCIPAL, REFRESH_TOKEN } from "./platform-fixture.ts";

test("discovery reads both metadata documents and refuses non-loopback HTTP endpoints", async (t) => {
  const platform = await platformFixture(t);
  const metadata = await discover(platform.origin);
  assert.deepEqual(platform.requests, ["/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"]);
  assert.deepEqual(metadata, {
    resource: platform.origin + "/mcp",
    authorizationEndpoint: platform.origin + "/oauth/authorize",
    tokenEndpoint: platform.origin + "/oauth/token",
  });
  platform.behavior.tokenEndpoint = "http://example.test/oauth/token";
  await assert.rejects(discover(platform.origin), /discovery-incomplete/);
});

test("authorization uses S256 and code exchange sends the transaction's verifier and resource", async (t) => {
  const platform = await platformFixture(t);
  const oauth = await PlatformOAuth.start(loadConfig(platformEnv(platform)));
  const pkce = createPkce();
  assert.match(pkce.verifier, /^[A-Za-z0-9_-]{43}$/);
  const authorization = oauth.authorize("transaction", pkce.challenge);
  const url = new URL(authorization.url);
  assert.equal(url.pathname, "/oauth/authorize");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: "code",
    client_id: "sdlc-machine-access-broker",
    redirect_uri: "https://broker.example.test/_broker/callback",
    scope: "platform",
    state: "transaction",
    code_challenge: createHash("sha256").update(pkce.verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: platform.origin + "/mcp",
  });
  assert.deepEqual(await oauth.exchange(authorization.clientId, "approved-code", pkce.verifier), {
    accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, expiresIn: 180,
  });
  assert.deepEqual(Object.fromEntries(platform.forms[0]), {
    grant_type: "authorization_code",
    client_id: "sdlc-machine-access-broker",
    redirect_uri: "https://broker.example.test/_broker/callback",
    code: "approved-code",
    code_verifier: pkce.verifier,
    resource: platform.origin + "/mcp",
  });
});

test("refresh maps a dead grant, a service outage and another OAuth refusal separately", async (t) => {
  const platform = await platformFixture(t);
  const input = {
    tokenEndpoint: platform.origin + "/oauth/token",
    clientId: "client-1",
    refreshToken: REFRESH_TOKEN,
    resource: platform.origin + "/mcp",
  };
  platform.behavior.refreshStatus = 400;
  await assert.rejects(refresh(input), GrantEnded);
  assert.deepEqual(Object.fromEntries(platform.forms[0]), {
    grant_type: "refresh_token", client_id: "client-1", refresh_token: REFRESH_TOKEN, resource: platform.origin + "/mcp",
  });
  platform.behavior.oauthError = "invalid_scope";
  await assert.rejects(refresh(input), (error) => error instanceof OAuthRefused && error.code === "invalid_scope");
  platform.behavior.refreshStatus = 503;
  await assert.rejects(refresh(input), PlatformUnavailable);
});

test("signs members in as the configured first-party client", async (t) => {
  const platform = await platformFixture(t);
  const oauth = await PlatformOAuth.start(loadConfig(platformEnv(platform)));
  const authorization = oauth.authorize("transaction", "challenge");
  assert.equal(authorization.clientId, "sdlc-machine-access-broker");
  assert.equal(new URL(authorization.url).searchParams.get("client_id"), "sdlc-machine-access-broker");
  await oauth.exchange(authorization.clientId, "approved-code", "verifier");
  assert.equal(platform.forms[0].get("client_id"), "sdlc-machine-access-broker");
  platform.behavior.exchangeStatus = 401;
  platform.behavior.oauthError = "invalid_client";
  await assert.rejects(oauth.exchange(authorization.clientId, "one-use-code", "verifier"), OAuthRefused);
  assert.equal(platform.requests.filter((path) => path === "/.well-known/oauth-authorization-server").length, 2);
  assert.equal(oauth.authorize("another-transaction", "challenge").clientId, "sdlc-machine-access-broker");
  assert.ok(platform.requests.every((path) => !path.startsWith("/oauth/register")));
  assert.deepEqual(await readdir(platform.stateDir), []);
});

test("refuses to start without BROKER_CLIENT_ID", () => {
  assert.throws(() => loadConfig(brokerEnv({ BROKER_CLIENT_ID: undefined })), new ConfigError("BROKER_CLIENT_ID"));
});

test("the platform resolves the bearer to a principal and names rejection separately from unavailability", async (t) => {
  const platform = await platformFixture(t);
  assert.deepEqual(await resolvePrincipal(platform.origin, ACCESS_TOKEN), {
    principalId: PRINCIPAL, activeOrganizationId: "organization-alpha",
  });
  assert.deepEqual(platform.presented, ["Bearer " + ACCESS_TOKEN]);
  platform.behavior.organizationId = "";
  assert.equal((await resolvePrincipal(platform.origin, ACCESS_TOKEN)).activeOrganizationId, null);
  for (const status of [401, 403]) {
    platform.behavior.identityStatus = status;
    await assert.rejects(resolvePrincipal(platform.origin, ACCESS_TOKEN), GrantEnded);
  }
  platform.behavior.identityStatus = 503;
  await assert.rejects(resolvePrincipal(platform.origin, ACCESS_TOKEN), PlatformUnavailable);
});
