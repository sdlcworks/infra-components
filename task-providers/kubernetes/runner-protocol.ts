import type { JSONValue } from "@sdlcworks/components/task";
import type { KubernetesContext } from "./index";
import { withoutTrailingSlash } from "./layout";

export type RunnerDeliveryFrame = { version: 1; run_id: string; content_root: string; tree_sha256: string; flake_selector: string; system: "aarch64-linux" | "x86_64-linux"; input_document: JSONValue; maximum_output_bytes: number };

export type RunnerStatusFrame = {
  version: 1; run_id: string; sequence: number;
  kind: "delivery-claimed" | "entry-started" | "output-emitted" | "command-acknowledged" | "entry-exited";
  reported_at: string; command_sequence?: number; exit_code?: number; exit_signal?: string;
  output_kind?: "document" | "absent" | "malformed" | "oversized"; output_document?: JSONValue; detail?: string;
};

export function runnerSystem(architecture: "amd64" | "arm64"): RunnerDeliveryFrame["system"] {
  return architecture === "arm64" ? "aarch64-linux" : "x86_64-linux";
}

export function outputBound(context: Pick<KubernetesContext, "runners" | "configuration">): number {
  return Math.min(context.runners.maximumOutputBytes, context.configuration.statusCarriage.maximumOutputBytes);
}

export function runnerDeliveryFrame(context: KubernetesContext, treeSha256: string): RunnerDeliveryFrame {
  if (context.inputDocument === null) throw new Error("kubernetes-input-document-null");
  return {
    version: 1, run_id: context.runId, content_root: withoutTrailingSlash(context.configuration.carriage.workspaceRoot), tree_sha256: treeSha256,
    flake_selector: context.definition.entry.flakeSelector, system: runnerSystem((context.definition.meta.computeConstraints as { architecture: "amd64" | "arm64" }).architecture),
    input_document: context.inputDocument, maximum_output_bytes: outputBound(context),
  };
}

export function runnerCancelLine(runId: string, sequence: number, graceMilliseconds: number): string {
  return JSON.stringify({ version: 1, run_id: runId, sequence, kind: "cancel", grace_milliseconds: graceMilliseconds });
}

export function commandLines(payload: string): Array<{ sequence: number; kind: string }> {
  return payload.split("\n").filter(Boolean).map((line) => { const command = JSON.parse(line); return { sequence: command.sequence, kind: command.kind }; });
}
