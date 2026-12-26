import { digest } from "./canonical";

export const labelDigestLength = 63;
export type LabelDigest = string & { readonly __labelDigest: true };
export function labelDigest(sha256Hex: string): LabelDigest {
  if (!/^[0-9a-f]{64}$/.test(sha256Hex)) throw new Error("kubernetes-label-digest-input-invalid");
  return sha256Hex.slice(0, labelDigestLength) as LabelDigest;
}

export const protectedKeys = ["sdlc.dev/task-run-id-digest", "sdlc.dev/configuration-digest", "sdlc.dev/content-archive-sha256", "sdlc.dev/content-tree-sha256"] as const;
export const roleKey = "sdlc.dev/object-role";
export type ProtectedMetadata = { labels: Record<string, string>; annotations: Record<string, string> };

export function kubernetesRunIdDigest(runId: string): string { return digest(runId); }

export function protectedMetadata(input: { runId: string; configurationDigest: string; archiveSha256: string; treeSha256: string; role: string }): ProtectedMetadata {
  const values = [kubernetesRunIdDigest(input.runId), input.configurationDigest, input.archiveSha256, input.treeSha256];
  const labels: Record<string, string> = {}; const annotations: Record<string, string> = {};
  protectedKeys.forEach((key, index) => { labels[key] = labelDigest(values[index]!); annotations[key] = values[index]!; });
  labels[roleKey] = input.role;
  return { labels, annotations };
}

export function ownedBy(object: any, expected: ProtectedMetadata): boolean {
  const labels = object?.metadata?.labels ?? {}; const annotations = object?.metadata?.annotations ?? {};
  return Object.entries(expected.labels).every(([key, value]) => labels[key] === value) && Object.entries(expected.annotations).every(([key, value]) => annotations[key] === value);
}
