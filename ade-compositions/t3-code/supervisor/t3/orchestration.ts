import { MAX_SNAPSHOT_BYTES, ORCHESTRATION_PROTOCOL_HEADER, ORCHESTRATION_PROTOCOL_VERSION, ORCHESTRATION_TOKEN_TTL } from "../config.ts";
import { isInteger, isRecord, isTimestamp, type Signal } from "../protocol.ts";

const ACTIVE = new Set<unknown>(["queued", "preparing", "starting", "running", "waiting"]);
const TERMINAL = new Set<unknown>(["idle", "completed", "failed", "interrupted", "cancelled", "rolled_back"]);
const FIELDS = [
  "status", "activeRunId", "activityRunStatus", "pendingRuntimeRequest", "pendingBackgroundTasks",
  "latestRunBackgroundWake", "latestRunStopRequested",
];
const TIMESTAMPS = ["updatedAt", "lastActivityAt", "latestRunStartedAt", "latestRunCompletedAt"];
const TIMEOUT_MS = 8000;
const MAX_TOKEN_LENGTH = 16384;

function unsupported(): Signal {
  return { state: "unknown", reason: "t3-schema-unsupported", lastActivityAt: null };
}

export function reduceOrchestration(snapshot: unknown, nowMs: number): Signal {
  if (!isRecord(snapshot) || snapshot.schemaVersion !== 2 || !isInteger(snapshot.snapshotSequence) ||
      !Array.isArray(snapshot.threads) || !Array.isArray(snapshot.archivedThreads)) {
    return unsupported();
  }

  let active = false;
  let unknown = false;
  let latest: number | null = null;
  for (const rows of [snapshot.threads, snapshot.archivedThreads]) {
    for (const row of rows) {
      if (!isRecord(row)) {
        unknown = true;
        continue;
      }
      const { status, activityRunStatus, pendingBackgroundTasks, pendingRuntimeRequest } = row;
      const background = Array.isArray(pendingBackgroundTasks);
      active ||= ACTIVE.has(status) || ACTIVE.has(activityRunStatus) ||
        Boolean(row.activeRunId) || Boolean(isRecord(pendingRuntimeRequest) ? Object.keys(pendingRuntimeRequest).length : pendingRuntimeRequest) ||
        (background && pendingBackgroundTasks.length > 0);
      unknown ||= !FIELDS.every(key => Object.hasOwn(row, key)) || !background ||
        (!ACTIVE.has(status) && !TERMINAL.has(status)) ||
        (activityRunStatus !== null && !ACTIVE.has(activityRunStatus) && !TERMINAL.has(activityRunStatus));
      for (const key of TIMESTAMPS) {
        const value = row[key];
        if (!value) continue;
        const time = isTimestamp(value) ? Date.parse(value) : NaN;
        if (!Number.isFinite(time) || time > nowMs) unknown = true;
        else if (latest === null || time > latest) latest = time;
      }
    }
  }
  const lastActivityAt = latest === null ? null : new Date(latest).toISOString();
  if (active) return { state: "active", reason: "t3-work", lastActivityAt };
  if (unknown) return { ...unsupported(), lastActivityAt };
  return { state: "inactive", reason: "t3-idle", lastActivityAt };
}

type OrchestrationDependencies = {
  host: string;
  port: number;
  runT3: (args: string[]) => Promise<string>;
  fetch: typeof fetch;
};

async function readSnapshot(body: ReadableStream<Uint8Array> | null): Promise<unknown> {
  if (body === null) throw new Error("snapshot-body-absent");
  const reader = body.getReader();
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
      bytes += value.length;
      if (bytes > MAX_SNAPSHOT_BYTES) {
        await reader.cancel();
        throw new Error("snapshot-oversized");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function readOrchestration(deps: OrchestrationDependencies, nowMs = Date.now()): Promise<Signal> {
  try {
    const token = (await deps.runT3([
      "auth", "session", "issue", "--scope", "orchestration:read", "--ttl", ORCHESTRATION_TOKEN_TTL,
      "--label", "sdlc-supervisor-idle", "--token-only",
    ])).trim();
    if (!token || token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) throw new Error("snapshot-token-malformed");
    const response = await deps.fetch("http://" + deps.host + ":" + deps.port + "/api/orchestration/shell", {
      headers: {
        Authorization: "Bearer " + token,
        [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("snapshot-request-failed");
    }
    return reduceOrchestration(await readSnapshot(response.body), nowMs);
  } catch {
    return { state: "unknown", reason: "t3-unavailable", lastActivityAt: null };
  }
}
