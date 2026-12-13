import { createHash } from "node:crypto";
import { kubernetesRunIdDigest, labelDigest, roleKey } from "./labels";
import type { KubernetesConfiguration } from "./schemas";

type AddressMetadata = { name: string; namespace: string; labels: Record<string, string>; annotations: Record<string, string> };
type AddressInput = { configuration: KubernetesConfiguration; runId: string; serviceName: string; metadata: AddressMetadata };

const hostDomain = "sdlc-machine-host-v1";
const hostLabelLength = 32;
export function machineHostLabel(runId: string): string { return createHash("sha256").update(`${hostDomain}\0${runId}`).digest("hex").slice(0, hostLabelLength); }
export function machineHost(runId: string, hostSuffix: string): string { return `${machineHostLabel(runId)}.${hostSuffix}`; }
export function machineAddress(runId: string, hostSuffix: string): string { return `https://${machineHost(runId, hostSuffix)}/`; }
export function ingressRoutePath(namespace: string, name?: string): string { return `/apis/traefik.io/v1alpha1/namespaces/${encodeURIComponent(namespace)}/ingressroutes${name ? `/${encodeURIComponent(name)}` : ""}`; }

export function renderService(input: AddressInput & { configurationDigest: string }): any {
  const { port } = input.configuration.exposure;
  return { apiVersion: "v1", kind: "Service", metadata: input.metadata, spec: { type: "ClusterIP", selector: { "sdlc.dev/task-run-id-digest": labelDigest(kubernetesRunIdDigest(input.runId)), "sdlc.dev/configuration-digest": labelDigest(input.configurationDigest), [roleKey]: "pod" }, ports: [{ name: "machine", protocol: "TCP", port, targetPort: port }] } };
}

export function renderIngressRoute(input: AddressInput): any {
  const { hostSuffix, port, entryPoint, tls } = input.configuration.exposure;
  return { apiVersion: "traefik.io/v1alpha1", kind: "IngressRoute", metadata: input.metadata, spec: { entryPoints: [entryPoint], routes: [{ kind: "Rule", match: `Host(\`${machineHost(input.runId, hostSuffix)}\`)`, services: [{ name: input.serviceName, port }] }], tls: tls.mode === "secret" ? { secretName: tls.secretName } : { certResolver: tls.certResolver } } };
}
