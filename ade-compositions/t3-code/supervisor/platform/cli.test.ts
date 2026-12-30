// sdlc:claim rel:env:platform-intent-surface=pairing-demand-disclosure=ade-compositions/t3-code
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LaunchGrounding } from "../config.ts";
import { coordinate, edgeName, PlatformLane, PlatformRefused, WITHDRAW_TIMEOUT_MS, type CliResult } from "./cli.ts";

const RUN = "00000000-0000-4000-8000-000000000001";
const grounding: LaunchGrounding = {
  runId: RUN, edgeOrigin: "https://edge.dev0.sdlc.works", cliPath: "/opt/sdlc/bin/sdlc", cliHome: "/holder",
  lockFile: "/holder/.sdlc/cli.lock", testimonyFile: "/holder/.sdlc/resident-testimony.json",
  facetFile: "/holder/state/cognition-facet.json", adePort: 6768, serving: null,
};

function lane(answer: (argv: string[]) => CliResult) {
  const calls: Array<{ argv: string[]; env: Record<string, string>; timeout: number | undefined }> = [];
  return { calls, lane: new PlatformLane(grounding, async (argv, env, timeout) => { calls.push({ argv, env, timeout }); return answer(argv); }) };
}

const ok = (body: unknown): CliResult => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });

test("every platform act is serialized through flock", async () => {
  const { calls, lane: subject } = lane(() => ok({ demands: [], position: 1 }));
  await subject.pending();
  await subject.register({ scheme: "http", host: "10.0.0.5", port: 6768 }, coordinate(grounding.edgeOrigin, RUN));
  assert.equal(calls.length, 2);
  for (const { argv, env } of calls) {
    assert.deepEqual(argv.slice(0, 3), ["flock", grounding.lockFile, grounding.cliPath]);
    assert.equal(argv[3], "devenvironment");
    assert.equal(argv[5], "--in");
    assert.equal(env.HOME, grounding.cliHome);
    assert.equal(env.SDLC_CONFIG_CREDENTIAL_STORE, "file");
  }
  assert.deepEqual(calls[0]!.argv.slice(4), ["pairing-pending", "--in", "{}"]);
  assert.equal(calls[1]!.argv[4], "resident-register");
  assert.deepEqual(JSON.parse(calls[1]!.argv[6]!), { body: {
    private_address: { host: "10.0.0.5", port: 6768 }, coordinate: "https://b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works/",
  } });
});

test("pending parses demands", async () => {
  const { lane: subject } = lane(() => ok({
    demands: [{ session_ref: "s".repeat(43), command_id: "c".repeat(64), recipient_key: "key", requested_until: "2026-12-22T00:02:00Z" }],
  }));
  assert.deepEqual(await subject.pending(), [
    { sessionRef: "s".repeat(43), commandId: "c".repeat(64), recipientKey: "key", requestedUntil: "2026-12-22T00:02:00Z" },
  ]);
});

test("a conflict on deliver is already-delivered", async () => {
  const { lane: subject } = lane(() => ({ code: 1, stdout: "", stderr: "refused: pairing-conflict" }));
  const envelope = { version: 1 as const, commandId: "c".repeat(64), ephemeralPublicKey: "", nonce: "", ciphertext: "", tag: "" };
  assert.equal(await subject.deliver("s".repeat(43), envelope, new Date(0)), "already");
});

test("deliver and attest carry their declared body", async () => {
  const { calls, lane: subject } = lane(() => ok({ delivered: true }));
  const envelope = { version: 1 as const, commandId: "c".repeat(64), ephemeralPublicKey: "k", nonce: "n", ciphertext: "x", tag: "t" };
  await subject.deliver("s".repeat(43), envelope, new Date(0));
  const attestation = { witness_id: "b:m:1", observed_at: "2026-12-22T00:00:00.000Z", provider: "openrouter", model: "m", factors: { requests: 1 } };
  await subject.attest(attestation);
  assert.deepEqual(calls.map(call => call.argv[4]), ["pairing-deliver", "cognition-usage-attest"]);
  assert.deepEqual(JSON.parse(calls[0]!.argv[6]!), { body: { session_ref: "s".repeat(43), envelope, expires_at: "1970-01-01T00:00:00.000Z" } });
  assert.deepEqual(JSON.parse(calls[1]!.argv[6]!), { body: attestation });
});

test("a lease renewal names nothing but itself and answers the fresh facet", async () => {
  const value = JSON.stringify({ provider: "openrouter", access_token: "sk-2", expires_at_unix: 1798000000 });
  const { calls, lane: subject } = lane(() => ok({ facet: { source: "provided", source_identity: "i", expires_at: "2026-12-22T12:00:00Z", value } }));
  assert.deepEqual(await subject.renewLease(), { provider: "openrouter", access_token: "sk-2", expires_at_unix: 1798000000 });
  assert.deepEqual(calls[0]!.argv.slice(3), ["devenvironment", "cognition-lease-renew", "--in", "{}"]);
});

test("a refused lease renewal keeps the platform's name for the refusal", async () => {
  for (const kind of ["provided_cognition_exhausted", "cognition-lease-not-yet-renewable", "cognition-lease-run-not-standing", "cognition-source-absent"]) {
    const { lane: subject } = lane(() => ({ code: 1, stdout: "", stderr: "Error: " + kind }));
    await assert.rejects(subject.renewLease(), (error: unknown) => error instanceof PlatformRefused && error.kind === kind);
  }
});

test("machine session end is a named refusal", async () => {
  const { lane: subject } = lane(() => ({ code: 1, stdout: "", stderr: "error: machine_session_ended" }));
  await assert.rejects(subject.pending(), (error: unknown) => error instanceof PlatformRefused && error.kind === "machine-session-ended");
});

test("the edge name and attach coordinate are derived from the run identity", () => {
  assert.equal(edgeName(RUN), "b51446d84a88427844e4d568a9f1b7c6");
  assert.equal(coordinate("https://edge.dev0.sdlc.works", RUN), "https://b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works/");
});

test("an https serving address carries its scheme in the register body", async () => {
  const { calls, lane: subject } = lane(() => ok({ position: 1 }));
  await subject.register({ scheme: "https", host: "6768-sbx1.e2b.app", port: 443 }, coordinate(grounding.edgeOrigin, RUN));
  assert.deepEqual(JSON.parse(calls[0]!.argv[6]!).body.private_address, { host: "6768-sbx1.e2b.app", port: 443, scheme: "https" });
});

test("a withdrawal names the position it withdraws, waits a bounded time and answers whether it did", async () => {
  for (const withdrawn of [true, false]) {
    const { calls, lane: subject } = lane(() => ok({ withdrawn, position: 8 }));
    assert.equal(await subject.withdraw(7), withdrawn);
    assert.deepEqual(calls[0]!.argv, [
      "flock", grounding.lockFile, grounding.cliPath, "devenvironment", "resident-withdraw", "--in", '{"body":{"position":7}}',
    ]);
    assert.equal(calls[0]!.timeout, WITHDRAW_TIMEOUT_MS);
    assert.equal(WITHDRAW_TIMEOUT_MS, 5000);
  }
});

test("a withdrawal answered without its outcome is refused", async () => {
  const { lane: subject } = lane(() => ok({ position: 8 }));
  await assert.rejects(subject.withdraw(7), (error: unknown) => error instanceof PlatformRefused && error.kind === "platform-unavailable");
});

test("a registration answers its position and one without a position is refused", async () => {
  const register = (body: unknown) =>
    lane(() => ok(body)).lane.register({ scheme: "http", host: "10.0.0.5", port: 6768 }, coordinate(grounding.edgeOrigin, RUN));
  assert.equal(await register({ position: 0 }), 0);
  assert.equal(await register({ position: 4 }), 4);
  for (const body of [{}, { position: -1 }, { position: 1.5 }, { position: "4" }]) {
    await assert.rejects(register(body), (error: unknown) => error instanceof PlatformRefused && error.kind === "platform-unavailable");
  }
});
