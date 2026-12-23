import { taskProviderLostAnswer, taskProviderRefusal, type TaskEnactmentAccount, type TaskProviderOutcome } from "@sdlcworks/components/task";
import { KubernetesClientError, type KubernetesApiClient } from "./client";
import { clone, digest } from "./canonical";
import { buildDelivery, kubernetesDeliveryPayload } from "./delivery";
import { taskProgramDelivery } from "../../_task-providers/task-program";
import type { KubernetesContext, KubernetesDependencies, KubernetesHandler } from "./index";
import { ownedBy, protectedMetadata, type ProtectedMetadata } from "./labels";
import { carriageManifestFile, carriageModuleFile } from "./layout";
import { objectNames } from "./names";
import { ingressRoutePath, renderIngressRoute, renderService } from "./address";
import { changedPointers, renderPod } from "./resources";
import { commandLines, runnerCancelLine } from "./runner-protocol";
import { emptyEnvironmentStatus, foldStatus, podTestimony } from "./status";
import type { KubernetesConfiguration, KubernetesObjectIdentity, KubernetesRunState } from "./schemas";

const base = (context: KubernetesContext) => ({ version: 1 as const, actIdentity: context.actIdentity, runId: context.runId, allocationState: context.allocationState, runState: context.runState, providerTestimony: { kind: "silent" as const }, environmentStatus: context.environmentStatus, retention: null });
const apiPath = (namespace: string, plural: string, name?: string) => `/api/v1/namespaces/${encodeURIComponent(namespace)}/${plural}${name ? `/${encodeURIComponent(name)}` : ""}`;
const rbacPath = (namespace: string, plural: string, name?: string) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${encodeURIComponent(namespace)}/${plural}${name ? `/${encodeURIComponent(name)}` : ""}`;
const failure = (error: unknown, fallback: string): TaskProviderOutcome => error instanceof KubernetesClientError ? error.result : taskProviderRefusal(error instanceof Error ? error.message : fallback, null);
const b64 = (value: string) => Buffer.from(value).toString("base64");

export const desiredDigestKey = "sdlc.dev/desired-digest";
export const adoptedByKey = "sdlc.dev/adopted-by";
export function kubernetesObjectIdentityDigest(desired: unknown): string { return digest(desired); }
export function withDesiredDigest<T extends { metadata: any }>(object: T): T {
  const subject = clone(object) as any; const annotations = { ...(subject.metadata.annotations ?? {}) }; delete annotations[desiredDigestKey];
  subject.metadata.annotations = annotations;
  return { ...subject, metadata: { ...subject.metadata, annotations: { ...annotations, [desiredDigestKey]: kubernetesObjectIdentityDigest(subject) } } };
}

type Created = { path: string; name: string; uid: string; resourceVersion: string };
async function ensureObject(client: KubernetesApiClient, collectionPath: string, desired: any, owned: ProtectedMetadata, created: Created[], actIdentity: string): Promise<KubernetesObjectIdentity> {
  const desiredDigest: string = desired.metadata.annotations[desiredDigestKey];
  const identity = (object: any): KubernetesObjectIdentity => ({ apiVersion: object.apiVersion ?? desired.apiVersion, kind: object.kind ?? desired.kind, name: object.metadata.name, uid: object.metadata.uid, digest: desiredDigest });
  try {
    const response = await client.request<any>({ method: "POST", path: collectionPath, query: {}, body: desired, contentType: "application/json", expectedStatusCodes: [201] });
    created.push({ path: `${collectionPath}/${encodeURIComponent(desired.metadata.name)}`, name: desired.metadata.name, uid: response.body.metadata.uid, resourceVersion: response.body.metadata.resourceVersion });
    return identity(response.body);
  } catch (error) {
    if (!(error instanceof KubernetesClientError)) throw error;
    const result = error.result;
    const recoverable = (result.kind === "refusal" && result.name === "kubernetes-conflict") || (result.kind === "lost-answer" && (result.detail as any)?.requestBodyWritten === true);
    if (!recoverable) throw error;
  }
  const found = (await client.request<any>({ method: "GET", path: `${collectionPath}/${encodeURIComponent(desired.metadata.name)}`, query: {}, body: null, contentType: null, expectedStatusCodes: [200] })).body;
  if (!ownedBy(found, owned) || found?.metadata?.annotations?.[desiredDigestKey] !== desiredDigest) throw new Error("kubernetes-existing-object-conflict");
  await client.request({ method: "PATCH", path: `${collectionPath}/${encodeURIComponent(desired.metadata.name)}`, query: {}, body: { metadata: { uid: found.metadata.uid, annotations: { [adoptedByKey]: actIdentity } } }, contentType: "application/merge-patch+json", expectedStatusCodes: [200] });
  return identity(found);
}

async function rollBack(client: KubernetesApiClient, created: Created[]): Promise<string[]> {
  const rolledBack: string[] = [];
  for (const item of [...created].reverse()) {
    try { await client.request({ method: "DELETE", path: item.path, query: {}, body: { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: item.uid, resourceVersion: item.resourceVersion } }, contentType: "application/json", expectedStatusCodes: [200, 202, 404] }); rolledBack.push(item.name); } catch {}
  }
  return rolledBack;
}

export function createLaunch(dependencies: KubernetesDependencies): KubernetesHandler {
  return async (context): Promise<TaskEnactmentAccount<any, any>> => {
    const account = base(context);
    if (!context.allocationState || context.runState || context.allocationState.configurationDigest !== digest(context.configuration)) return { ...account, outcome: taskProviderRefusal("kubernetes-launch-state-invalid", null) };
    const client = dependencies.createClient(context.credentials, context.configuration); const created: Created[] = [];
    const refuse = async (outcome: TaskProviderOutcome): Promise<TaskEnactmentAccount<any, any>> => {
      if (outcome.kind !== "refusal" || created.length === 0) return { ...account, outcome };
      const rolledBack = await rollBack(client, created);
      const detail = outcome.detail !== null && typeof outcome.detail === "object" && !Array.isArray(outcome.detail) ? outcome.detail : {};
      return { ...account, outcome: { ...outcome, detail: { ...detail, rolledBack } } };
    };
    try {
      const configurationDigest = context.allocationState.configurationDigest; const namespace = context.configuration.namespace.name;
      const demand = context.definition.meta.computeConstraints as any; const program = taskProgramDelivery(context.definition); const delivery = await buildDelivery(context, dependencies); const names = objectNames(context.runId, configurationDigest);
      const owned = (role: string) => protectedMetadata({ runId: context.runId, configurationDigest, archiveSha256: program.archiveSha256, treeSha256: program.treeSha256, role });
      const metadata = (name: string, role: string, annotations: Record<string, string> = {}) => { const value = owned(role); return { name, namespace, labels: value.labels, annotations: { ...annotations, ...value.annotations } }; };
      const deliveryObjects = delivery.chunks.map((chunk, index) => withDesiredDigest({ apiVersion: "v1", kind: "Secret", metadata: metadata(names.deliverySecret(index), "delivery", { "sdlc.dev/blob": chunk.blob, "sdlc.dev/chunk-ordinal": String(chunk.ordinal), "sdlc.dev/chunk-count": String(chunk.count), "sdlc.dev/blob-sha256": chunk.sha256 }), immutable: true, type: "Opaque", data: { payload: kubernetesDeliveryPayload(chunk.bytes) } }));
      const carriageObject = withDesiredDigest({ apiVersion: "v1", kind: "Secret", metadata: metadata(names.carriageSecret, "carriage"), immutable: true, type: "Opaque", data: { [carriageModuleFile]: delivery.carriageData.module, [carriageManifestFile]: delivery.carriageData.manifest } });
      const statusObjects = delivery.manifest.statusSecrets.map((name, index) => withDesiredDigest({ apiVersion: "v1", kind: "Secret", metadata: metadata(name, "status", { "sdlc.dev/chunk-ordinal": String(index), "sdlc.dev/chunk-count": String(delivery.manifest.statusSecrets.length) }), type: "Opaque", data: { payload: "", protocol: b64("1"), runId: b64(context.runId) } }));
      const command = withDesiredDigest({ apiVersion: "v1", kind: "Secret", metadata: metadata(names.commandSecret, "command"), type: "Opaque", data: { payload: "", protocol: b64("1"), runId: b64(context.runId) } });
      const serviceAccount = withDesiredDigest({ apiVersion: "v1", kind: "ServiceAccount", metadata: metadata(names.serviceAccount, "service-account"), automountServiceAccountToken: false });
      const role = withDesiredDigest({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role", metadata: metadata(names.role, "role"), rules: [{ apiGroups: [""], resources: ["secrets"], resourceNames: [names.commandSecret, ...delivery.manifest.statusSecrets], verbs: ["get", "patch"] }] });
      const roleBinding = withDesiredDigest({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata: metadata(names.roleBinding, "role-binding"), subjects: [{ kind: "ServiceAccount", name: names.serviceAccount, namespace }], roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: names.role } });
      const service = withDesiredDigest(renderService({ configuration: context.configuration, runId: context.runId, configurationDigest, serviceName: names.service, metadata: metadata(names.service, "service") }));
      const ingressRoute = withDesiredDigest(renderIngressRoute({ configuration: context.configuration, runId: context.runId, serviceName: names.service, metadata: metadata(names.ingressRoute, "ingress-route") }));
      const pod = withDesiredDigest(renderPod({ configuration: context.configuration, demand, runId: context.runId, configurationDigest, archiveSha256: program.archiveSha256, treeSha256: program.treeSha256, deliveryNames: deliveryObjects.map((item) => item.metadata.name), carriageSecretName: names.carriageSecret }));
      const secrets = apiPath(namespace, "secrets");
      const deliverySecrets: KubernetesObjectIdentity[] = []; for (const item of deliveryObjects) deliverySecrets.push(await ensureObject(client, secrets, item, owned("delivery"), created, context.actIdentity));
      const carriageSecret = await ensureObject(client, secrets, carriageObject, owned("carriage"), created, context.actIdentity);
      const statusSecrets: KubernetesObjectIdentity[] = []; for (const item of statusObjects) statusSecrets.push(await ensureObject(client, secrets, item, owned("status"), created, context.actIdentity));
      const commandSecret = await ensureObject(client, secrets, command, owned("command"), created, context.actIdentity);
      const serviceAccountIdentity = await ensureObject(client, apiPath(namespace, "serviceaccounts"), serviceAccount, owned("service-account"), created, context.actIdentity);
      const roleIdentity = await ensureObject(client, rbacPath(namespace, "roles"), role, owned("role"), created, context.actIdentity);
      const roleBindingIdentity = await ensureObject(client, rbacPath(namespace, "rolebindings"), roleBinding, owned("role-binding"), created, context.actIdentity);
      const serviceIdentity = await ensureObject(client, apiPath(namespace, "services"), service, owned("service"), created, context.actIdentity);
      const ingressRouteIdentity = await ensureObject(client, ingressRoutePath(namespace), ingressRoute, owned("ingress-route"), created, context.actIdentity);
      let admitted: any = null;
      try { admitted = (await client.request<any>({ method: "POST", path: apiPath(namespace, "pods"), query: { dryRun: "All", fieldManager: context.configuration.api.fieldManager }, body: pod, contentType: "application/json", expectedStatusCodes: [201] })).body; }
      catch (error) { if (!(error instanceof KubernetesClientError) || error.result.kind !== "refusal" || error.result.name !== "kubernetes-conflict") throw error; }
      if (admitted !== null) { const changes = changedPointers(pod, admitted); if (changes.length) return await refuse(taskProviderRefusal("kubernetes-admission-mutated-pod", { changedPointers: changes })); }
      const podIdentity = await ensureObject(client, apiPath(namespace, "pods"), pod, owned("pod"), created, context.actIdentity);
      const witnessed = await client.request<any>({ method: "GET", path: apiPath(namespace, "pods", names.pod), query: {}, body: null, contentType: null, expectedStatusCodes: [200] });
      const runState: KubernetesRunState = { version: 1, runId: context.runId, configurationDigest, namespace, pod: { ...podIdentity, resourceVersion: witnessed.body.metadata.resourceVersion }, deliverySecrets, statusSecrets, carriageSecret, commandSecret, serviceAccount: serviceAccountIdentity, role: roleIdentity, roleBinding: roleBindingIdentity, service: serviceIdentity, ingressRoute: ingressRouteIdentity, runnerContainerName: context.configuration.runnerContainerName, lastStatusSequence: 0, lastCommandSequence: 0 };
      return { ...account, runState, providerTestimony: podTestimony(witnessed.body, dependencies.now().toISOString(), podIdentity.uid), environmentStatus: emptyEnvironmentStatus(), outcome: { kind: "witnessed" } };
    } catch (error) { return await refuse(failure(error, "kubernetes-launch-failed")); }
  };
}

async function observeState(context: KubernetesContext, dependencies: KubernetesDependencies) {
  if (!context.runState) throw new Error("kubernetes-run-state-required"); const client = dependencies.createClient(context.credentials, context.configuration); const state = context.runState;
  const payloads: Uint8Array[] = []; for (const item of state.statusSecrets) { const secret = (await client.request<any>({ method: "GET", path: apiPath(state.namespace, "secrets", item.name), query: {}, body: null, contentType: null, expectedStatusCodes: [200] })).body; if (secret.metadata.uid !== item.uid) throw new Error("kubernetes-status-object-conflict"); payloads.push(Uint8Array.from(Buffer.from(secret.data?.payload ?? "", "base64"))); }
  const folded = foldStatus(payloads, state, context.environmentStatus); const next = { ...state, lastStatusSequence: folded.lastSequence };
  let pod: any; try { pod = (await client.request<any>({ method: "GET", path: apiPath(state.namespace, "pods", state.pod.name), query: {}, body: null, contentType: null, expectedStatusCodes: [200] })).body; } catch (error) { if (error instanceof KubernetesClientError && error.result.kind === "refusal" && error.result.name === "kubernetes-not-found") return { state: next, environmentStatus: folded.environmentStatus, providerTestimony: { kind: "witnessed" as const, standing: "gone" as const, observedAt: dependencies.now().toISOString(), native: { pod: { name: state.pod.name, uid: state.pod.uid }, absent: true } } }; throw error; }
  return { state: next, environmentStatus: folded.environmentStatus, providerTestimony: podTestimony(pod, dependencies.now().toISOString(), state.pod.uid) };
}

export function createObserve(dependencies: KubernetesDependencies): KubernetesHandler { return async (context) => { const account = base(context); try { const observed = await observeState(context, dependencies); return { ...account, runState: observed.state, environmentStatus: observed.environmentStatus, providerTestimony: observed.providerTestimony, outcome: { kind: "witnessed" } }; } catch (error) { return { ...account, outcome: failure(error, "kubernetes-observe-failed") }; } }; }

export function cancelSettleMilliseconds(configuration: KubernetesConfiguration): number {
  return configuration.deletion.commandGraceMilliseconds + 2 * configuration.statusCarriage.commandPollMilliseconds + 2 * configuration.api.providerPollMilliseconds;
}

async function appendCancel(client: KubernetesApiClient, context: KubernetesContext, state: KubernetesRunState): Promise<number> {
  const path = apiPath(state.namespace, "secrets", state.commandSecret.name);
  for (let attempt = 0; ; attempt++) {
    const secret = (await client.request<any>({ method: "GET", path, query: {}, body: null, contentType: null, expectedStatusCodes: [200] })).body;
    if (secret.metadata.uid !== state.commandSecret.uid) throw new Error("kubernetes-command-object-conflict");
    const lines = Buffer.from(secret.data?.payload ?? "", "base64").toString("utf8").split("\n").filter(Boolean); const commands = commandLines(lines.join("\n"));
    const highest = commands.reduce((value, item) => Math.max(value, item.sequence), 0);
    if (commands.some((item) => item.kind === "cancel")) return highest;
    const sequence = highest + 1;
    const payload = [...lines, runnerCancelLine(state.runId, sequence, context.configuration.deletion.commandGraceMilliseconds)].join("\n");
    try { await client.request({ method: "PATCH", path, query: {}, body: { metadata: { resourceVersion: secret.metadata.resourceVersion }, data: { payload: b64(payload) } }, contentType: "application/merge-patch+json", expectedStatusCodes: [200] }); return sequence; }
    catch (error) { if (attempt > 0 || !(error instanceof KubernetesClientError) || error.result.kind !== "refusal" || error.result.name !== "kubernetes-conflict") throw error; }
  }
}

export function createCancel(dependencies: KubernetesDependencies): KubernetesHandler {
  return async (context) => {
    const account = base(context);
    try {
      if (!context.runState) return { ...account, outcome: taskProviderRefusal("kubernetes-run-state-required", null) };
      const client = dependencies.createClient(context.credentials, context.configuration); const state = context.runState;
      const lastCommandSequence = await appendCancel(client, context, state);
      const settleBy = dependencies.now().getTime() + cancelSettleMilliseconds(context.configuration);
      let observed = await observeState(context, dependencies);
      while (!observed.environmentStatus.entryExited && dependencies.now().getTime() < settleBy) { await dependencies.sleep(context.configuration.api.providerPollMilliseconds); observed = await observeState({ ...context, runState: observed.state, environmentStatus: observed.environmentStatus }, dependencies); }
      await client.request({ method: "DELETE", path: apiPath(state.namespace, "pods", state.pod.name), query: {}, body: { apiVersion: "v1", kind: "DeleteOptions", gracePeriodSeconds: context.configuration.deletion.gracePeriodSeconds, propagationPolicy: context.configuration.deletion.propagationPolicy, preconditions: { uid: state.pod.uid } }, contentType: "application/json", expectedStatusCodes: [200, 202, 404] });
      for (const [path, item] of [[ingressRoutePath(state.namespace, state.ingressRoute.name), state.ingressRoute], [apiPath(state.namespace, "services", state.service.name), state.service]] as const) await client.request({ method: "DELETE", path, query: {}, body: { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: item.uid } }, contentType: "application/json", expectedStatusCodes: [200, 202, 404] });
      const final = await observeState({ ...context, runState: { ...observed.state, lastCommandSequence }, environmentStatus: observed.environmentStatus }, dependencies);
      return { ...account, runState: final.state, environmentStatus: final.environmentStatus, providerTestimony: final.providerTestimony, outcome: { kind: "witnessed" } };
    } catch (error) { return { ...account, outcome: failure(error, "kubernetes-cancel-failed") }; }
  };
}

const retireDenials = new Set(["kubernetes-access-denied", "kubernetes-unauthenticated", "kubernetes-admission-refused", "kubernetes-invalid-object"]);
const denied = (error: unknown) => error instanceof KubernetesClientError && error.result.kind === "refusal" && retireDenials.has(error.result.name);

export function createRetire(dependencies: KubernetesDependencies): KubernetesHandler {
  return async (context) => {
    const account = base(context);
    try {
      if (!context.runState) return { ...account, runState: null, providerTestimony: { kind: "witnessed", standing: "gone", observedAt: dependencies.now().toISOString(), native: { remaining: [] } }, outcome: { kind: "witnessed" } };
      const client = dependencies.createClient(context.credentials, context.configuration); const state = context.runState;
      const targets = [["pods", state.pod] as const, ["ingressroutes", state.ingressRoute] as const, ["services", state.service] as const, ...state.deliverySecrets.map((item) => ["secrets", item] as const), ["secrets", state.carriageSecret] as const, ...state.statusSecrets.map((item) => ["secrets", item] as const), ["secrets", state.commandSecret] as const, ["rolebindings", state.roleBinding] as const, ["roles", state.role] as const, ["serviceaccounts", state.serviceAccount] as const];
      const remaining: string[] = []; let everyFailureDenied = true;
      for (const [plural, item] of targets) { const path = plural === "roles" || plural === "rolebindings" ? rbacPath(state.namespace, plural, item.name) : plural === "ingressroutes" ? ingressRoutePath(state.namespace, item.name) : apiPath(state.namespace, plural, item.name); try { await client.request({ method: "DELETE", path, query: {}, body: { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: item.uid } }, contentType: "application/json", expectedStatusCodes: [200, 202, 404, 409] }); } catch (error) { remaining.push(item.name); everyFailureDenied &&= denied(error); } }
      const providerTestimony = remaining.includes(state.pod.name) ? account.providerTestimony : { kind: "witnessed" as const, standing: "gone" as const, observedAt: dependencies.now().toISOString(), native: { remaining } };
      if (remaining.length === 0) return { ...account, runState: null, providerTestimony, outcome: { kind: "witnessed" } };
      return { ...account, providerTestimony, outcome: everyFailureDenied ? taskProviderRefusal("kubernetes-retire-refused", { remaining }) : taskProviderLostAnswer("RetireObjects", { remaining }) };
    } catch (error) { return { ...account, outcome: failure(error, "kubernetes-retire-failed") }; }
  };
}
