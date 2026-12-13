// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import {
  parseCommand, parseTestimony, newestAcknowledgements, SUPERVISOR_COMMAND_KEY,
  SUPERVISOR_COMMAND_KINDS, type SupervisorTestimony, type Acknowledgement,
} from "./protocol.ts";

const at = "2026-11-30T11:00:00.000Z";

test("SC-1 lifecycle commands accept only their declared fields and values", () => {
  const version = 1;
  const commandId = "a-command";
  const publicKey = generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const sealed = {
    version, commandId, ephemeralPublicKey: publicKey, nonce: Buffer.alloc(12).toString("base64"),
    ciphertext: Buffer.from("fixture").toString("base64"), tag: Buffer.alloc(16).toString("base64"),
  };
  const commands = [
    { version, commandId, kind: "pause", graceMilliseconds: 0 },
    { version, commandId, kind: "resume" },
    { version, commandId, kind: "cancel", graceMilliseconds: 5000 },
    { version, commandId, kind: "pairing-mint", recipientPublicKey: publicKey, ttlSeconds: 60, label: "device" },
    { version, commandId, kind: "retire-provider-instance", providerKey: "openrouter" },
    { version, commandId, kind: "provided-cognition-facet", sealed },
    { version, commandId, kind: "member-code-host-facet", sealed },
    { version, commandId, kind: "retire-code-host-facet", principalId: "principal" },
    {
      version, commandId: "5f0c7a52-3c1e-4c55-9d8e-1a2b3c4d5e6f-1", kind: "workspace-seat", seatId: "5f0c7a52-3c1e-4c55-9d8e-1a2b3c4d5e6f",
      epoch: 1, principalId: "principal", workspaceId: "0d6f8f4e-7b1a-4d8c-9a3e-6f5e4d3c2b1a",
      roots: [{ path: "main/app", provider: "github", owner: "acme", repository: "app", revision: "a".repeat(40) }],
      environmentPublicKey: publicKey,
    },
  ];
  assert.equal(SUPERVISOR_COMMAND_KEY, "supervisor/commands/{lane}/{seq20}.json");
  assert.deepEqual(SUPERVISOR_COMMAND_KINDS, commands.map(({ kind }) => kind));
  for (const command of commands) {
    assert.deepEqual(parseCommand(command), command);
    assert.throws(() => parseCommand({ ...command, extra: true }));
  }
  assert.throws(() => parseCommand({ ...commands[0], graceMilliseconds: Infinity }));
  assert.throws(() => parseCommand({ ...commands[3], recipientPublicKey: publicKey.slice(0, -1) }));
  assert.deepEqual(parseCommand({ ...commands[3], principalId: "co-worker" }), { ...commands[3], principalId: "co-worker" });
  assert.throws(() => parseCommand({ ...commands[3], principalId: " " }));
  assert.throws(() => parseCommand({ ...commands[3], label: "x".repeat(513) }));
  assert.throws(() => parseCommand({ ...commands[1], commandId: "../outside" }));
});

test("SC-1 testimony enforces exact nested shapes, timestamp and sequence bounds", () => {
  const signal = { state: "unknown", reason: "starting", lastActivityAt: null } as const;
  const testimony: SupervisorTestimony = {
    version: 1, sequence: 3, reportedAt: at, bootId: "boot-id",
    readiness: { state: "starting", ade: { kind: "t3-code", version: "1.2.3" }, listen: null },
    activity: { orchestration: signal, terminal: signal, whole: "unknown", idleSince: null },
    restElection: null, pairing: [], cognition: { observability: "unavailable", instances: [] },
    acknowledgements: [],
  };
  assert.deepEqual(parseTestimony(testimony, 2), testimony);
  assert.throws(() => parseTestimony(testimony, 3), /testimony-sequence/);
  assert.throws(() => parseTestimony({ ...testimony, bootId: "x".repeat(513) }), /testimony-field-oversized/);
  assert.throws(() => parseTestimony({ ...testimony, reportedAt: "yesterday" }));
  assert.throws(() => parseTestimony({ ...testimony, reportedAt: "2026-02-30T00:00:00Z" }));
  assert.throws(() => parseTestimony({ ...testimony, cognition: { ...testimony.cognition, extra: true } }));

  const seat = {
    seatId: "5f0c7a52-3c1e-4c55-9d8e-1a2b3c4d5e6f", epoch: 1, stage: "seated", at, coordinate: "/environment/thread",
    roots: [{ path: "main/app", baseIdentity: "a".repeat(40), remote: "https://github.com/acme/app" }], refusal: null,
  } as const;
  const pending = { ...seat, seatId: "0d6f8f4e-7b1a-4d8c-9a3e-6f5e4d3c2b1a", stage: "materializing", coordinate: null, roots: [] } as const;
  assert.deepEqual(parseTestimony({ ...testimony, seats: [seat, pending] }, 2), { ...testimony, seats: [seat, pending] });
  for (const seats of [
    [],
    [seat, seat],
    [{ ...seat, coordinate: null }],
    [{ ...seat, coordinate: "/environment/thread?x=1" }],
    [{ ...pending, coordinate: "/environment/thread" }],
    [{ ...pending, stage: "refused" }],
    [{ ...pending, stage: "refused", refusal: "machine-unavailable" }],
    [{ ...pending, refusal: "editor-unready" }],
    [{ ...pending, roots: seat.roots }],
    [{ ...seat, roots: [{ ...seat.roots[0], baseIdentity: "main" }] }],
    [{ ...seat, epoch: 0 }],
    [{ ...seat, extra: true }],
  ]) {
    assert.throws(() => parseTestimony({ ...testimony, seats }, 2), /testimony-malformed/);
  }
});

test("SC-1 testimony carries an optional exact tooling witness and tolerates unknown future blocks", () => {
  const signal = { state: "unknown", reason: "starting", lastActivityAt: null } as const;
  const testimony: SupervisorTestimony = {
    version: 1, sequence: 3, reportedAt: at, bootId: "boot-id",
    readiness: { state: "starting", ade: { kind: "t3-code", version: "1.2.3" }, listen: null },
    activity: { orchestration: signal, terminal: signal, whole: "unknown", idleSince: null },
    restElection: null, pairing: [], cognition: { observability: "unavailable", instances: [] },
    acknowledgements: [],
  };
  const tooling = { sdlcCli: "installed", session: "active", mcp: "installed", gitIdentity: "set" } as const;
  assert.deepEqual(parseTestimony({ ...testimony, tooling }, 2), { ...testimony, tooling });
  for (const malformed of [
    {},
    { ...tooling, sdlcCli: "ready" },
    { ...tooling, session: true },
    { ...tooling, mcp: null },
    { ...tooling, gitIdentity: "configured" },
    { ...tooling, extra: "field" },
  ]) {
    assert.throws(() => parseTestimony({ ...testimony, tooling: malformed }, 2), /testimony-malformed/);
  }
  const future = parseTestimony({ ...testimony, futureBlock: { anything: "goes" } }, 2) as Record<string, unknown>;
  assert.deepEqual(future.futureBlock, { anything: "goes" });
  assert.throws(() => parseTestimony({ ...testimony, futureBlock: { oversized: "x".repeat(513) } }, 2), /testimony-field-oversized/);
});

test("SC-1 reports the newest 64 acknowledgements with unique command IDs", () => {
  const acks: Acknowledgement[] = Array.from({ length: 66 }, (_, i) => ({
    commandId: String(i), lane: "custodian", kind: "resume", acknowledgedAt: at, outcome: "accepted", detail: null,
  }));
  const latest = { ...acks[3], detail: "last" };
  const actual = newestAcknowledgements([...acks, latest]);
  assert.equal(actual.length, 64);
  assert.equal(actual[0].commandId, "2");
  assert.deepEqual(actual.at(-1), latest);
  assert.equal(new Set(actual.map(({ commandId }) => commandId)).size, 64);
});
