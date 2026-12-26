import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KubernetesConfiguration, KubernetesCredentials } from "./schemas";

export type KubernetesFixture = { serverUrl: string; certificateAuthorityPem: string; requests: Array<{ method: string; path: string; body: any }>; store: Map<string, any>; close(): Promise<void> };
export type KubernetesFixtureScenario = { mutatePod?: (pod: any) => any; token?: string; forbid?: (method: string, path: string) => boolean; dropServiceAccountCreates?: boolean; serverDefaults?: boolean; intercept?: (method: string, path: string) => Promise<{ code: number; body: any } | null> };

const labelValuePattern = /^(([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9])?$/;
const labelValueLimit = 63;
const plurals: Record<string, string> = { pods: "pods", secrets: "secrets", serviceaccounts: "serviceaccounts", roles: "roles", rolebindings: "rolebindings", services: "services", ingressroutes: "ingressroutes" };

function invalidLabel(body: any): string | null {
  for (const [key, value] of Object.entries(body?.metadata?.labels ?? {})) if (typeof value !== "string" || value.length > labelValueLimit || !labelValuePattern.test(value)) return `${key}: ${JSON.stringify(value)}`;
  return null;
}
function applyServerDefaults(pod: any): any {
  const result = structuredClone(pod);
  if (result.spec?.serviceAccountName !== undefined) result.spec.serviceAccount = result.spec.serviceAccountName;
  for (const volume of result.spec?.volumes ?? []) for (const source of ["secret", "projected"]) if (volume[source] && volume[source].defaultMode === undefined) volume[source].defaultMode = 420;
  return result;
}

export async function createKubernetesFixture(scenario: KubernetesFixtureScenario = {}): Promise<KubernetesFixture> {
  const directory = mkdtempSync(join(tmpdir(), "sdlc-kubernetes-fixture-")); const key = join(directory, "key.pem"), cert = join(directory, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  const resources = new Map<string, any>(); const requests: KubernetesFixture["requests"] = []; let serial = 1;
  const server: Server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
    const chunks: Buffer[] = []; request.on("data", (chunk) => chunks.push(chunk)); request.on("end", async () => {
      const url = new URL(request.url ?? "/", "https://localhost"); let body: any = null; try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null; } catch { body = null; } const method = request.method ?? ""; const path = `${url.pathname}${url.search}`; requests.push({ method, path, body });
      response.setHeader("content-type", "application/json"); const send = (code: number, value: any) => { response.statusCode = code; response.end(JSON.stringify(value)); };
      if (scenario.token && request.headers.authorization !== `Bearer ${scenario.token}`) return send(401, { apiVersion: "v1", kind: "Status", reason: "Unauthorized" });
      if (url.pathname === "/version") return send(200, { gitVersion: "v1.34.0" });
      if (url.pathname === "/api/v1/namespaces/tasks") return send(200, { apiVersion: "v1", kind: "Namespace", metadata: { name: "tasks", uid: "namespace-uid", resourceVersion: "1" }, status: { phase: "Active" } });
      const segments = url.pathname.split("/"); const namespace = segments[segments.indexOf("namespaces") + 1] ?? ""; const plural = plurals[method === "POST" ? segments[segments.length - 1]! : segments[segments.length - 2]!] ?? "objects";
      const intercepted = await scenario.intercept?.(method, path); if (intercepted) return send(intercepted.code, intercepted.body);
      if (scenario.forbid?.(method, path)) return send(403, { apiVersion: "v1", kind: "Status", reason: "Forbidden", message: `${plural} is forbidden: User "system:serviceaccount:tasks:sdlc-task-provider" cannot ${method === "POST" ? "create" : method.toLowerCase()} resource "${plural}" in API group "" in the namespace "${namespace}"` });
      const collection = method === "POST" ? url.pathname : url.pathname.replace(/\/[^/]+$/, ""); const name = body?.metadata?.name ?? decodeURIComponent(url.pathname.split("/").pop() ?? ""); const keyName = `${collection}/${name}`;
      if (method === "POST") {
        const invalid = invalidLabel(body);
        if (invalid) return send(422, { apiVersion: "v1", kind: "Status", reason: "Invalid", message: `${body?.kind} "${name}" is invalid: metadata.labels: Invalid value: ${invalid}: must be no more than 63 characters`, details: { causes: [{ reason: "FieldValueInvalid", field: "metadata.labels" }] } });
        if (plural === "pods") { const serviceAccount = body?.spec?.serviceAccountName; if (serviceAccount !== undefined && !resources.has(`/api/v1/namespaces/${namespace}/serviceaccounts/${serviceAccount}`)) return send(403, { apiVersion: "v1", kind: "Status", reason: "Forbidden", message: `pods "${name}" is forbidden: error looking up service account ${namespace}/${serviceAccount}: serviceaccount "${serviceAccount}" not found` }); }
      }
      const admitted = (value: any) => plural === "pods" && scenario.serverDefaults ? applyServerDefaults(value) : value;
      if (method === "POST" && url.searchParams.get("dryRun") === "All") { if (resources.has(keyName)) return send(409, { apiVersion: "v1", kind: "Status", reason: "AlreadyExists" }); return send(201, scenario.mutatePod ? scenario.mutatePod(admitted(structuredClone(body))) : { ...admitted(body), metadata: { ...body.metadata, uid: "dry-uid", resourceVersion: "1", creationTimestamp: "now", managedFields: [] } }); }
      if (method === "POST") { if (resources.has(keyName)) return send(409, { apiVersion: "v1", kind: "Status", reason: "AlreadyExists" }); const stored = { ...admitted(body), metadata: { ...body.metadata, uid: `uid-${serial}`, resourceVersion: String(serial++) } }; if (stored.kind === "Pod" && !stored.status) stored.status = { phase: "Pending" }; if (!(plural === "serviceaccounts" && scenario.dropServiceAccountCreates)) resources.set(keyName, stored); return send(201, stored); }
      if (method === "GET") { const stored = resources.get(keyName); return stored ? send(200, stored) : send(404, { apiVersion: "v1", kind: "Status", reason: "NotFound" }); }
      if (method === "PATCH") { const stored = resources.get(keyName); if (!stored) return send(404, { reason: "NotFound" }); const expected = body?.metadata?.resourceVersion; const expectedUid = body?.metadata?.uid; if ((expected !== undefined && expected !== stored.metadata.resourceVersion) || (expectedUid !== undefined && expectedUid !== stored.metadata.uid)) return send(409, { apiVersion: "v1", kind: "Status", reason: "Conflict" }); const updated = { ...stored, ...body, metadata: { ...stored.metadata, ...body.metadata, annotations: { ...stored.metadata.annotations, ...body.metadata?.annotations }, resourceVersion: String(serial++) }, data: { ...stored.data, ...body.data } }; resources.set(keyName, updated); return send(200, updated); }
      if (method === "DELETE") { const stored = resources.get(keyName); if (!stored) return send(404, { reason: "NotFound" }); if ((body?.preconditions?.uid && body.preconditions.uid !== stored.metadata.uid) || (body?.preconditions?.resourceVersion && body.preconditions.resourceVersion !== stored.metadata.resourceVersion)) return send(409, { reason: "Conflict" }); resources.delete(keyName); return send(200, { apiVersion: "v1", kind: "Status", status: "Success" }); }
      send(404, { reason: "NotFound" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); const address = server.address(); if (!address || typeof address === "string") throw new Error("fixture-address");
  return { serverUrl: `https://localhost:${address.port}/`, certificateAuthorityPem: readFileSync(cert, "utf8"), requests, store: resources, close: async () => { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); rmSync(directory, { recursive: true, force: true }); } };
}

export function validKubernetesRelationship(): { configuration: KubernetesConfiguration; credentials: KubernetesCredentials } {
  return {
    configuration: { apiVersion: "v1", namespace: { mode: "existing", name: "tasks" }, podTemplate: { apiVersion: "v1", kind: "Pod", metadata: { labels: {}, annotations: {} }, spec: { restartPolicy: "Never", automountServiceAccountToken: false, nodeSelector: { "kubernetes.io/os": "linux", "kubernetes.io/arch": "amd64" }, containers: [{ name: "runner", image: "example.invalid/runner@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", resources: { requests: { cpu: "1", memory: "1Gi", "ephemeral-storage": "2Gi" }, limits: { cpu: "1", memory: "1Gi", "ephemeral-storage": "2Gi" } } }] } }, runnerContainerName: "runner", workspaceVolumeName: "workspace", workspace: { sizeLimit: "2Gi" }, delivery: { chunkBytes: 524288, maximumBundleBytes: 16777216 }, statusCarriage: { kind: "secret-chunks", chunkBytes: 524288, maximumOutputBytes: 1048576, commandPollMilliseconds: 100 }, carriage: { nodePath: "/usr/bin/node", shellPath: "/bin/sh", catPath: "/bin/cat", sha256Path: "/usr/bin/sha256sum", tarPath: "/bin/tar", workspaceRoot: "/workspace", inClusterApiUrl: "https://kubernetes.default.svc/", clusterCaConfigMapName: "kube-root-ca.crt", serviceAccountAudience: "kubernetes.default.svc", serviceAccountTokenExpirationSeconds: 3600 }, deletion: { gracePeriodSeconds: 10, propagationPolicy: "Foreground", commandGraceMilliseconds: 1000 }, api: { requestTimeoutMilliseconds: 5000, providerPollMilliseconds: 100, fieldManager: "sdlc-task-provider" }, exposure: { hostSuffix: "machines.example.test", port: 7777, entryPoint: "websecure", tls: { mode: "secret", secretName: "machines-wildcard-tls" } } },
    credentials: { serverUrl: "https://localhost/", certificateAuthorityPem: "fixture-ca", tlsServerName: "localhost", authentication: { mode: "bearer-token", token: "fixture-token" } },
  };
}
export function validKubernetesDemand(overrides: Record<string, unknown> = {}): unknown { return { os: "linux", architecture: "amd64", resources: { requests: { cpu: "1", memory: "1Gi", ephemeralStorage: "2Gi" }, limits: { cpu: "1", memory: "1Gi", ephemeralStorage: "2Gi" }, gpu: { mode: "none" } }, ...overrides }; }
