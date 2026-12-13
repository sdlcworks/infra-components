export const SUPERVISOR_LANE_ROOT = "supervisor";
export const SUPERVISOR_TESTIMONY_KEY = "supervisor/testimony.json";
export const SUPERVISOR_COMMAND_KEY = "supervisor/commands/{lane}/{seq20}.json";
export const SUPERVISOR_PAIRING_KEY = "supervisor/pairing/{commandId}.json";
export const SUPERVISOR_LANES = ["realization", "custodian"] as const;
export const SUPERVISOR_PROTOCOL_VERSION = 1;
export const FACET_COMMAND_KIND = "provided-cognition-facet";
export const CODE_HOST_FACET_COMMAND_KIND = "member-code-host-facet";
export const RETIRE_CODE_HOST_COMMAND_KIND = "retire-code-host-facet";
export const SEAT_COMMAND_KIND = "workspace-seat";
export const SUPERVISOR_COMMAND_KINDS = [
  "pause", "resume", "cancel", "pairing-mint", "retire-provider-instance", FACET_COMMAND_KIND,
  CODE_HOST_FACET_COMMAND_KIND, RETIRE_CODE_HOST_COMMAND_KIND, SEAT_COMMAND_KIND,
] as const;
export const SEAT_ROOT_DIRECTORY = "workspaces";
export const SEAT_STATE_DIRECTORY = "seats";
export const MAX_SEAT_ROOTS = 16;
export const MAX_SEAT_WITNESSES = 64;
export const SEAT_STAGE_TIMEOUT_MS = 600_000;
export const SEAT_COORDINATE_PATTERN = /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\/?$/;
export const MAX_SEAT_COORDINATE_BYTES = 512;
export const MAX_SEAT_BRANCH_LENGTH = 255;
export const SEAT_STAGES = ["conveying", "materializing", "seated", "refused", "concluded"] as const;
export const SEAT_REFUSALS = ["source-credential-absent", "source-unavailable", "placement-divergent", "editor-unready"] as const;
export const MAX_SEALED_BYTES = 65536;

export type Lane = typeof SUPERVISOR_LANES[number];
export type CommandKind = typeof SUPERVISOR_COMMAND_KINDS[number];
type CommandIdentity = { version: 1; commandId: string };
export type Command = CommandIdentity & (
  | { kind: "pause"; graceMilliseconds: number }
  | { kind: "cancel"; graceMilliseconds: number }
  | { kind: "resume" }
  | { kind: "pairing-mint"; recipientPublicKey: string; ttlSeconds: number; label: string; principalId?: string }
  | { kind: "retire-provider-instance"; providerKey: string }
  | { kind: typeof FACET_COMMAND_KIND; sealed: SealedEnvelope }
  | { kind: typeof CODE_HOST_FACET_COMMAND_KIND; sealed: SealedEnvelope; principalId?: string; defaultForMachineUser?: true }
  | { kind: typeof RETIRE_CODE_HOST_COMMAND_KIND; principalId: string; reason?: "connection-expired" }
  | {
    kind: typeof SEAT_COMMAND_KIND; seatId: string; epoch: number; principalId: string; workspaceId: string; roots: SeatRoot[];
    environmentPublicKey: string; branch?: SeatBranch; organizationId?: string; projectName?: string; platformUrl?: string;
  }
);
export type SeatCommand = Extract<Command, { kind: typeof SEAT_COMMAND_KIND }>;
export type SeatRoot = { path: string; provider: "github"; owner: string; repository: string; revision: string; trackedBranch?: string };
export type SeatBranch = { title: string; system: string };
export type SeatStage = typeof SEAT_STAGES[number];
export type SeatRefusal = typeof SEAT_REFUSALS[number];
export type ConfirmedSeatRoot = { path: string; baseIdentity: string; remote: string };
export type SeatWitness = {
  seatId: string;
  epoch: number;
  stage: SeatStage;
  at: string;
  coordinate: string | null;
  roots: ConfirmedSeatRoot[];
  refusal: SeatRefusal | null;
};

export type SealedEnvelope = CommandIdentity & { ephemeralPublicKey: string; nonce: string; ciphertext: string; tag: string };
export type Acknowledgement = {
  commandId: string;
  lane: Lane;
  kind: Command["kind"] | null;
  acknowledgedAt: string;
  outcome: "accepted" | "refused";
  detail: string | null;
};

export type ActivityState = "active" | "inactive" | "unknown";
export type Signal = { state: ActivityState; reason: string; lastActivityAt: string | null };
export type Tokens = { input: number; output: number; cache: number };
export type RestElection = { electedAt: string; horizonSeconds: number; idleSince: string };
export type ToolingWitness = {
  sdlcCli: "absent" | "installed";
  session: "absent" | "active";
  mcp: "absent" | "installed";
  gitIdentity: "absent" | "set";
};
export type CodeHostWitness = {
  principalId: string;
  commandId: string;
  status: "configured" | "expired" | "withdrawn";
  expiresAt: string | null;
};
export type SupervisorTestimony = {
  version: 1;
  sequence: number;
  reportedAt: string;
  bootId: string;
  environmentPublicKey?: string;
  readiness: {
    state: "starting" | "ready" | "degraded";
    ade: { kind: "t3-code"; version: string };
    listen: { host: string; adePort: number; relayPort: number } | null;
  };
  activity: { orchestration: Signal; terminal: Signal; harness?: Signal; whole: "busy" | "idle" | "unknown"; idleSince: string | null };
  restElection: RestElection | null;
  pairing: Array<{ commandId: string; outcome: "minted" | "refused"; at: string; expiresAt: string | null; detail: string | null; principalId?: string }>;
  cognition: {
    observability: "per-instance" | "coarse" | "unavailable";
    instances: Array<{
      providerKey: string;
      instanceId: string;
      status: "configured" | "retired" | "failed";
      detail: string | null;
      consumption: { requests: number; tokens: Tokens | null; since: string } | null;
    }>;
  };
  acknowledgements: Acknowledgement[];
  codeHost?: CodeHostWitness[];
  seats?: SeatWitness[];
  tooling?: ToolingWitness;
};

export class ProtocolError extends Error {
  constructor(name: string) {
    super(name);
    this.name = "ProtocolError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function oneOf<T>(values: readonly T[], value: unknown): value is T {
  return values.some(item => item === value);
}

export function isCommandId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function isCommandKind(value: unknown): value is Command["kind"] {
  return oneOf(SUPERVISOR_COMMAND_KINDS, value);
}

export function isInteger(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

export function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) {
    return false;
  }
  const day = new Date(value.slice(0, 10));
  return Number.isFinite(Date.parse(value)) && day.toISOString().slice(0, 10) === value.slice(0, 10);
}

export function canonicalBase64(value: unknown, minBytes: number, maxBytes = minBytes): Buffer {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes / 3) * 4) {
    throw new ProtocolError("base64-malformed");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length < minBytes || bytes.length > maxBytes || bytes.toString("base64") !== value) {
    throw new ProtocolError("base64-malformed");
  }
  return bytes;
}

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export function x25519Spki(value: unknown): Buffer {
  const der = canonicalBase64(value, 44);
  if (!der.subarray(0, X25519_SPKI_PREFIX.length).equals(X25519_SPKI_PREFIX)) {
    throw new ProtocolError("environment-key-malformed");
  }
  return der;
}

export function parseEnvelope(value: unknown, commandId: string): SealedEnvelope {
  if (!hasKeys(value, ["version", "commandId", "ephemeralPublicKey", "nonce", "ciphertext", "tag"]) ||
      value.version !== SUPERVISOR_PROTOCOL_VERSION || !isCommandId(commandId) || value.commandId !== commandId) {
    throw new ProtocolError("sealed-envelope-malformed");
  }
  x25519Spki(value.ephemeralPublicKey);
  canonicalBase64(value.nonce, 12);
  canonicalBase64(value.ciphertext, 1, MAX_SEALED_BYTES);
  canonicalBase64(value.tag, 16);
  return value as SealedEnvelope;
}

const COMMAND_FIELDS = {
  pause: ["graceMilliseconds"],
  resume: [],
  cancel: ["graceMilliseconds"],
  "pairing-mint": ["recipientPublicKey", "ttlSeconds", "label"],
  "retire-provider-instance": ["providerKey"],
  [FACET_COMMAND_KIND]: ["sealed"],
  [CODE_HOST_FACET_COMMAND_KIND]: ["sealed"],
  [RETIRE_CODE_HOST_COMMAND_KIND]: ["principalId"],
  [SEAT_COMMAND_KIND]: ["seatId", "epoch", "principalId", "workspaceId", "roots", "environmentPublicKey"],
};

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

function principal(value: unknown): value is string {
  return text(value) && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
}

function matches(pattern: RegExp, value: unknown): value is string {
  return typeof value === "string" && pattern.test(value);
}

const SEAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SEAT_PRINCIPAL = /^[A-Za-z0-9_.:@|-]{1,256}$/;
const SEAT_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const SEAT_REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const REVISION = /^[0-9a-f]{40}$/;

function seatPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && SEAT_PATH.test(value) &&
    value.split("/").every(segment => segment !== "." && segment !== "..");
}

function repositoryName(value: unknown): value is string {
  return matches(SEAT_REPOSITORY_NAME, value) && value !== "." && value !== "..";
}

export function isSeatCoordinate(value: unknown): value is string {
  return typeof value === "string" && Buffer.byteLength(value) <= MAX_SEAT_COORDINATE_BYTES && SEAT_COORDINATE_PATTERN.test(value);
}

function seatRoots(value: unknown): boolean {
  return Array.isArray(value) && value.length >= 1 && value.length <= MAX_SEAT_ROOTS &&
    value.every(root => check(root, [
      "path", "provider", "owner", "repository", "revision", ...(isRecord(root) && Object.hasOwn(root, "trackedBranch") ? ["trackedBranch"] : []),
    ], row =>
      seatPath(row.path) && row.provider === "github" && repositoryName(row.owner) &&
      repositoryName(row.repository) && matches(REVISION, row.revision) &&
      (!Object.hasOwn(row, "trackedBranch") || branchText(row.trackedBranch, 1)))) &&
    new Set(value.map(root => root.path)).size === value.length &&
    value.every(root => value.every(other => other === root || !other.path.startsWith(root.path + "/")));
}

function branchText(value: unknown, minimum: number): value is string {
  return typeof value === "string" && value.length >= minimum && value.length <= MAX_SEAT_BRANCH_LENGTH && !/[\u0000-\u001f\u007f]/.test(value);
}

function seatBranch(value: unknown): boolean {
  return hasKeys(value, ["title", "system"]) && branchText(value.title, 0) && branchText(value.system, 1);
}

function seatWitness(value: unknown): boolean {
  return check(value, ["seatId", "epoch", "stage", "at", "coordinate", "roots", "refusal"], row =>
    matches(SEAT_ID, row.seatId) && isInteger(row.epoch, 1) && oneOf(SEAT_STAGES, row.stage) && isTimestamp(row.at) &&
    (row.stage === "seated" ? isSeatCoordinate(row.coordinate) : row.coordinate === null) &&
    (row.stage === "refused" ? oneOf(SEAT_REFUSALS, row.refusal) : row.refusal === null) &&
    Array.isArray(row.roots) && row.roots.length <= MAX_SEAT_ROOTS && (row.stage === "seated" || row.roots.length === 0) &&
    row.roots.every(root => check(root, ["path", "baseIdentity", "remote"], confirmed =>
      seatPath(confirmed.path) && matches(REVISION, confirmed.baseIdentity) && text(confirmed.remote))));
}

export function parseCommand(value: unknown): Command {
  if (!isRecord(value) || value.version !== SUPERVISOR_PROTOCOL_VERSION || !isCommandId(value.commandId) ||
      !isCommandKind(value.kind)) {
    throw new ProtocolError("command-malformed");
  }
  const fields = ["version", "commandId", "kind", ...COMMAND_FIELDS[value.kind]];
  if ((value.kind === "pairing-mint" || value.kind === CODE_HOST_FACET_COMMAND_KIND) && Object.hasOwn(value, "principalId")) {
    if (!principal(value.principalId)) throw new ProtocolError("command-malformed");
    fields.push("principalId");
  }
  if (value.kind === CODE_HOST_FACET_COMMAND_KIND && Object.hasOwn(value, "defaultForMachineUser")) {
    if (value.defaultForMachineUser !== true || !principal(value.principalId)) throw new ProtocolError("command-malformed");
    fields.push("defaultForMachineUser");
  }
  if (value.kind === SEAT_COMMAND_KIND && Object.hasOwn(value, "branch")) {
    if (!seatBranch(value.branch)) throw new ProtocolError("command-malformed");
    fields.push("branch");
  }
  if (value.kind === SEAT_COMMAND_KIND) {
    for (const field of ["organizationId", "projectName", "platformUrl"] as const) {
      if (!Object.hasOwn(value, field)) continue;
      if (!text(value[field]) || /[\u0000-\u001f\u007f]/.test(value[field] as string)) throw new ProtocolError("command-malformed");
      fields.push(field);
    }
  }
  if (value.kind === RETIRE_CODE_HOST_COMMAND_KIND && Object.hasOwn(value, "reason")) {
    if (value.reason !== "connection-expired") throw new ProtocolError("command-malformed");
    fields.push("reason");
  }
  if (!hasKeys(value, fields)) throw new ProtocolError("command-malformed");
  switch (value.kind) {
    case "pause":
    case "cancel":
      if (!isInteger(value.graceMilliseconds, 0, 2_147_483_647)) throw new ProtocolError("command-malformed");
      break;
    case "pairing-mint":
      x25519Spki(value.recipientPublicKey);
      if (!isInteger(value.ttlSeconds, 1, Math.floor(2_147_483_647 / 1000)) || !text(value.label) || value.label.includes("\0")) {
        throw new ProtocolError("command-malformed");
      }
      break;
    case "retire-provider-instance":
      if (!text(value.providerKey)) throw new ProtocolError("command-malformed");
      break;
    case RETIRE_CODE_HOST_COMMAND_KIND:
      if (!principal(value.principalId)) throw new ProtocolError("command-malformed");
      break;
    case FACET_COMMAND_KIND:
    case CODE_HOST_FACET_COMMAND_KIND:
      parseEnvelope(value.sealed, value.commandId);
      break;
    case SEAT_COMMAND_KIND:
      if (!matches(SEAT_ID, value.seatId) || !isInteger(value.epoch, 1) || !matches(SEAT_PRINCIPAL, value.principalId) ||
          !matches(SEAT_ID, value.workspaceId) || !seatRoots(value.roots) || value.commandId !== value.seatId + "-" + value.epoch) {
        throw new ProtocolError("command-malformed");
      }
      try {
        x25519Spki(value.environmentPublicKey);
      } catch {
        throw new ProtocolError("command-malformed");
      }
      break;
  }
  return value as Command;
}

function nullable(value: unknown, check: (entry: unknown) => boolean): boolean {
  return value === null || check(value);
}

function check(value: unknown, keys: readonly string[], fields: (row: Record<string, unknown>) => boolean): boolean {
  return hasKeys(value, keys) && fields(value);
}

function signal(value: unknown): boolean {
  return check(value, ["state", "reason", "lastActivityAt"], row =>
    oneOf(["active", "inactive", "unknown"], row.state) && text(row.reason) && nullable(row.lastActivityAt, isTimestamp));
}

function consumption(value: unknown): boolean {
  return check(value, ["requests", "tokens", "since"], row =>
    isInteger(row.requests) && isTimestamp(row.since) && nullable(row.tokens, tokens =>
      check(tokens, ["input", "output", "cache"], t => isInteger(t.input) && isInteger(t.output) && isInteger(t.cache))));
}

function acknowledgement(value: unknown): boolean {
  return check(value, ["commandId", "lane", "kind", "acknowledgedAt", "outcome", "detail"], row =>
    isCommandId(row.commandId) && oneOf(SUPERVISOR_LANES, row.lane) &&
    (isCommandKind(row.kind) || (row.kind === null && row.outcome === "refused" && row.detail === "command-malformed")) &&
    isTimestamp(row.acknowledgedAt) && oneOf(["accepted", "refused"], row.outcome) && nullable(row.detail, text));
}

export function newestAcknowledgements(values: readonly Acknowledgement[]): Acknowledgement[] {
  const byId = new Map<string, Acknowledgement>();
  for (const ack of values) {
    byId.delete(ack.commandId);
    byId.set(ack.commandId, ack);
  }
  return [...byId.values()].slice(-64);
}

function guardTestimonyStrings(value: unknown): void {
  const pending = [value];
  const visited = new Set<object>();
  while (pending.length) {
    const field = pending.pop();
    if (typeof field === "string" && field.length > 512) throw new ProtocolError("testimony-field-oversized");
    if (typeof field === "object" && field !== null && !visited.has(field)) {
      visited.add(field);
      for (const nested of Object.values(field)) pending.push(nested);
    }
  }
}

export function parseTestimony(value: unknown, previousSequence = 0): SupervisorTestimony {
  guardTestimonyStrings(value);
  const fields = ["version", "sequence", "reportedAt", "bootId", "readiness", "activity", "restElection", "pairing", "cognition", "acknowledgements"];
  if (isRecord(value) && Object.hasOwn(value, "environmentPublicKey")) {
    x25519Spki(value.environmentPublicKey);
    fields.push("environmentPublicKey");
  }
  if (isRecord(value) && Object.hasOwn(value, "codeHost")) {
    const entries = value.codeHost;
    if (!Array.isArray(entries) || !entries.every(entry =>
      check(entry, ["principalId", "commandId", "status", "expiresAt"], row => principal(row.principalId) &&
        isCommandId(row.commandId) && (row.status === "withdrawn" ? row.expiresAt === null :
          oneOf(["configured", "expired"], row.status) && isTimestamp(row.expiresAt)))) ||
        new Set(entries.map(entry => entry.principalId)).size !== entries.length) {
      throw new ProtocolError("testimony-malformed");
    }
    fields.push("codeHost");
  }
  if (isRecord(value) && Object.hasOwn(value, "seats")) {
    const entries = value.seats;
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > MAX_SEAT_WITNESSES || !entries.every(seatWitness) ||
        new Set(entries.map(entry => entry.seatId)).size !== entries.length) {
      throw new ProtocolError("testimony-malformed");
    }
    fields.push("seats");
  }
  if (isRecord(value) && Object.hasOwn(value, "tooling")) {
    if (!check(value.tooling, ["sdlcCli", "session", "mcp", "gitIdentity"], row =>
      oneOf(["absent", "installed"], row.sdlcCli) && oneOf(["absent", "active"], row.session) &&
      oneOf(["absent", "installed"], row.mcp) && oneOf(["absent", "set"], row.gitIdentity))) {
      throw new ProtocolError("testimony-malformed");
    }
    fields.push("tooling");
  }
  if (!isRecord(value) || !fields.every(field => Object.hasOwn(value, field)) ||
      value.version !== SUPERVISOR_PROTOCOL_VERSION ||
      !isTimestamp(value.reportedAt) || !text(value.bootId)) throw new ProtocolError("testimony-malformed");
  if (!isInteger(value.sequence, previousSequence + 1)) throw new ProtocolError("testimony-sequence");

  const ready = check(value.readiness, ["state", "ade", "listen"], row =>
    oneOf(["starting", "ready", "degraded"], row.state) &&
    check(row.ade, ["kind", "version"], ade => ade.kind === "t3-code" && text(ade.version)) &&
    nullable(row.listen, listen => check(listen, ["host", "adePort", "relayPort"], address =>
      text(address.host) && isInteger(address.adePort, 1, 65535) && isInteger(address.relayPort, 1, 65535))));
  const activityFields = ["orchestration", "terminal", "whole", "idleSince"];
  if (isRecord(value.activity) && Object.hasOwn(value.activity, "harness")) activityFields.push("harness");
  const activity = check(value.activity, activityFields, row =>
    signal(row.orchestration) && signal(row.terminal) && (!Object.hasOwn(row, "harness") || signal(row.harness)) &&
    oneOf(["busy", "idle", "unknown"], row.whole) && nullable(row.idleSince, isTimestamp));
  const election = nullable(value.restElection, item => check(item, ["electedAt", "horizonSeconds", "idleSince"], row =>
    isTimestamp(row.electedAt) && isInteger(row.horizonSeconds, 1) && isTimestamp(row.idleSince)));
  const pairing = Array.isArray(value.pairing) && value.pairing.every(item => {
    const fields = ["commandId", "outcome", "at", "expiresAt", "detail"];
    if (isRecord(item) && Object.hasOwn(item, "principalId")) {
      if (!principal(item.principalId)) return false;
      fields.push("principalId");
    }
    return check(item, fields, row =>
      isCommandId(row.commandId) && oneOf(["minted", "refused"], row.outcome) && isTimestamp(row.at) &&
      nullable(row.expiresAt, isTimestamp) && nullable(row.detail, text));
  });
  const cognition = check(value.cognition, ["observability", "instances"], row =>
    oneOf(["per-instance", "coarse", "unavailable"], row.observability) && Array.isArray(row.instances) &&
    row.instances.every(item => check(item, ["providerKey", "instanceId", "status", "detail", "consumption"], instance =>
      text(instance.providerKey) && text(instance.instanceId) && oneOf(["configured", "retired", "failed"], instance.status) &&
      nullable(instance.detail, text) && nullable(instance.consumption, consumption))));
  const acks = value.acknowledgements;
  if (!ready || !activity || !election || !pairing || !cognition ||
      !Array.isArray(acks) || acks.length > 64 || !acks.every(acknowledgement) ||
      new Set(acks.map(ack => ack.commandId)).size !== acks.length) {
    throw new ProtocolError("testimony-malformed");
  }
  return value as SupervisorTestimony;
}
