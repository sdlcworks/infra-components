import { clone } from "./canonical";
import { protectedMetadata } from "./labels";
import { carriageDirectory, carriageModule, carriageVolume, deliveryDirectory, deliveryVolume, identityDirectory, identityVolume, reservedRoot, scratchDirectory, scratchVolume, withoutTrailingSlash } from "./layout";
import { objectNames } from "./names";
import { requireKubernetesPodSpecObject, type KubernetesComputeConstraints, type KubernetesConfiguration } from "./schemas";

const secretDefaultMode = 420;
const atOrUnder = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

export function renderPod(input: { configuration: KubernetesConfiguration; demand: KubernetesComputeConstraints; runId: string; configurationDigest: string; archiveSha256: string; treeSha256: string; deliveryNames: string[]; carriageSecretName: string }): any {
  requireKubernetesPodSpecObject(input.configuration.podTemplate.spec);
  const { configuration, demand } = input; const pod = clone(configuration.podTemplate) as any; const names = objectNames(input.runId, input.configurationDigest);
  for (const key of [...Object.keys(pod.metadata.labels), ...Object.keys(pod.metadata.annotations)]) if (key.startsWith("sdlc.dev/")) throw new Error("kubernetes-reserved-metadata-collision");
  if (pod.spec.restartPolicy !== "Never" || pod.spec.automountServiceAccountToken !== false || pod.spec.serviceAccountName !== undefined) throw new Error("kubernetes-pod-policy-invalid");
  const containers = Array.isArray(pod.spec.containers) ? pod.spec.containers.filter((item: any) => item?.name === configuration.runnerContainerName) : [];
  if (containers.length !== 1) throw new Error("kubernetes-runner-container-not-unique");
  const runner = containers[0]; if (runner.command !== undefined || runner.args !== undefined) throw new Error("kubernetes-runner-command-authored");
  const requests = runner.resources?.requests; const limits = runner.resources?.limits; const gpu = demand.resources.gpu;
  if (pod.spec.nodeSelector?.["kubernetes.io/os"] !== demand.os || pod.spec.nodeSelector?.["kubernetes.io/arch"] !== demand.architecture || requests?.cpu !== demand.resources.requests.cpu || requests?.memory !== demand.resources.requests.memory || requests?.["ephemeral-storage"] !== demand.resources.requests.ephemeralStorage || limits?.cpu !== demand.resources.limits.cpu || limits?.memory !== demand.resources.limits.memory || limits?.["ephemeral-storage"] !== demand.resources.limits.ephemeralStorage || (gpu.mode === "extended-resource" && (requests?.[gpu.resourceName] !== gpu.quantity || limits?.[gpu.resourceName] !== gpu.quantity))) throw new Error("kubernetes-compute-resource-mismatch");
  const workspaceRoot = withoutTrailingSlash(configuration.carriage.workspaceRoot);
  if ((runner.env ?? []).some((item: any) => String(item?.name).startsWith("SDLC_TASK_")) || (runner.volumeMounts ?? []).some((item: any) => { const path = withoutTrailingSlash(String(item?.mountPath)); return atOrUnder(path, reservedRoot) || atOrUnder(path, workspaceRoot); })) throw new Error("kubernetes-runner-reserved-collision");
  const existingVolumes = new Set((pod.spec.volumes ?? []).map((item: any) => item?.name)); if (existingVolumes.has(configuration.workspaceVolumeName) || Array.from(existingVolumes).some((value) => String(value).startsWith("sdlc-"))) throw new Error("kubernetes-volume-collision");
  const owned = protectedMetadata({ runId: input.runId, configurationDigest: input.configurationDigest, archiveSha256: input.archiveSha256, treeSha256: input.treeSha256, role: "pod" });
  pod.metadata = { ...pod.metadata, name: names.pod, namespace: configuration.namespace.name, labels: { ...pod.metadata.labels, ...owned.labels }, annotations: { ...pod.metadata.annotations, ...owned.annotations } };
  pod.spec.serviceAccountName = names.serviceAccount; pod.spec.serviceAccount = names.serviceAccount; pod.spec.automountServiceAccountToken = false;
  pod.spec.volumes = [...(pod.spec.volumes ?? []),
    { name: configuration.workspaceVolumeName, emptyDir: { sizeLimit: configuration.workspace.sizeLimit } },
    { name: carriageVolume, secret: { secretName: input.carriageSecretName, defaultMode: secretDefaultMode } },
    ...input.deliveryNames.map((secretName, index) => ({ name: deliveryVolume(index), secret: { secretName, defaultMode: secretDefaultMode } })),
    { name: identityVolume, projected: { sources: [{ serviceAccountToken: { audience: configuration.carriage.serviceAccountAudience, expirationSeconds: configuration.carriage.serviceAccountTokenExpirationSeconds, path: "token" } }, { configMap: { name: configuration.carriage.clusterCaConfigMapName, items: [{ key: "ca.crt", path: "ca.crt" }] } }], defaultMode: secretDefaultMode } },
    { name: scratchVolume, emptyDir: {} }];
  runner.volumeMounts = [...(runner.volumeMounts ?? []),
    { name: configuration.workspaceVolumeName, mountPath: configuration.carriage.workspaceRoot },
    { name: carriageVolume, mountPath: carriageDirectory, readOnly: true },
    ...input.deliveryNames.map((_, index) => ({ name: deliveryVolume(index), mountPath: deliveryDirectory(index), readOnly: true })),
    { name: identityVolume, mountPath: identityDirectory, readOnly: true },
    { name: scratchVolume, mountPath: scratchDirectory }];
  runner.command = [configuration.carriage.nodePath]; runner.args = [carriageModule, reservedRoot];
  return pod;
}

const stripped = (value: any) => { const result = clone(value); if (result.metadata) for (const key of ["uid", "resourceVersion", "generation", "creationTimestamp", "managedFields"]) delete result.metadata[key]; delete result.status; return result; };
export function changedPointers(expected: unknown, actual: unknown): string[] {
  const changes: string[] = []; const walk = (left: any, right: any, path: string) => { if (Object.is(left, right)) return; if (Array.isArray(left) && Array.isArray(right)) { const length = Math.max(left.length, right.length); for (let i = 0; i < length; i++) walk(left[i], right[i], `${path}/${i}`); return; } if (left && right && typeof left === "object" && typeof right === "object") { for (const key of Array.from(new Set([...Object.keys(left), ...Object.keys(right)])).sort()) walk(left[key], right[key], `${path}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`); return; } changes.push(path || "/"); }; walk(stripped(expected), stripped(actual), ""); return changes.sort();
}
