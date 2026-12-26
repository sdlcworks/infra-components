import type { EnvironmentStatusReport } from "@sdlcworks/components/task";
import type { RunnerStatusFrame } from "./runner-protocol";
import type { KubernetesRunState } from "./schemas";

export function emptyEnvironmentStatus(): EnvironmentStatusReport { return { deliveryClaimed: null, entryStarted: null, entryExited: null, commandAcknowledgements: [] }; }
export function foldStatus(payloads: Uint8Array[], runState: KubernetesRunState, prior: EnvironmentStatusReport): { environmentStatus: EnvironmentStatusReport; lastSequence: number } {
  const text = new TextDecoder().decode(Buffer.concat(payloads.map((item) => Buffer.from(item)))); const complete = text.lastIndexOf("\n");
  if (complete < 0) return { environmentStatus: prior, lastSequence: runState.lastStatusSequence };
  const report: EnvironmentStatusReport = JSON.parse(JSON.stringify(prior)); let last = runState.lastStatusSequence;
  for (const line of text.slice(0, complete).split("\n")) {
    if (!line) continue;
    const frame = JSON.parse(line) as RunnerStatusFrame;
    if (frame.version !== 1 || frame.run_id !== runState.runId) throw new Error("kubernetes-status-frame-identity");
    if (frame.sequence <= runState.lastStatusSequence) continue;
    if (frame.sequence !== last + 1) throw new Error("kubernetes-status-frame-sequence");
    last = frame.sequence;
    if (frame.kind === "delivery-claimed") { if (report.deliveryClaimed && report.deliveryClaimed.at !== frame.reported_at) throw new Error("kubernetes-status-contradiction"); report.deliveryClaimed = { at: frame.reported_at }; }
    else if (frame.kind === "entry-started") { if (report.entryStarted && report.entryStarted.at !== frame.reported_at) throw new Error("kubernetes-status-contradiction"); report.entryStarted = { at: frame.reported_at }; }
    else if (frame.kind === "output-emitted") report.emittedOutput = { document: frame.output_document ?? null };
    else if (frame.kind === "command-acknowledged") report.commandAcknowledgements.push({ commandId: `${runState.runId}:${frame.command_sequence}`, command: frame.detail as "pause" | "resume" | "cancel", acknowledgedAt: frame.reported_at, outcome: "accepted", detail: null });
    else if (frame.kind === "entry-exited") {
      if (report.entryExited) throw new Error("kubernetes-status-contradiction");
      const exitEvidence = frame.exit_code !== undefined ? { kind: "code" as const, code: frame.exit_code } : { kind: "signal" as const, signal: frame.exit_signal ?? "" };
      const output = frame.output_kind === "document" ? { kind: "document" as const, document: frame.output_document ?? null } : frame.output_kind === "absent" ? { kind: "absent" as const } : { kind: frame.output_kind === "oversized" ? "oversized" as const : "malformed" as const, detail: frame.detail ?? "" };
      report.entryExited = { at: frame.reported_at, exitEvidence, output };
    }
    else throw new Error("kubernetes-status-frame-kind");
  }
  return { environmentStatus: report, lastSequence: last };
}

export function podTestimony(pod: any, observedAt: string, expectedUid: string) {
  const uid = pod?.metadata?.uid; const restarts = (pod?.status?.containerStatuses ?? []).find((item: any) => item.name)?.restartCount ?? 0;
  const standing = uid !== expectedUid || restarts > 0 ? "conflict" : pod?.metadata?.deletionTimestamp ? "terminal" : pod?.status?.phase === "Pending" ? "pending" : pod?.status?.phase === "Running" ? "live" : pod?.status?.phase === "Succeeded" || pod?.status?.phase === "Failed" ? "terminal" : "pending";
  return { kind: "witnessed" as const, standing: standing as "pending" | "live" | "terminal" | "conflict", observedAt, native: { uid, resourceVersion: pod?.metadata?.resourceVersion, deletionTimestamp: pod?.metadata?.deletionTimestamp ?? null, status: pod?.status ?? {} } };
}
