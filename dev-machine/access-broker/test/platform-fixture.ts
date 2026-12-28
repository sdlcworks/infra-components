import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { brokerEnv, listen } from "./fixtures.ts";

export const ACCESS_TOKEN = "platform-fake-access";
export const REFRESH_TOKEN = "platform-fake-refresh";
export const PRINCIPAL = "member-alpha";
export const EDGE_ACCESS_TOKEN = "edge-held-access";
export const EDGE_REFRESH_TOKEN = "edge-held-refresh";
export const EDGE_CLIENT_ID = "sdlc-held-identity";

export type RunAddressRecord = {
  edge_name: string; preview_name?: string; named_preview?: string; app_name?: string;
  run_id: string; organization_id: string; holder_principal_id: string;
  private_address: { scheme?: string; host: string; port: unknown };
};

export async function platformFixture(t: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "machine-access-broker-test-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const requests: string[] = [];
  const forms: URLSearchParams[] = [];
  const presented: Array<string | undefined> = [];
  const addresses = new Map<string, RunAddressRecord>();
  const previews = new Map<string, RunAddressRecord>();
  const labels = new Map<string, RunAddressRecord>();
  const addressReads: Array<{ authorization: string | undefined; body: unknown }> = [];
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
    edgeToken: EDGE_ACCESS_TOKEN,
    addressStatus: 200,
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
    } else if (path === "/devenvironment/run-address/read" && req.method === "POST") {
      const body = JSON.parse(await readBody(req));
      addressReads.push({ authorization: req.headers.authorization, body });
      const asked = [["edge_name", addresses], ["preview_name", previews], ["named_preview", labels]] as const;
      const [ask, ...others] = asked.filter(([key]) => key in body);
      const record = ask?.[1].get(body[ask[0]]);
      if (req.headers.authorization !== `Bearer ${behavior.edgeToken}`) {
        res.writeHead(401).end(JSON.stringify({ message: "not the edge", detail: { kind: "run-address-not-edge", data: null } }));
      } else if (behavior.addressStatus !== 200) {
        res.writeHead(behavior.addressStatus).end(JSON.stringify({ message: "fault", detail: { kind: "internal", data: null } }));
      } else if (!ask || others.length) {
        res.writeHead(400).end(JSON.stringify({ message: "malformed", detail: "exactly one of edge_name, preview_name and named_preview is required" }));
      } else if (!record) {
        res.writeHead(404).end(JSON.stringify({ message: "absent", detail: { kind: "run-address-absent", data: null } }));
      } else {
        res.end(JSON.stringify(record));
      }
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
  const mountDir = await mkdtemp(join(tmpdir(), "machine-access-broker-mount-"));
  t.after(() => rm(mountDir, { recursive: true, force: true }));
  const credentialFile = join(mountDir, "edge-credential.json");
  await writeFile(credentialFile, JSON.stringify({
    refresh_token: EDGE_REFRESH_TOKEN, client_id: EDGE_CLIENT_ID, access_token: EDGE_ACCESS_TOKEN,
    expires_at: new Date(Date.UTC(2999, 0, 1)).toISOString(), chain_root_id: "chain-1",
  }));
  return {
    origin, stateDir, credentialFile, requests, forms, presented, addresses, previews, labels, addressReads, behavior,
  };
}

export function platformEnv(
  platform: { origin: string; stateDir: string; credentialFile: string }, overrides: NodeJS.ProcessEnv = {},
) {
  return brokerEnv({
    PLATFORM_ORIGIN: platform.origin, BROKER_STATE_DIR: platform.stateDir,
    BROKER_EDGE_CREDENTIAL_FILE: platform.credentialFile, ...overrides,
  });
}

async function readBody(stream: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
