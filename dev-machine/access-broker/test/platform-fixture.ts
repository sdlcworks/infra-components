import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { brokerEnv, listen } from "./fixtures.ts";

export const ACCESS_TOKEN = "platform-fake-access";
export const REFRESH_TOKEN = "platform-fake-refresh";
export const PRINCIPAL = "member-alpha";

export async function platformFixture(t: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "machine-access-broker-test-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const requests: string[] = [];
  const registrations: unknown[] = [];
  const forms: URLSearchParams[] = [];
  const presented: Array<string | undefined> = [];
  const behavior = {
    principal: PRINCIPAL,
    organizationId: "organization-alpha" as string | null,
    identityStatus: 200,
    exchangeStatus: 200,
    refreshStatus: 200,
    oauthError: "invalid_grant",
    tokenEndpoint: "/oauth/token",
    expiresIn: 180,
    refreshDelay: undefined as Promise<void> | undefined,
  };
  let origin: string;
  const port = await listen(t, createServer(async (req, res) => {
    const path = req.url ?? "";
    requests.push(path);
    res.setHeader("content-type", "application/json");
    if (path === "/.well-known/oauth-protected-resource") {
      res.end(JSON.stringify({ resource: origin + "/mcp", authorization_servers: [origin] }));
    } else if (path === "/.well-known/oauth-authorization-server") {
      res.end(JSON.stringify({
        authorization_endpoint: origin + "/oauth/authorize",
        token_endpoint: new URL(behavior.tokenEndpoint, origin).href,
        registration_endpoint: origin + "/oauth/register",
      }));
    } else if (path === "/oauth/register" && req.method === "POST") {
      registrations.push(JSON.parse(await readBody(req)));
      res.writeHead(201).end(JSON.stringify({
        client_id: `client-${registrations.length}`,
        registration_access_token: "never-store-this-registration-credential",
      }));
    } else if (path === "/oauth/token" && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req));
      forms.push(form);
      const renewal = form.get("grant_type") === "refresh_token";
      if (renewal) await behavior.refreshDelay;
      const status = renewal ? behavior.refreshStatus : behavior.exchangeStatus;
      const body = status === 200
        ? {
            access_token: renewal ? ACCESS_TOKEN + "-renewed" : ACCESS_TOKEN,
            refresh_token: renewal ? REFRESH_TOKEN + "-renewed" : REFRESH_TOKEN,
            expires_in: behavior.expiresIn,
            token_type: "Bearer",
          }
        : { error: behavior.oauthError };
      res.writeHead(status).end(JSON.stringify(body));
    } else if (path === "/me") {
      presented.push(req.headers.authorization);
      res.writeHead(behavior.identityStatus).end(JSON.stringify({
        user: { id: behavior.principal },
        active_organization_id: behavior.organizationId,
      }));
    } else {
      res.writeHead(404).end();
    }
  }));
  origin = `http://127.0.0.1:${port}`;
  return { origin, stateDir, requests, registrations, forms, presented, behavior };
}

export function platformEnv(platform: { origin: string; stateDir: string }, overrides: NodeJS.ProcessEnv = {}) {
  return brokerEnv({ PLATFORM_ORIGIN: platform.origin, BROKER_STATE_DIR: platform.stateDir, ...overrides });
}

async function readBody(stream: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
