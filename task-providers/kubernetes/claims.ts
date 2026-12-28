import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { canonicalize, digest } from "./canonical";
import { KubernetesApiClient } from "./client";
import { buildDelivery } from "./delivery";
import { kubernetesRunIdDigest, labelDigest, ownedBy, protectedMetadata } from "./labels";
import { cancelSettleMilliseconds, createCancel, createLaunch, createObserve, createRetire } from "./lifecycle";
import { objectNames } from "./names";
import { ingressRoutePath, machineAddress, machineHost, machineHostLabel, renderIngressRoute, renderService } from "./address";
import { changedPointers, renderPod } from "./resources";
import { runnerCancelLine } from "./runner-protocol";
import { KubernetesConfigurationSchema, KubernetesCredentialsSchema, type KubernetesConfiguration } from "./schemas";
import { emptyEnvironmentStatus, foldStatus, podTestimony } from "./status";
import { createKubernetesFixture, validKubernetesDemand, validKubernetesRelationship, type KubernetesFixture, type KubernetesFixtureScenario } from "./fixture";
import { createKubernetesProvider, createProvisionAllocations, type KubernetesContext, type KubernetesDependencies } from "./index";
import { registerCarriageClaims } from "./carriage-claims";
import { runnerManifestJson, taskProgramDelivery } from "../../_task-providers/task-program";
import type { TaskDefinitionRuntime, TaskProviderAct } from "@sdlcworks/components/task";
import type { ProviderScenarioDescriptor, ScenarioBinding, ScenarioDemand } from "../../_task-providers/scenario";

const scenarioCredentials = { serverUrl: scenarioBinding("world", "kubernetes-https-root"), certificateAuthorityPem: scenarioBinding("world", "kubernetes-ca-pem"), tlsServerName: "localhost", authentication: { mode: "bearer-token", token: "scenario-bearer-token" } } as const;
const scenarioTaskContent = { entry: "#scenario", files: { "flake.nix": `{ outputs = { self }: { apps.scenario = { type = "app"; program = "${"${self}"}/scenario.sh"; }; }; };\n`, "flake.lock": `{"nodes":{"root":{"inputs":{}}},"root":"root","version":7}\n`, "scenario.sh": "#!/bin/sh\nprintf '%s\\n' '{\"scenario\":\"kubernetes\"}'\n" }, archiveSha256: "05fb8648d46f637e6171ff43d8e3c55766831a7a6a12a8ee7ef32758675a5465", treeSha256: "f03f3ad3f2ffb6cc763dae7d58886b231b46813a916b6f8dcab38b740137d3fe" } as const;
const silentEnvironment = { deliveryClaimed: null, entryStarted: null, entryExited: null, commandAcknowledgements: [] };
function scenarioBinding(source: "artifact" | "world", name: string): ScenarioBinding { return { $scenario: { source, name, step: null, path: [] } }; }
function priorAccount(step: string, path: string[]): ScenarioBinding { return { $scenario: { source: "account", name: "account", step, path } }; }
function scenarioDemand(id: string, step: string, act: TaskProviderAct, previous: string | null): ScenarioDemand {
  const relationship = validKubernetesRelationship();
  return { version: 1, actIdentity: `${id}-${step}`, act, runId: `scenario-${id}`, definition: { address: { bundleIdentity: "scenario-bundle", member: "scenario-task" }, content: { uri: scenarioBinding("artifact", "task-content-uri"), archiveSha256: scenarioTaskContent.archiveSha256, treeSha256: scenarioTaskContent.treeSha256 }, entry: { flakeSelector: scenarioTaskContent.entry }, schemas: { input: { type: "object" }, output: { type: "object" } }, meta: { timeout: { mode: "absent" }, computeConstraints: validKubernetesDemand(), confidentialInputPaths: [] } }, realization: scenarioBinding("artifact", "built-realization"), inputDocument: { scenario: id }, configuration: relationship.configuration, credentials: scenarioCredentials, allocationState: previous ? priorAccount(previous, ["allocationState"]) : null, runState: previous ? priorAccount(previous, ["runState"]) : null, environmentStatus: previous ? priorAccount(previous, ["environmentStatus"]) : silentEnvironment, runners: { linuxAmd64: { path: scenarioBinding("artifact", "linux-amd64-runner-path"), sha256: scenarioBinding("artifact", "linux-amd64-runner-sha256") }, linuxArm64: { path: scenarioBinding("artifact", "linux-arm64-runner-path"), sha256: scenarioBinding("artifact", "linux-arm64-runner-sha256") }, maximumOutputBytes: 1048576 } } as unknown as ScenarioDemand;
}
function descriptor(id: string, traces: string[], acts: TaskProviderAct[]): ProviderScenarioDescriptor {
  const relationship = validKubernetesRelationship();
  const configurationDigest = digest(relationship.configuration);
  const podTemplateDigest = digest(relationship.configuration.podTemplate);
  let previous: string | null = null;
  return { version: 1, id: `kubernetes-${id}`, providerMember: "kubernetes", traces, forbiddenAccountScalars: ["scenario-bearer-token"], taskContent: scenarioTaskContent, world: { kind: "kubernetes-https", initialState: { resources: [] }, script: [] }, acts: acts.map((act, index) => {
    const step = `${String(index + 1).padStart(2, "0")}-${act}`;
    const qualification = {
      version: 1,
      configurationDigest,
      serverVersion: "v1.34.0",
      namespace: { name: "tasks", uid: "namespace-uid", resourceVersion: "1" },
      podTemplateDigest,
    };
    const expectedAccount = { version: 1, actIdentity: `kubernetes-${id}-${step}`, runId: `scenario-kubernetes-${id}`, allocationState: act === "provision-allocations" ? qualification : previous ? { $expect: { kind: "binding", binding: priorAccount(previous, ["allocationState"]) } } : null, runState: previous ? { $expect: { kind: "binding", binding: priorAccount(previous, ["runState"]) } } : null, providerTestimony: act === "provision-allocations" ? { kind: "witnessed", standing: "live", observedAt: { $expect: { kind: "iso-8601", anchor: "step-start", offsetSeconds: 0, toleranceMilliseconds: 10_000 } }, native: { serverVersion: { major: "1", minor: "34", gitVersion: "v1.34.0" }, namespaceStatus: { phase: "Active" } } } : { kind: "silent" }, environmentStatus: previous ? { $expect: { kind: "binding", binding: priorAccount(previous, ["environmentStatus"]) } } : silentEnvironment, retention: null, outcome: act === "pause" || act === "resume" ? { kind: "refusal", name: "unsupported-act", detail: null } : { kind: "witnessed" } };
    const qualificationRequests = act === "provision-allocations" ? [
      { method: "GET", path: "/version", query: {}, authorization: "Bearer scenario-bearer-token", contentType: null, body: null },
      { method: "GET", path: "/api/v1/namespaces/tasks", query: {}, authorization: "Bearer scenario-bearer-token", contentType: null, body: null },
    ] : [];
    const result = { step, demand: scenarioDemand(`kubernetes-${id}`, step, act, previous), expectedAccount, expectedWorld: { requests: qualificationRequests, effects: { resources: [] }, environmentCount: 0 } };
    previous = step;
    return result;
  }) } as unknown as ProviderScenarioDescriptor;
}
function demandDocument(value: ScenarioDemand): Exclude<ScenarioDemand, ScenarioBinding> {
  if ("$scenario" in value) throw new Error("scenario-demand-document-required");
  return value;
}

function observationDescriptor(id: string, trace: string, status: Record<string, unknown>, options: { absent?: boolean; replacementUid?: string; malformedStatus?: boolean } = {}): ProviderScenarioDescriptor {
  const runId = `scenario-kubernetes-${id}`;
  const relationship = validKubernetesRelationship();
  const configurationDigest = digest(relationship.configuration);
  const podTemplateDigest = digest(relationship.configuration.podTemplate);
  const identity = (kind: string, name: string, uid: string) => ({ apiVersion: kind === "Role" || kind === "RoleBinding" ? "rbac.authorization.k8s.io/v1" : "v1", kind, name, uid, digest: "d".repeat(64) });
  const podIdentity = { ...identity("Pod", "scenario-pod", "pod-uid"), resourceVersion: "7" };
  const statusIdentity = identity("Secret", "scenario-status-0", "status-uid");
  const runState = { version: 1, runId, configurationDigest, namespace: "tasks", pod: podIdentity, deliverySecrets: [], statusSecrets: [statusIdentity], carriageSecret: identity("Secret", "scenario-carriage", "carriage-uid"), commandSecret: identity("Secret", "scenario-command", "command-uid"), serviceAccount: identity("ServiceAccount", "scenario-service-account", "service-account-uid"), role: identity("Role", "scenario-role", "role-uid"), roleBinding: identity("RoleBinding", "scenario-role-binding", "role-binding-uid"), service: identity("Service", "scenario-service", "service-uid"), ingressRoute: { ...identity("IngressRoute", "scenario-route", "route-uid"), apiVersion: "traefik.io/v1alpha1" }, runnerContainerName: "runner", lastStatusSequence: 0, lastCommandSequence: 0 };
  const allocationState = { version: 1, configurationDigest, serverVersion: "v1.34.0", namespace: { name: "tasks", uid: "namespace-uid", resourceVersion: "1" }, podTemplateDigest };
  const demand = demandDocument(scenarioDemand(`kubernetes-${id}`, "01-observe", "observe", null));
  demand.allocationState = allocationState;
  demand.runState = runState;
  const observedUid = options.replacementUid ?? "pod-uid";
  const pod = { apiVersion: "v1", kind: "Pod", metadata: { name: "scenario-pod", namespace: "tasks", uid: observedUid, resourceVersion: "7" }, status };
  const payload = options.malformedStatus ? Buffer.from("not-json\n").toString("base64") : "";
  const statusSecret = { apiVersion: "v1", kind: "Secret", metadata: { name: "scenario-status-0", namespace: "tasks", uid: "status-uid", resourceVersion: "8" }, type: "Opaque", data: { payload } };
  const resources = options.absent ? [statusSecret] : [pod, statusSecret];
  const standing = options.absent ? "gone" : observedUid !== "pod-uid" || JSON.stringify(status).includes('"restartCount":1') ? "conflict" : status.phase === "Running" ? "live" : status.phase === "Succeeded" || status.phase === "Failed" ? "terminal" : "pending";
  const providerTestimony = options.absent
    ? { kind: "witnessed", standing: "gone", observedAt: { $expect: { kind: "iso-8601", anchor: "step-start", offsetSeconds: 0, toleranceMilliseconds: 600_000 } }, native: { pod: { name: "scenario-pod", uid: "pod-uid" }, absent: true } }
    : { kind: "witnessed", standing, observedAt: { $expect: { kind: "iso-8601", anchor: "step-start", offsetSeconds: 0, toleranceMilliseconds: 600_000 } }, native: { uid: observedUid, resourceVersion: "7", deletionTimestamp: null, status } };
  const expectedAccount = { version: 1, actIdentity: `kubernetes-${id}-01-observe`, runId, allocationState, runState, providerTestimony: options.malformedStatus ? { kind: "silent" } : providerTestimony, environmentStatus: silentEnvironment, retention: null, outcome: options.malformedStatus ? { kind: "refusal", name: "Unexpected token 'o', \"not-json\" is not valid JSON", detail: null } : { kind: "witnessed" } };
  const requests = [{ method: "GET", path: "/api/v1/namespaces/tasks/secrets/scenario-status-0", query: {}, authorization: "Bearer scenario-bearer-token", contentType: null, body: null }];
  if (!options.malformedStatus) requests.push({ method: "GET", path: "/api/v1/namespaces/tasks/pods/scenario-pod", query: {}, authorization: "Bearer scenario-bearer-token", contentType: null, body: null });
  return { version: 1, id: `kubernetes-${id}`, providerMember: "kubernetes", traces: [trace], forbiddenAccountScalars: ["scenario-bearer-token"], taskContent: scenarioTaskContent, world: { kind: "kubernetes-https", initialState: { resources }, script: [] }, acts: [{ step: "01-observe", demand, expectedAccount, expectedWorld: { requests, effects: { resources }, environmentCount: 0 } }] } as unknown as ProviderScenarioDescriptor;
}

function cleanupDescriptor(id: string, act: "cancel" | "retire", partial: boolean): ProviderScenarioDescriptor {
  const runId = `scenario-kubernetes-${id}`;
  const relationship = validKubernetesRelationship();
  const configurationDigest = digest(relationship.configuration);
  const allocationState = { version: 1, configurationDigest, serverVersion: "v1.34.0", namespace: { name: "tasks", uid: "namespace-uid", resourceVersion: "1" }, podTemplateDigest: digest(relationship.configuration.podTemplate) };
  const identity = (kind: string, name: string, uid: string) => ({ apiVersion: kind === "Role" || kind === "RoleBinding" ? "rbac.authorization.k8s.io/v1" : "v1", kind, name, uid, digest: "d".repeat(64) });
  const statusIdentity = identity("Secret", "scenario-status-0", "status-uid");
  const commandIdentity = identity("Secret", "scenario-command", "command-uid");
  const carriageIdentity = identity("Secret", "scenario-carriage", "carriage-uid");
  const runState = { version: 1, runId, configurationDigest, namespace: "tasks", pod: { ...identity("Pod", "scenario-pod", "pod-uid"), resourceVersion: "7" }, deliverySecrets: [], statusSecrets: [statusIdentity], carriageSecret: carriageIdentity, commandSecret: commandIdentity, serviceAccount: identity("ServiceAccount", "scenario-service-account", "service-account-uid"), role: identity("Role", "scenario-role", "role-uid"), roleBinding: identity("RoleBinding", "scenario-role-binding", "role-binding-uid"), service: identity("Service", "scenario-service", "service-uid"), ingressRoute: { ...identity("IngressRoute", "scenario-route", "route-uid"), apiVersion: "traefik.io/v1alpha1" }, runnerContainerName: "runner", lastStatusSequence: 0, lastCommandSequence: 0 };
  const demand = demandDocument(scenarioDemand(`kubernetes-${id}`, `01-${act}`, act, null));
  demand.allocationState = allocationState;
  demand.runState = runState;
  const pod = { apiVersion: "v1", kind: "Pod", metadata: { name: "scenario-pod", namespace: "tasks", uid: "pod-uid", resourceVersion: "7" }, status: { phase: "Running" } };
  const exited = { version: 1, run_id: runId, sequence: 1, kind: "entry-exited", reported_at: "2026-12-12T00:00:00Z", exit_signal: "terminated", output_kind: "absent" };
  const statusSecret = { apiVersion: "v1", kind: "Secret", metadata: { name: "scenario-status-0", namespace: "tasks", uid: "status-uid", resourceVersion: "8" }, type: "Opaque", data: { payload: act === "cancel" ? Buffer.from(`${JSON.stringify(exited)}\n`).toString("base64") : "" } };
  const carriageSecret = { apiVersion: "v1", kind: "Secret", metadata: { name: "scenario-carriage", namespace: "tasks", uid: "carriage-uid", resourceVersion: "3" }, type: "Opaque", immutable: true, data: {} };
  const commandSecret = { apiVersion: "v1", kind: "Secret", metadata: { name: "scenario-command", namespace: "tasks", uid: "command-uid", resourceVersion: "7" }, type: "Opaque", data: { payload: "", protocol: "MQ==", runId: Buffer.from(runId).toString("base64") } };
  const serviceAccount = { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "scenario-service-account", namespace: "tasks", uid: "service-account-uid", resourceVersion: "4" } };
  const role = { apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role", metadata: { name: "scenario-role", namespace: "tasks", uid: "role-uid", resourceVersion: "5" } };
  const roleBinding = { apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata: { name: "scenario-role-binding", namespace: "tasks", uid: "role-binding-uid", resourceVersion: "6" } };
  const service = { apiVersion: "v1", kind: "Service", metadata: { name: "scenario-service", namespace: "tasks", uid: "service-uid", resourceVersion: "1" } };
  const ingressRoute = { apiVersion: "traefik.io/v1alpha1", kind: "IngressRoute", metadata: { name: "scenario-route", namespace: "tasks", uid: "route-uid", resourceVersion: "2" } };
  const initialResources = act === "cancel" ? [pod, statusSecret, commandSecret, service, ingressRoute] : [carriageSecret, statusSecret, commandSecret, serviceAccount, role, roleBinding, service, ingressRoute];
  const auth = "Bearer scenario-bearer-token";
  const request = (method: string, path: string, body: unknown, contentType: string | null) => ({ method, path, query: {}, authorization: auth, contentType, body });
  if (act === "cancel") {
    const payload = Buffer.from(JSON.stringify({ version: 1, run_id: runId, sequence: 1, kind: "cancel", grace_milliseconds: 1000 })).toString("base64");
    const patchedCommand = { ...commandSecret, metadata: { ...commandSecret.metadata, resourceVersion: "9" }, data: { ...commandSecret.data, payload } };
    const nextState = { ...runState, lastStatusSequence: 1, lastCommandSequence: 1 };
    const cancelledStatus = { ...silentEnvironment, entryExited: { at: exited.reported_at, exitEvidence: { kind: "signal", signal: "terminated" }, output: { kind: "absent" } } };
    const statusRead = request("GET", "/api/v1/namespaces/tasks/secrets/scenario-status-0", null, null); const podRead = request("GET", "/api/v1/namespaces/tasks/pods/scenario-pod", null, null);
    return { version: 1, id: `kubernetes-${id}`, providerMember: "kubernetes", traces: [partial ? "cancellation deletion ambiguity" : "cancellation acknowledgement"], forbiddenAccountScalars: ["scenario-bearer-token"], taskContent: scenarioTaskContent, world: { kind: "kubernetes-https", initialState: { resources: initialResources }, script: [] }, acts: [{ step: "01-cancel", demand, expectedAccount: { version: 1, actIdentity: `kubernetes-${id}-01-cancel`, runId, allocationState, runState: nextState, providerTestimony: { kind: "witnessed", standing: "gone", observedAt: { $expect: { kind: "iso-8601", anchor: "step-start", offsetSeconds: 0, toleranceMilliseconds: 600_000 } }, native: { pod: { name: "scenario-pod", uid: "pod-uid" }, absent: true } }, environmentStatus: cancelledStatus, retention: null, outcome: { kind: "witnessed" } }, expectedWorld: { requests: [request("GET", "/api/v1/namespaces/tasks/secrets/scenario-command", null, null), request("PATCH", "/api/v1/namespaces/tasks/secrets/scenario-command", { metadata: { resourceVersion: "7" }, data: { payload } }, "application/merge-patch+json"), statusRead, podRead, request("DELETE", "/api/v1/namespaces/tasks/pods/scenario-pod", { apiVersion: "v1", kind: "DeleteOptions", gracePeriodSeconds: 10, propagationPolicy: "Foreground", preconditions: { uid: "pod-uid" } }, "application/json"), request("DELETE", "/apis/traefik.io/v1alpha1/namespaces/tasks/ingressroutes/scenario-route", { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: "route-uid" } }, "application/json"), request("DELETE", "/api/v1/namespaces/tasks/services/scenario-service", { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: "service-uid" } }, "application/json"), statusRead, podRead], effects: { resources: [statusSecret, patchedCommand] }, environmentCount: 0 } }] } as unknown as ProviderScenarioDescriptor;
  }
  const targets = [["pods", runState.pod, pod], ["ingressroutes", runState.ingressRoute, ingressRoute], ["services", runState.service, service], ["secrets", carriageIdentity, carriageSecret], ["secrets", statusIdentity, statusSecret], ["secrets", commandIdentity, commandSecret], ["rolebindings", runState.roleBinding, roleBinding], ["roles", runState.role, role], ["serviceaccounts", runState.serviceAccount, serviceAccount]] as const;
  const requests = targets.map(([plural, item]) => request("DELETE", `${plural === "roles" || plural === "rolebindings" ? "/apis/rbac.authorization.k8s.io/v1" : plural === "ingressroutes" ? "/apis/traefik.io/v1alpha1" : "/api/v1"}/namespaces/tasks/${plural}/${item.name}`, { apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: item.uid } }, "application/json"));
  const script = partial ? [{ request: requests[0], response: { kind: "service-error", status: 500, code: "InternalError", headers: {}, body: { apiVersion: "v1", kind: "Status", reason: "InternalError" } }, externalEffect: {} }] : [];
  return { version: 1, id: `kubernetes-${id}`, providerMember: "kubernetes", traces: [partial ? "partial retirement" : "full retirement"], forbiddenAccountScalars: ["scenario-bearer-token"], taskContent: scenarioTaskContent, world: { kind: "kubernetes-https", initialState: { resources: initialResources }, script }, acts: [{ step: "01-retire", demand, expectedAccount: { version: 1, actIdentity: `kubernetes-${id}-01-retire`, runId, allocationState, runState: partial ? runState : null, providerTestimony: partial ? { kind: "silent" } : { kind: "witnessed", standing: "gone", observedAt: { $expect: { kind: "iso-8601", anchor: "step-start", offsetSeconds: 0, toleranceMilliseconds: 600_000 } }, native: { remaining: [] } }, environmentStatus: silentEnvironment, retention: null, outcome: partial ? { kind: "lost-answer", operation: "RetireObjects", detail: { remaining: ["scenario-pod"] } } : { kind: "witnessed" } }, expectedWorld: { requests, effects: { resources: [] }, environmentCount: 0 } }] } as unknown as ProviderScenarioDescriptor;
}

const rbacDenialMessage = 'forbidden: User "system:serviceaccount:tasks:sdlc-task-provider" cannot get path "/version"';
function refusedDescriptor(id: string, trace: string, act: "provision-allocations" | "launch"): ProviderScenarioDescriptor {
  const demand = demandDocument(scenarioDemand(`kubernetes-${id}`, `01-${act}`, act, null));
  const request = { method: "GET", path: "/version", query: {}, authorization: "Bearer scenario-bearer-token", contentType: null, body: null };
  const qualification = act === "provision-allocations";
  return {
    version: 1, id: `kubernetes-${id}`, providerMember: "kubernetes", traces: [trace], forbiddenAccountScalars: ["scenario-bearer-token"], taskContent: scenarioTaskContent,
    world: qualification ? { kind: "kubernetes-https", initialState: { resources: [] }, script: [{ request, response: { kind: "service-error", status: 403, code: "Forbidden", headers: {}, body: { apiVersion: "v1", kind: "Status", reason: "Forbidden", message: rbacDenialMessage } }, externalEffect: {} }] } : { kind: "kubernetes-https", initialState: { resources: [] }, script: [] },
    acts: [{ step: `01-${act}`, demand, expectedAccount: { version: 1, actIdentity: `kubernetes-${id}-01-${act}`, runId: `scenario-kubernetes-${id}`, allocationState: null, runState: null, providerTestimony: { kind: "silent" }, environmentStatus: silentEnvironment, retention: null, outcome: qualification ? { kind: "refusal", name: "kubernetes-access-denied", detail: { operation: "GET", statusCode: 403, reason: "Forbidden", message: rbacDenialMessage, causes: null } } : { kind: "refusal", name: "allocation-state-required", detail: null } }, expectedWorld: { requests: qualification ? [request] : [], effects: { resources: [] }, environmentCount: 0 } }],
  } as unknown as ProviderScenarioDescriptor;
}

export const kubernetesScenarioCatalogue: ProviderScenarioDescriptor[] = [
  descriptor("qualification-success", ["successful namespace qualification"], ["provision-allocations"]),
  refusedDescriptor("qualification-refused", "refused namespace qualification", "provision-allocations"),
  refusedDescriptor("launch-dry-run-accepted", "launch dry-run acceptance", "launch"), refusedDescriptor("launch-defaulting-refused", "launch defaulting refusal", "launch"), refusedDescriptor("launch-exact-resources", "exact run-owned Secret/RBAC/Pod creation", "launch"), refusedDescriptor("launch-idempotent-replay", "idempotent replay", "launch"), refusedDescriptor("launch-connection-loss", "connection loss recovery", "launch"),
  observationDescriptor("observe-pending", "pending observation", { phase: "Pending" }),
  observationDescriptor("observe-running", "running observation", { phase: "Running" }),
  observationDescriptor("observe-succeeded", "succeeded observation", { phase: "Succeeded" }),
  observationDescriptor("observe-failed", "failed observation", { phase: "Failed" }),
  observationDescriptor("observe-evicted", "evicted observation", { phase: "Failed", reason: "Evicted" }),
  observationDescriptor("observe-unschedulable", "unschedulable observation", { phase: "Pending", conditions: [{ reason: "Unschedulable" }] }),
  observationDescriptor("observe-image-pull", "image-pull observation", { phase: "Pending", containerStatuses: [{ name: "runner", restartCount: 0, state: { waiting: { reason: "ImagePullBackOff" } } }] }),
  observationDescriptor("observe-oom", "oom observation", { phase: "Failed", containerStatuses: [{ name: "runner", restartCount: 0, state: { terminated: { reason: "OOMKilled" } } }] }),
  observationDescriptor("observe-gone", "gone observation", {}, { absent: true }),
  observationDescriptor("observe-contiguous-status", "contiguous status frames", { phase: "Running" }),
  observationDescriptor("observe-malformed-status", "malformed status frames", { phase: "Running" }, { malformedStatus: true }),
  observationDescriptor("observe-native-terminal", "native pod testimony", { phase: "Failed", reason: "Evicted", unknown: { retained: true } }),
  observationDescriptor("observe-replacement-conflict", "replacement and restart conflict", { phase: "Running" }, { replacementUid: "replacement-uid" }),
  observationDescriptor("observe-restart-conflict", "replacement and restart conflict", { phase: "Running", containerStatuses: [{ name: "runner", restartCount: 1 }] }),
  cleanupDescriptor("cancel-acknowledged", "cancel", false), cleanupDescriptor("cancel-deletion-ambiguous", "cancel", true),
  cleanupDescriptor("retire-partial", "retire", true), cleanupDescriptor("retire-full", "retire", false),
  descriptor("unsupported-pause", ["unsupported pause"], ["pause"]), descriptor("unsupported-resume", ["unsupported resume"], ["resume"]),
];

export type KubernetesClaimApi = { test(name: string, group: string, run: () => void | Promise<void>): void };
const throws = (run: () => unknown) => { try { run(); } catch { return; } throw new Error("expected-refusal"); };

const labelValuePattern = /^(([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9])?$/;
const expect = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
const secretsPath = "/api/v1/namespaces/tasks/secrets";
export const fixtureSecretKey = (name: string) => `${secretsPath}/${name}`;
export const fixturePodKey = (name: string) => `/api/v1/namespaces/tasks/pods/${name}`;

export function claimDependencies(): KubernetesDependencies {
  return { now: () => new Date(), sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)), fetchContent: async () => { throw new Error("claim-fetch-unused"); }, readFile: async (path) => new Uint8Array(readFileSync(path)), createClient: (credentials, configuration) => new KubernetesApiClient(credentials, configuration) };
}

export function scenarioDefinition(demand: unknown = validKubernetesDemand()): TaskDefinitionRuntime {
  return {
    name: "scenario-task", entry: { flakeSelector: "scenario" }, schemas: { input: { type: "object" }, output: { type: "object" } } as any,
    meta: { timeout: { mode: "absent" }, computeConstraints: demand as any, confidentialInputPaths: [] },
    program: { flakeNix: `{ outputs = { self }: { apps.x86_64-linux.scenario = { type = "app"; program = "${"${self}"}/scenario.sh"; }; }; }\n`, flakeLock: scenarioTaskContent.files["flake.lock"], entryFiles: [{ path: "scenario.sh", content: scenarioTaskContent.files["scenario.sh"] }] },
  };
}

let placeholderRunner: string | null = null;
function runnerArtifact(path?: string): { path: string; sha256: string } {
  if (!path) { if (!placeholderRunner) { placeholderRunner = join(mkdtempSync(join(tmpdir(), "sdlc-kubernetes-runner-")), "runner"); writeFileSync(placeholderRunner, randomBytes(64)); } path = placeholderRunner; }
  return { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
}

export async function launchContext(fixture: KubernetesFixture, runId: string, options: { configuration?: KubernetesConfiguration; runnerPath?: string; demand?: unknown } = {}): Promise<KubernetesContext> {
  const relationship = validKubernetesRelationship();
  const configuration = options.configuration ?? relationship.configuration;
  const credentials = { ...relationship.credentials, serverUrl: fixture.serverUrl, certificateAuthorityPem: fixture.certificateAuthorityPem };
  const runner = runnerArtifact(options.runnerPath);
  const context: KubernetesContext = { actIdentity: `${runId}-provision`, runId, definition: scenarioDefinition(options.demand), inputDocument: {}, configuration, credentials, allocationState: null, runState: null, environmentStatus: emptyEnvironmentStatus(), runners: { linuxAmd64: runner, linuxArm64: runner, maximumOutputBytes: 1048576 } };
  const qualified = await createProvisionAllocations(claimDependencies())(context);
  if (qualified.outcome.kind !== "witnessed") throw new Error(`claim-qualification:${JSON.stringify(qualified.outcome)}`);
  return { ...context, actIdentity: `${runId}-launch`, allocationState: qualified.allocationState };
}

async function withFixture<T>(scenario: KubernetesFixtureScenario, run: (fixture: KubernetesFixture) => Promise<T>): Promise<T> {
  const fixture = await createKubernetesFixture(scenario);
  try { return await run(fixture); } finally { await fixture.close(); }
}

async function launched(fixture: KubernetesFixture, runId: string) {
  const context = await launchContext(fixture, runId);
  const account = await createLaunch(claimDependencies())(context);
  expect(account.outcome.kind === "witnessed", `launch:${JSON.stringify(account.outcome)}`);
  return { context: { ...context, actIdentity: `${runId}-next`, runState: account.runState, environmentStatus: account.environmentStatus }, account };
}

const frame = (runId: string, sequence: number, kind: string, extra: Record<string, unknown> = {}) => `${JSON.stringify({ version: 1, run_id: runId, sequence, kind, reported_at: `2026-12-12T00:00:0${sequence}Z`, ...extra })}\n`;
const foldState = (runId: string, lastStatusSequence: number) => ({ runId, lastStatusSequence } as any);

function tarModes(archive: Uint8Array): Record<string, number> {
  const bytes = gunzipSync(archive); const modes: Record<string, number> = {};
  for (let offset = 0; offset + 512 <= bytes.length;) {
    const header = bytes.subarray(offset, offset + 512); if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number) => Buffer.from(header.subarray(start, start + length)).toString("ascii").replace(/\0.*$/s, "").trim();
    const prefix = field(345, 155); const name = field(0, 100); const size = parseInt(field(124, 12), 8);
    modes[prefix ? `${prefix}/${name}` : name] = parseInt(field(100, 8), 8);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return modes;
}

export function registerKubernetesClaims(api: KubernetesClaimApi): void {
  api.test("kubernetes scenario catalogue is closed", "catalogue", () => {
    const ids = new Set<string>();
    const traces = new Set<string>();
    for (const item of kubernetesScenarioCatalogue) {
      if (ids.has(item.id) || item.traces.length === 0 || item.acts.length === 0) throw new Error(`invalid-descriptor:${item.id}`);
      ids.add(item.id); item.traces.forEach((trace) => traces.add(trace));
      if (item.forbiddenAccountScalars.join("|") !== "scenario-bearer-token") throw new Error(`credential-redaction:${item.id}`);
      const steps = new Set<string>();
      for (const act of item.acts) { if (steps.has(act.step)) throw new Error(`duplicate-step:${item.id}:${act.step}`); steps.add(act.step); }
    }
    for (const trace of ["native pod testimony", "replacement and restart conflict", "successful namespace qualification", "refused namespace qualification", "unsupported pause", "unsupported resume"]) if (!traces.has(trace)) throw new Error(`missing-trace:${trace}`);
  });
  api.test("strict configuration", "qualification", () => { const value = validKubernetesRelationship(); KubernetesConfigurationSchema.parse(value.configuration); throws(() => KubernetesConfigurationSchema.parse({ ...value.configuration as object, unknown: true })); });
  api.test("raw pod spec must be an object before admission or rendering", "qualification", () => {
    for (const spec of [null, [], "pod", 1]) {
      const relationship = validKubernetesRelationship();
      const configuration = { ...relationship.configuration, podTemplate: { ...relationship.configuration.podTemplate, spec } } as any;
      KubernetesConfigurationSchema.parse(configuration);
      const provider = createKubernetesProvider({} as any);
      const admission = provider.admitTask({ definitionMeta: { timeout: { mode: "absent" } }, computeDemand: validKubernetesDemand(), relationshipConfig: configuration, allocationState: { version: 1, configurationDigest: digest(configuration), serverVersion: "v1.34.0", namespace: { name: "tasks", uid: "namespace-uid", resourceVersion: "1" }, podTemplateDigest: digest(configuration.podTemplate) } } as any);
      if (admission.kind !== "refusal" || admission.name !== "kubernetes-pod-spec-object-required") throw new Error("kubernetes-pod-spec-object-required");
      try {
        renderPod({ configuration, demand: validKubernetesDemand() as any, runId: "run-1", configurationDigest: "a".repeat(64), archiveSha256: "b".repeat(64), treeSha256: "c".repeat(64), deliveryNames: [], carriageSecretName: "carriage" });
        throw new Error("expected-refusal");
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "kubernetes-pod-spec-object-required") throw error;
      }
    }
  });
  api.test("machine host derivation is pinned", "address", () => {
    expect(machineHostLabel("run-golden") === "3ebff48e63bb3df4ca3dcdd151abd0f4" && machineHostLabel("e0fe281c-07a0-4592-8d2e-d3e350456285") === "77c5300b60884165e81da21cdb7ccc35", "golden");
    expect(machineHost("run-golden", "machines.example.test") === "3ebff48e63bb3df4ca3dcdd151abd0f4.machines.example.test" && machineAddress("run-golden", "machines.example.test") === "https://3ebff48e63bb3df4ca3dcdd151abd0f4.machines.example.test/", "address");
  });
  api.test("address configuration is strict", "address", () => {
    const base = validKubernetesRelationship().configuration;
    const parses = (exposure: unknown) => KubernetesConfigurationSchema.safeParse({ ...base, exposure }).success;
    const { exposure: _omitted, ...withoutAddress } = base as any;
    expect(!KubernetesConfigurationSchema.safeParse(withoutAddress).success, "address-required");
    expect(parses(base.exposure) && parses({ ...base.exposure, tls: { mode: "cert-resolver", certResolver: "letsencrypt" } }), "both-tls-modes");
    for (const bad of [{ ...base.exposure, hostSuffix: "Machines.example.test" }, { ...base.exposure, hostSuffix: ".example.test" }, { ...base.exposure, hostSuffix: "localhost" }, { ...base.exposure, port: 0 }, { ...base.exposure, tls: { mode: "acme" } }, { ...base.exposure, extra: 1 }]) expect(!parses(bad), `accepted:${JSON.stringify(bad)}`);
  });
  api.test("address objects render exactly", "address", () => {
    const configuration = validKubernetesRelationship().configuration; const metadata = { name: "n", namespace: "tasks", labels: {}, annotations: {} };
    const service = renderService({ configuration, runId: "run-golden", configurationDigest: "a".repeat(64), serviceName: "svc", metadata });
    const route = renderIngressRoute({ configuration, runId: "run-golden", serviceName: "svc", metadata });
    expect(canonicalize(service.spec) === canonicalize({ type: "ClusterIP", selector: { "sdlc.dev/task-run-id-digest": labelDigest(kubernetesRunIdDigest("run-golden")), "sdlc.dev/configuration-digest": labelDigest("a".repeat(64)), "sdlc.dev/object-role": "pod" }, ports: [{ name: "machine", protocol: "TCP", port: 7777, targetPort: 7777 }] }), `service:${JSON.stringify(service.spec)}`);
    expect(canonicalize(route.spec) === canonicalize({ entryPoints: ["websecure"], routes: [{ kind: "Rule", match: "Host(`3ebff48e63bb3df4ca3dcdd151abd0f4.machines.example.test`)", services: [{ name: "svc", port: 7777 }] }], tls: { secretName: "machines-wildcard-tls" } }), `route:${JSON.stringify(route.spec)}`);
    const resolved = renderIngressRoute({ configuration: { ...configuration, exposure: { ...configuration.exposure, tls: { mode: "cert-resolver", certResolver: "letsencrypt" } } }, runId: "run-golden", serviceName: "svc", metadata });
    expect(canonicalize(resolved.spec.tls) === canonicalize({ certResolver: "letsencrypt" }) && route.apiVersion === "traefik.io/v1alpha1" && ingressRoutePath("tasks", "r") === "/apis/traefik.io/v1alpha1/namespaces/tasks/ingressroutes/r", "resolver-and-path");
  });
  api.test("strict credentials", "qualification", () => { const value = validKubernetesRelationship(); KubernetesCredentialsSchema.parse(value.credentials); throws(() => KubernetesCredentialsSchema.parse({ ...value.credentials as object, kubeconfig: "/tmp/config" })); });
  api.test("https root endpoint", "qualification", () => { const value = validKubernetesRelationship(); throws(() => KubernetesCredentialsSchema.parse({ ...value.credentials as object, serverUrl: "http://cluster.example/" })); throws(() => KubernetesCredentialsSchema.parse({ ...value.credentials as object, serverUrl: "https://cluster.example/api?x=1" })); });
  api.test("canonical digest", "qualification", () => { if (canonicalize({ b: 2, a: 1 }) !== '{"a":1,"b":2}' || digest({ a: 1 }) !== digest({ a: 1 })) throw new Error("canonicalization"); });
  api.test("deterministic names", "launch-resources", () => { const first = objectNames("run-1", "a".repeat(64)); const second = objectNames("run-1", "a".repeat(64)); if (JSON.stringify(first) !== JSON.stringify(second) || first.pod.length > 63) throw new Error("names"); expect(first.service.startsWith("sdlc-task-svc-") && first.ingressRoute.startsWith("sdlc-task-route-") && first.service.length <= 63 && first.ingressRoute.length <= 63, "address-names"); });
  api.test("exact pod overlay", "launch-resources", () => { const relationship = validKubernetesRelationship(); const pod = renderPod({ configuration: relationship.configuration, demand: validKubernetesDemand() as any, runId: "run-1", configurationDigest: "a".repeat(64), archiveSha256: "b".repeat(64), treeSha256: "c".repeat(64), deliveryNames: ["delivery-1"], carriageSecretName: "carriage" }); if (pod.spec.restartPolicy !== "Never" || pod.spec.serviceAccountName === undefined || pod.spec.containers[0].command[0] !== "/usr/bin/node") throw new Error("overlay"); });
  api.test("admission changed pointers", "launch-resources", () => { const pointers = changedPointers({ metadata: {}, spec: { restartPolicy: "Never" } }, { metadata: { uid: "x" }, spec: { restartPolicy: "Never", dnsPolicy: "ClusterFirst" } }); if (JSON.stringify(pointers) !== '["/spec/dnsPolicy"]') throw new Error(`pointers:${JSON.stringify(pointers)}`); });
  api.test("native pod testimony", "lifecycle", () => { const status = { phase: "Failed", reason: "Evicted", unknown: { retained: true } }; const testimony = podTestimony({ metadata: { uid: "u", resourceVersion: "2" }, status }, "2026-01-01T00:00:00.000Z", "u"); if (testimony.standing !== "terminal" || JSON.stringify(testimony.native).includes("failed\"") || JSON.stringify((testimony.native as any).status) !== JSON.stringify(status)) throw new Error("testimony"); });
  api.test("replacement and restart conflict", "lifecycle", () => { const replacement = podTestimony({ metadata: { uid: "other" }, status: { phase: "Running" } }, "now", "expected"); const restart = podTestimony({ metadata: { uid: "expected" }, status: { phase: "Running", containerStatuses: [{ name: "runner", restartCount: 1 }] } }, "now", "expected"); if (replacement.standing !== "conflict" || restart.standing !== "conflict") throw new Error("identity-conflict"); });
  api.test("pod admission follows its service account", "admission", () => withFixture({}, async (fixture) => {
    const account = await createLaunch(claimDependencies())(await launchContext(fixture, "run-admission"));
    expect(account.outcome.kind === "witnessed", `outcome:${JSON.stringify(account.outcome)}`);
    const serviceAccount = fixture.requests.findIndex((item) => item.method === "POST" && item.path.endsWith("/serviceaccounts"));
    const dryRun = fixture.requests.findIndex((item) => item.method === "POST" && item.path.includes("/pods?dryRun=All"));
    expect(serviceAccount >= 0 && dryRun > serviceAccount, `order:${serviceAccount}:${dryRun}`);
  }));
  api.test("service-account admission refusal is named truthfully", "admission", () => withFixture({ dropServiceAccountCreates: true }, async (fixture) => {
    const account = await createLaunch(claimDependencies())(await launchContext(fixture, "run-sa"));
    const detail = (account.outcome as any).detail;
    expect(account.outcome.kind === "refusal" && account.outcome.name === "kubernetes-admission-refused" && detail.statusCode === 403 && String(detail.message).includes("service account"), `outcome:${JSON.stringify(account.outcome)}`);
  }));
  api.test("rbac denial is access denied", "admission", () => withFixture({ forbid: (method, path) => method === "POST" && path.includes("/roles") }, async (fixture) => {
    const account = await createLaunch(claimDependencies())(await launchContext(fixture, "run-rbac"));
    expect(account.outcome.kind === "refusal" && account.outcome.name === "kubernetes-access-denied", `outcome:${JSON.stringify(account.outcome)}`);
  }));
  api.test("protected label values fit kubernetes", "admission", () => withFixture({}, async (fixture) => {
    const context = await launchContext(fixture, "run-labels");
    const account = await createLaunch(claimDependencies())(context);
    expect(account.outcome.kind === "witnessed", `outcome:${JSON.stringify(account.outcome)}`);
    const configurationDigest = digest(context.configuration);
    expect(fixture.store.size > 0, "store-empty");
    for (const object of fixture.store.values()) {
      for (const value of Object.values(object.metadata.labels ?? {})) expect(typeof value === "string" && value.length <= 63 && labelValuePattern.test(value), `label:${object.metadata.name}:${value}`);
      expect(object.metadata.annotations?.["sdlc.dev/configuration-digest"] === configurationDigest, `annotation:${object.metadata.name}`);
    }
  }));
  api.test("invalid object is named invalid", "admission", () => withFixture({}, async (fixture) => {
    const relationship = validKubernetesRelationship();
    const configuration = { ...relationship.configuration, podTemplate: { ...relationship.configuration.podTemplate, metadata: { labels: { authored: "a".repeat(64) }, annotations: {} } } };
    const account = await createLaunch(claimDependencies())(await launchContext(fixture, "run-invalid", { configuration }));
    expect(account.outcome.kind === "refusal" && account.outcome.name === "kubernetes-invalid-object" && (account.outcome.detail as any).statusCode === 422, `outcome:${JSON.stringify(account.outcome)}`);
  }));
  api.test("launch re-enactment converges", "admission", () => withFixture({}, async (fixture) => {
    const context = await launchContext(fixture, "run-twice");
    const first = await createLaunch(claimDependencies())(context); const second = await createLaunch(claimDependencies())(context);
    expect(first.outcome.kind === "witnessed" && second.outcome.kind === "witnessed", `outcomes:${JSON.stringify([first.outcome, second.outcome])}`);
    expect(first.runState!.pod.uid === second.runState!.pod.uid && first.runState!.serviceAccount.uid === second.runState!.serviceAccount.uid, "identities-differ");
    expect(first.runState!.service.uid === second.runState!.service.uid && first.runState!.ingressRoute.uid === second.runState!.ingressRoute.uid && fixture.store.get(`${ingressRoutePath("tasks")}/${first.runState!.ingressRoute.name}`).metadata.annotations["sdlc.dev/adopted-by"] === "run-twice-launch", "address-identities-differ");
  }));
  api.test("a second run gets disjoint objects", "admission", () => withFixture({}, async (fixture) => {
    const first = await createLaunch(claimDependencies())(await launchContext(fixture, "run-a")); const second = await createLaunch(claimDependencies())(await launchContext(fixture, "run-b"));
    expect(first.outcome.kind === "witnessed" && second.outcome.kind === "witnessed", `outcomes:${JSON.stringify([first.outcome, second.outcome])}`);
    expect(first.runState!.pod.name !== second.runState!.pod.name, "pod-names-equal");
  }));
  api.test("refused launch rolls back dependents", "admission", () => withFixture({ mutatePod: (pod) => ({ ...pod, spec: { ...pod.spec, dnsPolicy: "ClusterFirst" } }) }, async (fixture) => {
    const account = await createLaunch(claimDependencies())(await launchContext(fixture, "run-mutated"));
    expect(account.outcome.kind === "refusal" && account.outcome.name === "kubernetes-admission-mutated-pod" && (account.outcome.detail as any).changedPointers.includes("/spec/dnsPolicy"), `outcome:${JSON.stringify(account.outcome)}`);
    const residue = Array.from(fixture.store.values()).filter((object) => ["Secret", "ServiceAccount", "Role", "RoleBinding", "Service", "IngressRoute"].includes(object.kind));
    expect(residue.length === 0, `residue:${residue.map((object) => object.metadata.name).join(",")}`);
  }));

  api.test("transient refusal of a twin launch keeps what the converging twin adopted", "admission", async () => {
    const transient = { code: 500, body: { apiVersion: "v1", kind: "Status", reason: "InternalError", message: "etcdserver: request timed out" } };
    let phase: "twin" | "converging" | "solo" | "done" = "twin"; let twinContext: KubernetesContext | null = null; let survivor: Promise<any> | null = null;
    await withFixture({ intercept: async (method, path) => {
      if (method !== "POST" || !path.endsWith("/roles") || phase === "done" || phase === "converging") return null;
      if (phase === "twin") { phase = "converging"; survivor = createLaunch(claimDependencies())({ ...twinContext!, actIdentity: "run-twin-launch-a" }); await survivor; phase = "solo"; return transient; }
      phase = "done"; return transient;
    } }, async (fixture) => {
      twinContext = await launchContext(fixture, "run-twin");
      const refused = await createLaunch(claimDependencies())({ ...twinContext, actIdentity: "run-twin-launch-b" });
      const converged = await survivor!;
      expect(refused.outcome.kind === "refusal" && refused.outcome.name === "kubernetes-server-error", `refused:${JSON.stringify(refused.outcome)}`);
      expect(converged.outcome.kind === "witnessed", `converged:${JSON.stringify(converged.outcome)}`);
      const state = converged.runState!;
      const kept = [state.pod, ...state.deliverySecrets, state.carriageSecret, ...state.statusSecrets, state.commandSecret, state.serviceAccount, state.role, state.roleBinding, state.service, state.ingressRoute];
      const uids = new Set(Array.from(fixture.store.values()).map((object) => object.metadata.uid));
      const missing = kept.filter((item) => !uids.has(item.uid)).map((item) => item.name);
      expect(missing.length === 0, `survivor-objects-removed:${missing.join(",")}`);
      const solo = await createLaunch(claimDependencies())(await launchContext(fixture, "run-solo"));
      expect(solo.outcome.kind === "refusal" && solo.outcome.name === "kubernetes-server-error" && ((solo.outcome.detail as any).rolledBack ?? []).length > 0, `solo:${JSON.stringify(solo.outcome)}`);
      const soloDigest = labelDigest(kubernetesRunIdDigest("run-solo"));
      const residue = Array.from(fixture.store.values()).filter((object) => object.metadata.labels?.["sdlc.dev/task-run-id-digest"] === soloDigest);
      expect(residue.length === 0, `solo-residue:${residue.map((object) => object.metadata.name).join(",")}`);
    });
  });

  api.test("label digest is a deterministic 63-char prefix", "labels", () => {
    expect(labelDigest("a".repeat(64)) === "a".repeat(63) && labelDigest("ab".repeat(32)) === labelDigest("ab".repeat(32)), "prefix");
    try { labelDigest("A".repeat(64)); throw new Error("expected-refusal"); } catch (error) { expect(error instanceof Error && error.message === "kubernetes-label-digest-input-invalid", `refusal:${error}`); }
  });
  api.test("protected metadata keeps full digests in annotations", "labels", () => {
    const configurationDigest = "c".repeat(32) + "d".repeat(32);
    const value = protectedMetadata({ runId: "run-1", configurationDigest, archiveSha256: "a".repeat(64), treeSha256: "b".repeat(64), role: "pod" });
    expect(value.labels["sdlc.dev/configuration-digest"] === configurationDigest.slice(0, 63) && value.annotations["sdlc.dev/configuration-digest"] === configurationDigest, "metadata");
  });
  api.test("ownership requires labels and annotations", "labels", () => {
    const expected = protectedMetadata({ runId: "run-1", configurationDigest: "c".repeat(64), archiveSha256: "a".repeat(64), treeSha256: "b".repeat(64), role: "pod" });
    expect(ownedBy({ metadata: expected }, expected), "owned");
    for (const key of Object.keys(expected.annotations)) expect(!ownedBy({ metadata: { labels: expected.labels, annotations: { ...expected.annotations, [key]: "f".repeat(64) } } }, expected), `annotation:${key}`);
  });

  api.test("manifest bytes follow runner order", "content", () => {
    expect(runnerManifestJson([{ path: ".sdlc", type: "directory", mode: 493, content_sha256: null, link_target: null }]) === '{"version":1,"entries":[{"path":".sdlc","type":"directory","mode":493,"content_sha256":null,"link_target":null}]}', "order");
  });
  api.test("manifest escapes like go", "content", () => {
    expect(runnerManifestJson([{ path: "a<b&c> ", type: "file", mode: 420, content_sha256: null, link_target: null }]).includes('"a\\u003cb\\u0026c\\u003e\\u2028"'), "escape");
  });
  api.test("shebang entries are executable", "content", () => {
    const definition = scenarioDefinition(); definition.program.entryFiles = [{ path: "boot.sh", content: "#!/bin/sh\n" }, { path: "m.mjs", content: "x" }];
    const delivery = taskProgramDelivery(definition); const modes = tarModes(delivery.archive);
    expect(modes["boot.sh"] === 0o755 && modes["m.mjs"] === 0o644, `modes:${JSON.stringify(modes)}`);
    const manifest = JSON.parse(Buffer.from(gunzipSync(delivery.archive)).toString("latin1").match(/\{"version":1,"entries":.*?\]\}/)![0]);
    const mode = (path: string) => manifest.entries.find((entry: any) => entry.path === path)?.mode;
    expect(mode("boot.sh") === 493 && mode("m.mjs") === 420, `manifest:${JSON.stringify(manifest.entries)}`);
  });

  api.test("pod overlay keeps reserved material outside the workspace", "launch-resources", () => {
    const relationship = validKubernetesRelationship(); const pod = renderPod({ configuration: relationship.configuration, demand: validKubernetesDemand() as any, runId: "run-1", configurationDigest: "a".repeat(64), archiveSha256: "b".repeat(64), treeSha256: "c".repeat(64), deliveryNames: ["delivery-0", "delivery-1"], carriageSecretName: "carriage" });
    const runner = pod.spec.containers[0];
    for (const mount of runner.volumeMounts) expect(mount.mountPath === relationship.configuration.carriage.workspaceRoot || mount.mountPath.startsWith("/sdlc/"), `mount:${mount.mountPath}`);
    expect(JSON.stringify(runner.args) === '["/sdlc/carriage/kubernetes-carriage.mjs","/sdlc"]', `args:${JSON.stringify(runner.args)}`);
    expect(pod.spec.serviceAccount === pod.spec.serviceAccountName, "service-account");
    for (const volume of pod.spec.volumes) for (const source of ["secret", "projected"]) if (volume[source]) expect(volume[source].defaultMode === 420, `defaultMode:${volume.name}`);
  });
  api.test("authored mount under workspace is refused", "launch-resources", () => {
    const relationship = validKubernetesRelationship(); const configuration = structuredClone(relationship.configuration) as any; configuration.podTemplate.spec.containers[0].volumeMounts = [{ name: "x", mountPath: "/workspace/x" }];
    try { renderPod({ configuration, demand: validKubernetesDemand() as any, runId: "run-1", configurationDigest: "a".repeat(64), archiveSha256: "b".repeat(64), treeSha256: "c".repeat(64), deliveryNames: [], carriageSecretName: "carriage" }); throw new Error("expected-refusal"); }
    catch (error) { expect(error instanceof Error && error.message === "kubernetes-runner-reserved-collision", `refusal:${error}`); }
  });
  api.test("carriage manifest carries the runner delivery frame", "launch-resources", async () => {
    const relationship = validKubernetesRelationship(); const demand = validKubernetesDemand({ architecture: "arm64" }); const runner = runnerArtifact();
    const context = { actIdentity: "arm", runId: "run-arm", definition: scenarioDefinition(demand), inputDocument: {}, configuration: relationship.configuration, credentials: relationship.credentials, allocationState: { version: 1, configurationDigest: digest(relationship.configuration), serverVersion: "v1.34.0", namespace: { name: "tasks", uid: "namespace-uid", resourceVersion: "1" }, podTemplateDigest: digest(relationship.configuration.podTemplate) }, runState: null, environmentStatus: emptyEnvironmentStatus(), runners: { linuxAmd64: runner, linuxArm64: runner, maximumOutputBytes: 1048576 } } as KubernetesContext;
    const { manifest } = await buildDelivery(context, claimDependencies());
    expect(manifest.delivery.system === "aarch64-linux" && manifest.delivery.content_root === "/workspace" && manifest.delivery.flake_selector === "scenario", `frame:${JSON.stringify(manifest.delivery)}`);
    expect(JSON.stringify(manifest.blobs.map((blob) => blob.name)) === '["task-archive","runner"]', "blobs");
    const mounts = manifest.blobs.flatMap((blob) => blob.mounts);
    expect(mounts.every((mount, index) => mount === index) && manifest.blobs.every((blob) => blob.mounts.length > 0), `mounts:${JSON.stringify(mounts)}`);
  });
  api.test("launch with server defaults admits without mutation", "launch-resources", () => withFixture({ serverDefaults: true }, async (fixture) => {
    const account = await createLaunch(claimDependencies())(await launchContext(fixture, "run-defaults"));
    expect(account.outcome.kind === "witnessed", `outcome:${JSON.stringify(account.outcome)}`);
  }));

  const dialect = (runId: string) => frame(runId, 1, "delivery-claimed") + frame(runId, 2, "entry-started") + frame(runId, 3, "output-emitted", { output_kind: "document", output_document: { attach: "http://10.0.0.5:7777/" } }) + frame(runId, 4, "entry-exited", { exit_code: 0, output_kind: "document", output_document: { attach: "http://10.0.0.5:7777/" } });
  api.test("fold translates runner dialect", "status", () => {
    const folded = foldStatus([Buffer.from(dialect("run-1"))], foldState("run-1", 0), emptyEnvironmentStatus());
    const status = folded.environmentStatus as any;
    expect(status.deliveryClaimed?.at && status.entryStarted?.at && status.emittedOutput?.document?.attach === "http://10.0.0.5:7777/" && status.entryExited?.exitEvidence?.kind === "code" && status.entryExited.exitEvidence.code === 0 && folded.lastSequence === 4, `fold:${JSON.stringify(folded)}`);
  });
  api.test("fold is incremental over a re-read log", "status", () => {
    const log = dialect("run-1"); const head = log.split("\n").slice(0, 2).join("\n") + "\n";
    const partial = foldStatus([Buffer.from(head)], foldState("run-1", 0), emptyEnvironmentStatus());
    const resumed = foldStatus([Buffer.from(log)], foldState("run-1", partial.lastSequence), partial.environmentStatus);
    const single = foldStatus([Buffer.from(log)], foldState("run-1", 0), emptyEnvironmentStatus());
    expect(partial.lastSequence === 2 && canonicalize(resumed) === canonicalize(single), `resumed:${JSON.stringify(resumed)}`);
  });
  api.test("partial trailing line is not folded", "status", () => {
    const log = dialect("run-1"); const cut = log.slice(0, log.length - 20);
    const folded = foldStatus([Buffer.from(cut.slice(0, 50)), Buffer.from(cut.slice(50))], foldState("run-1", 0), emptyEnvironmentStatus());
    expect(folded.lastSequence === 3 && folded.environmentStatus.entryExited === null, `fold:${JSON.stringify(folded)}`);
  });
  api.test("signal exit and malformed output translate", "status", () => {
    const folded = foldStatus([Buffer.from(frame("run-1", 1, "entry-exited", { exit_signal: "terminated", output_kind: "malformed", detail: "x" }))], foldState("run-1", 0), emptyEnvironmentStatus());
    expect(canonicalize(folded.environmentStatus.entryExited?.exitEvidence) === canonicalize({ kind: "signal", signal: "terminated" }) && canonicalize(folded.environmentStatus.entryExited?.output) === canonicalize({ kind: "malformed", detail: "x" }), `fold:${JSON.stringify(folded)}`);
  });

  api.test("cancel appends at most one cancel command", "lifecycle", () => withFixture({ serverDefaults: true }, async (fixture) => {
    const { context } = await launched(fixture, "run-cancel-twice");
    const first = await createCancel(claimDependencies())(context); const second = await createCancel(claimDependencies())({ ...context, runState: first.runState, environmentStatus: first.environmentStatus });
    expect(first.outcome.kind === "witnessed" && second.outcome.kind === "witnessed", `outcomes:${JSON.stringify([first.outcome, second.outcome])}`);
    const payload = Buffer.from(fixture.store.get(fixtureSecretKey(context.runState!.commandSecret.name)).data.payload, "base64").toString("utf8");
    expect(payload === runnerCancelLine("run-cancel-twice", 1, 1000) && canonicalize(JSON.parse(payload)) === canonicalize({ version: 1, run_id: "run-cancel-twice", sequence: 1, kind: "cancel", grace_milliseconds: 1000 }), `payload:${payload}`);
  }));
  api.test("cancel deletes the pod after settlement", "lifecycle", () => withFixture({ serverDefaults: true }, async (fixture) => {
    const { context } = await launched(fixture, "run-cancel");
    const started = Date.now(); const account = await createCancel(claimDependencies())(context);
    expect(account.outcome.kind === "witnessed" && !fixture.store.has(fixturePodKey(context.runState!.pod.name)) && account.providerTestimony.kind === "witnessed" && account.providerTestimony.standing === "gone", `cancel:${JSON.stringify(account.outcome)}`);
    expect(Date.now() - started >= cancelSettleMilliseconds(context.configuration), "settlement-skipped");
  }));
  api.test("launch creates the address before pod admission", "address", () => withFixture({ serverDefaults: true }, async (fixture) => {
    const { context, account } = await launched(fixture, "run-address");
    const index = (predicate: (r: any) => boolean) => fixture.requests.findIndex(predicate);
    const service = index((r) => r.method === "POST" && r.path.endsWith("/services")); const route = index((r) => r.method === "POST" && r.path.endsWith("/ingressroutes")); const dryRun = index((r) => r.method === "POST" && r.path.includes("/pods?") && r.path.includes("dryRun=All"));
    expect(service >= 0 && route > service && dryRun > route, `order:${service},${route},${dryRun}`);
    const state = account.runState!; const names = objectNames("run-address", state.configurationDigest);
    const storedService = fixture.store.get(`/api/v1/namespaces/tasks/services/${names.service}`); const storedRoute = fixture.store.get(`${ingressRoutePath("tasks")}/${names.ingressRoute}`);
    expect(storedService?.metadata.uid === state.service.uid && storedRoute?.metadata.uid === state.ingressRoute.uid, "identities");
    expect(ownedBy(storedService, protectedMetadata({ runId: "run-address", configurationDigest: state.configurationDigest, archiveSha256: taskProgramDelivery(context.definition).archiveSha256, treeSha256: taskProgramDelivery(context.definition).treeSha256, role: "service" })), "service-owned");
    expect(storedRoute.spec.routes[0].match === `Host(\`${machineHost("run-address", "machines.example.test")}\`)` && storedRoute.spec.routes[0].services[0].name === names.service, "route-targets-run");
    const pod = fixture.store.get(fixturePodKey(state.pod.name));
    expect(Object.entries(storedService.spec.selector).every(([key, value]) => pod.metadata.labels[key] === value), "selector-matches-pod");
  }));
  api.test("a second run gets a distinct machine host", "address", () => withFixture({}, async (fixture) => {
    const first = await createLaunch(claimDependencies())(await launchContext(fixture, "run-host-a")); const second = await createLaunch(claimDependencies())(await launchContext(fixture, "run-host-b"));
    const match = (state: any) => fixture.store.get(`${ingressRoutePath("tasks")}/${state.ingressRoute.name}`).spec.routes[0].match;
    expect(match(first.runState) !== match(second.runState) && first.runState!.service.name !== second.runState!.service.name, "hosts-equal");
  }));
  api.test("route access denial rolls back the address", "address", () => withFixture({ forbid: (method, path) => method === "POST" && path.endsWith("/ingressroutes") }, async (fixture) => {
    const account = await createLaunch(claimDependencies())(await launchContext(fixture, "run-route-denied"));
    expect(account.outcome.kind === "refusal" && account.outcome.name === "kubernetes-access-denied", `outcome:${JSON.stringify(account.outcome)}`);
    const names = objectNames("run-route-denied", digest(validKubernetesRelationship().configuration));
    expect(((account.outcome as any).detail.rolledBack as string[]).includes(names.service), "service-not-rolled-back");
    const residue = Array.from(fixture.store.values()).filter((object) => object.metadata.labels?.["sdlc.dev/task-run-id-digest"] === labelDigest(kubernetesRunIdDigest("run-route-denied")));
    expect(residue.length === 0, `residue:${residue.map((object) => object.metadata.name).join(",")}`);
  }));
  api.test("foreign route under the run's name is refused, not adopted", "address", () => withFixture({}, async (fixture) => {
    const context = await launchContext(fixture, "run-foreign");
    const names = objectNames("run-foreign", context.allocationState!.configurationDigest); const key = `${ingressRoutePath("tasks")}/${names.ingressRoute}`;
    fixture.store.set(key, { apiVersion: "traefik.io/v1alpha1", kind: "IngressRoute", metadata: { name: names.ingressRoute, namespace: "tasks", uid: "foreign-uid", resourceVersion: "1", labels: {}, annotations: {} }, spec: {} });
    const account = await createLaunch(claimDependencies())(context);
    expect(account.outcome.kind === "refusal" && account.outcome.name === "kubernetes-existing-object-conflict", `outcome:${JSON.stringify(account.outcome)}`);
    expect(fixture.store.get(key)?.metadata.uid === "foreign-uid" && fixture.store.get(key).metadata.annotations["sdlc.dev/adopted-by"] === undefined, "foreign-touched");
    expect(!fixture.store.has(`/api/v1/namespaces/tasks/services/${names.service}`), "service-residue");
  }));
  api.test("a twin refused at the route keeps the address the converging twin adopted", "address", async () => {
    const transient = { code: 500, body: { apiVersion: "v1", kind: "Status", reason: "InternalError", message: "etcdserver: request timed out" } };
    let phase: "twin" | "converging" | "done" = "twin"; let twinContext: KubernetesContext | null = null; let survivor: Promise<any> | null = null;
    await withFixture({ intercept: async (method, path) => {
      if (method !== "POST" || !path.endsWith("/ingressroutes") || phase !== "twin") return null;
      phase = "converging"; survivor = createLaunch(claimDependencies())({ ...twinContext!, actIdentity: "run-route-twin-launch-a" }); await survivor; phase = "done"; return transient;
    } }, async (fixture) => {
      twinContext = await launchContext(fixture, "run-route-twin");
      const refused = await createLaunch(claimDependencies())({ ...twinContext, actIdentity: "run-route-twin-launch-b" });
      const converged = await survivor!;
      expect(refused.outcome.kind === "refusal" && refused.outcome.name === "kubernetes-server-error", `refused:${JSON.stringify(refused.outcome)}`);
      expect(converged.outcome.kind === "witnessed", `converged:${JSON.stringify(converged.outcome)}`);
      const state = converged.runState!;
      const storedService = fixture.store.get(`/api/v1/namespaces/tasks/services/${state.service.name}`); const storedRoute = fixture.store.get(`${ingressRoutePath("tasks")}/${state.ingressRoute.name}`);
      expect(storedService?.metadata.uid === state.service.uid && storedService.metadata.annotations["sdlc.dev/adopted-by"] === "run-route-twin-launch-a" && storedRoute?.metadata.uid === state.ingressRoute.uid, "survivor-address-removed");
      expect(!(((refused.outcome as any).detail.rolledBack ?? []) as string[]).includes(state.service.name), "adopted-service-rolled-back");
      const kept = [state.pod, ...state.deliverySecrets, state.carriageSecret, ...state.statusSecrets, state.commandSecret, state.serviceAccount, state.role, state.roleBinding, state.service, state.ingressRoute];
      const uids = new Set(Array.from(fixture.store.values()).map((object) => object.metadata.uid));
      const missing = kept.filter((item) => !uids.has(item.uid)).map((item) => item.name);
      expect(missing.length === 0, `survivor-objects-removed:${missing.join(",")}`);
    });
  });
  api.test("observe folds status after pod is gone", "lifecycle", () => withFixture({ serverDefaults: true }, async (fixture) => {
    const { context } = await launched(fixture, "run-gone");
    const state = context.runState!;
    fixture.store.get(fixtureSecretKey(state.statusSecrets[0]!.name)).data.payload = Buffer.from(frame("run-gone", 1, "entry-exited", { exit_code: 0, output_kind: "absent" })).toString("base64");
    fixture.store.delete(fixturePodKey(state.pod.name));
    const account = await createObserve(claimDependencies())(context);
    expect(account.outcome.kind === "witnessed" && account.providerTestimony.kind === "witnessed" && account.providerTestimony.standing === "gone" && account.environmentStatus.entryExited !== null, `observe:${JSON.stringify(account)}`);
  }));
  api.test("retire removes pod and every owned object", "lifecycle", () => withFixture({ serverDefaults: true }, async (fixture) => {
    const { context } = await launched(fixture, "run-retire");
    const account = await createRetire(claimDependencies())(context);
    expect(account.outcome.kind === "witnessed" && account.runState === null && fixture.store.size === 0, `retire:${JSON.stringify((account.providerTestimony as any).native)}:${Array.from(fixture.store.keys()).join(",")}`);
  }));
  api.test("cancel removes the machine address with the pod", "lifecycle", () => withFixture({ serverDefaults: true }, async (fixture) => {
    const { context } = await launched(fixture, "run-cancel-address"); const state = context.runState!;
    const first = await createCancel(claimDependencies())(context);
    expect(first.outcome.kind === "witnessed" && !fixture.store.has(`/api/v1/namespaces/tasks/services/${state.service.name}`) && !fixture.store.has(`${ingressRoutePath("tasks")}/${state.ingressRoute.name}`), `cancel:${JSON.stringify(first.outcome)}`);
    expect(fixture.store.has(fixtureSecretKey(state.statusSecrets[0]!.name)), "status-removed-at-cancel");
    const second = await createCancel(claimDependencies())({ ...context, runState: first.runState, environmentStatus: first.environmentStatus });
    expect(second.outcome.kind === "witnessed", `re-enacted:${JSON.stringify(second.outcome)}`);
  }));
  api.test("retire deletes the pod before the address objects", "lifecycle", () => withFixture({ serverDefaults: true }, async (fixture) => {
    const { context } = await launched(fixture, "run-retire-order"); const start = fixture.requests.length;
    const account = await createRetire(claimDependencies())(context);
    const deletes = fixture.requests.slice(start).filter((r) => r.method === "DELETE").map((r) => r.path.split("/").slice(-2)[0]);
    expect(account.runState === null && deletes[0] === "pods" && deletes[1] === "ingressroutes" && deletes[2] === "services" && fixture.store.size === 0, `deletes:${deletes.join(",")}`);
  }));
  api.test("a failed pod delete is a lost answer", "lifecycle", () => withFixture({ serverDefaults: true, intercept: async (method, path) => method === "DELETE" && path.includes("/pods/") ? { code: 500, body: { apiVersion: "v1", kind: "Status", reason: "InternalError" } } : null }, async (fixture) => {
    const { context } = await launched(fixture, "run-retire-pod-failed"); const state = context.runState!;
    const account = await createRetire(claimDependencies())(context);
    expect(canonicalize(account.outcome) === canonicalize({ kind: "lost-answer", operation: "RetireObjects", detail: { remaining: [state.pod.name] } }), `outcome:${JSON.stringify(account.outcome)}`);
    expect(account.providerTestimony.kind === "silent" && canonicalize(account.runState) === canonicalize(state), `account:${JSON.stringify(account)}`);
  }));
  api.test("retire names what it may not remove", "lifecycle", () => withFixture({ serverDefaults: true, forbid: (method, path) => method === "DELETE" && path.includes("/secrets/") }, async (fixture) => {
    const { context } = await launched(fixture, "run-retire-denied"); const state = context.runState!;
    const account = await createRetire(claimDependencies())(context);
    const remaining = [...state.deliverySecrets, state.carriageSecret, ...state.statusSecrets, state.commandSecret].map((item) => item.name);
    expect(canonicalize(account.outcome) === canonicalize({ kind: "refusal", name: "kubernetes-retire-refused", detail: { remaining } }), `outcome:${JSON.stringify(account.outcome)}`);
    expect(account.providerTestimony.kind === "witnessed" && account.providerTestimony.standing === "gone" && canonicalize(account.runState) === canonicalize(state), `account:${JSON.stringify(account)}`);
  }));
  api.test("a repeated retire finishes a partial one", "lifecycle", async () => {
    let failed = false;
    await withFixture({ serverDefaults: true, intercept: async (method, path) => {
      if (failed || method !== "DELETE" || !path.includes("/secrets/")) return null;
      failed = true; return { code: 503, body: { apiVersion: "v1", kind: "Status", reason: "ServiceUnavailable" } };
    } }, async (fixture) => {
      const { context } = await launched(fixture, "run-retire-repeated");
      const first = await createRetire(claimDependencies())(context);
      expect(first.outcome.kind === "lost-answer" && first.runState !== null && fixture.store.size === 1, `first:${JSON.stringify(first.outcome)}`);
      const second = await createRetire(claimDependencies())({ ...context, runState: first.runState });
      expect(second.outcome.kind === "witnessed" && second.runState === null && fixture.store.size === 0, `second:${JSON.stringify(second.outcome)}:${Array.from(fixture.store.keys()).join(",")}`);
    });
  });
  api.test("retire leaves an object that took over the run's name", "lifecycle", () => withFixture({ serverDefaults: true, intercept: async (method, path) => method === "DELETE" && path.includes("/services/") ? { code: 409, body: { apiVersion: "v1", kind: "Status", reason: "Conflict" } } : null }, async (fixture) => {
    const { context } = await launched(fixture, "run-retire-taken");
    const account = await createRetire(claimDependencies())(context);
    expect(account.outcome.kind === "witnessed" && account.runState === null, `retire:${JSON.stringify(account)}`);
  }));
  api.test("attach announced by a conforming program is the route's address end to end", "lifecycle", () => withFixture({ serverDefaults: true }, async (fixture) => {
    const runId = "e0fe281c-07a0-4592-8d2e-d3e350456285";
    const { context } = await launched(fixture, runId); const state = context.runState!;
    const host = fixture.store.get(`${ingressRoutePath("tasks")}/${state.ingressRoute.name}`).spec.routes[0].match.slice("Host(`".length, -"`)".length);
    expect(host === "77c5300b60884165e81da21cdb7ccc35.machines.example.test", `host:${host}`);
    fixture.store.get(fixtureSecretKey(state.statusSecrets[0]!.name)).data.payload = Buffer.from(frame(runId, 1, "entry-started") + frame(runId, 2, "output-emitted", { output_document: { attach: machineAddress(runId, "machines.example.test") } })).toString("base64");
    const observed = await createObserve(claimDependencies())(context);
    expect((observed.environmentStatus.emittedOutput?.document as any)?.attach === `https://${host}/`, `attach:${JSON.stringify(observed.environmentStatus.emittedOutput)}`);
    const cancelled = await createCancel(claimDependencies())({ ...context, runState: observed.runState, environmentStatus: observed.environmentStatus });
    const retired = await createRetire(claimDependencies())({ ...context, runState: cancelled.runState, environmentStatus: cancelled.environmentStatus });
    expect(retired.runState === null && fixture.store.size === 0, `residue:${Array.from(fixture.store.keys()).join(",")}`);
  }));
  api.test("allocation retirement has nothing to retire", "allocation-retirement", async () => {
    const { configuration } = validKubernetesRelationship();
    const provider = createKubernetesProvider({ ...claimDependencies(), createClient: () => { throw new Error("connected"); } });
    const recorded = { version: 1 as const, configurationDigest: digest(configuration), serverVersion: "v1.0.0", namespace: { name: "tasks", uid: "uid", resourceVersion: "1" }, podTemplateDigest: digest(configuration.podTemplate) };
    for (const allocationState of [recorded, null]) {
      const account = await provider.retireAllocations({ actIdentity: "act-retire", configuration, credentials: null, allocationState });
      expect(canonicalize(account) === canonicalize({ version: 1, actIdentity: "act-retire", allocationState, retired: [], remaining: [], outcome: { kind: "witnessed" } }), `account:${JSON.stringify(account)}`);
    }
  });
  registerCarriageClaims(api);
}
