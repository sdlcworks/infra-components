import { canonicalize, bytesDigest } from "./canonical";
import { carriageSource } from "./carriage";
import type { KubernetesContext, KubernetesDependencies } from "./index";
import { objectNames } from "./names";
import { outputBound, runnerDeliveryFrame, type RunnerDeliveryFrame } from "./runner-protocol";
import { taskProgramDelivery } from "../../_task-providers/task-program";

export const carriageSecretDataLimit = 1_000_000;

export type DeliveryBlobName = "task-archive" | "runner";
export type DeliveryBlob = { name: DeliveryBlobName; bytes: Uint8Array; sha256: string };
export type DeliveryChunk = { blob: DeliveryBlobName; ordinal: number; count: number; sha256: string; bytes: Uint8Array };
export type CarriageManifest = {
  version: 1; runId: string; namespace: string; apiUrl: string; statusSecrets: string[]; commandSecret: string; statusChunkBytes: number; commandPollMilliseconds: number; tarPath: string; workspaceRoot: string;
  blobs: Array<{ name: DeliveryBlobName; sha256: string; length: number; mounts: number[] }>; delivery: RunnerDeliveryFrame;
};

export function kubernetesDeliverySha256(bytes: Uint8Array): string { return bytesDigest(bytes); }
export function kubernetesDeliveryPayload(bytes: Uint8Array): string { return Buffer.from(bytes).toString("base64"); }
export function statusSecretCount(context: Pick<KubernetesContext, "runners" | "configuration">): number {
  return Math.ceil((2 * outputBound(context) + 16384) / context.configuration.statusCarriage.chunkBytes);
}

export async function buildDelivery(context: KubernetesContext, dependencies: KubernetesDependencies): Promise<{ blobs: DeliveryBlob[]; chunks: DeliveryChunk[]; manifest: CarriageManifest; carriageData: { module: string; manifest: string } }> {
  if (!context.allocationState) throw new Error("kubernetes-launch-state-invalid");
  const program = taskProgramDelivery(context.definition);
  const selected = (context.definition.meta.computeConstraints as any).architecture === "arm64" ? context.runners.linuxArm64 : context.runners.linuxAmd64;
  const runner = await dependencies.readFile(selected.path);
  if (bytesDigest(runner) !== selected.sha256) throw new Error("kubernetes-runner-digest-mismatch");
  const blobs: DeliveryBlob[] = [{ name: "task-archive", bytes: program.archive, sha256: kubernetesDeliverySha256(program.archive) }, { name: "runner", bytes: runner, sha256: kubernetesDeliverySha256(runner) }];
  const chunkBytes = context.configuration.delivery.chunkBytes;
  const chunks = blobs.flatMap((blob) => { const count = Math.ceil(blob.bytes.length / chunkBytes) || 1; return Array.from({ length: count }, (_, ordinal) => ({ blob: blob.name, ordinal, count, sha256: blob.sha256, bytes: blob.bytes.slice(ordinal * chunkBytes, (ordinal + 1) * chunkBytes) })); });
  const names = objectNames(context.runId, context.allocationState.configurationDigest);
  const manifest: CarriageManifest = {
    version: 1, runId: context.runId, namespace: context.configuration.namespace.name, apiUrl: context.configuration.carriage.inClusterApiUrl,
    statusSecrets: Array.from({ length: statusSecretCount(context) }, (_, index) => names.statusSecret(index)), commandSecret: names.commandSecret,
    statusChunkBytes: context.configuration.statusCarriage.chunkBytes, commandPollMilliseconds: context.configuration.statusCarriage.commandPollMilliseconds,
    tarPath: context.configuration.carriage.tarPath, workspaceRoot: context.configuration.carriage.workspaceRoot,
    blobs: blobs.map((blob) => ({ name: blob.name, sha256: blob.sha256, length: blob.bytes.length, mounts: chunks.flatMap((chunk, index) => chunk.blob === blob.name ? [index] : []) })),
    delivery: runnerDeliveryFrame(context, program.treeSha256),
  };
  const manifestBytes = Buffer.from(canonicalize(manifest));
  if (program.archive.length + runner.length + manifestBytes.length > context.configuration.delivery.maximumBundleBytes) throw new Error("kubernetes-delivery-limit-exceeded");
  const carriageData = { module: Buffer.from(carriageSource()).toString("base64"), manifest: manifestBytes.toString("base64") };
  if (carriageData.module.length + carriageData.manifest.length > carriageSecretDataLimit) throw new Error("kubernetes-delivery-limit-exceeded");
  return { blobs, chunks, manifest, carriageData };
}
