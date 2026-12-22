// sdlc:claim rel:env:platform-intent-surface=pairing-demand-disclosure=ade-compositions/t3-code
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LaunchGrounding } from "../config.ts";
import { coordinate, edgeName, PlatformLane, PlatformRefused, type CliResult } from "./cli.ts";

const RUN = "00000000-0000-4000-8000-000000000001";
const grounding: LaunchGrounding = {
  runId: RUN, edgeOrigin: "https://edge.dev0.sdlc.works", cliPath: "/opt/sdlc/bin/sdlc", cliHome: "/holder",
  lockFile: "/holder/.sdlc/cli.lock", testimonyFile: "/holder/.sdlc/resident-testimony.json",
  facetFile: "/holder/state/cognition-facet.json", adePort: 6768,
};

function lane(answer: (argv: string[]) => CliResult) {
  const calls: Array<{ argv: string[]; env: Record<string, string> }> = [];
  return { calls, lane: new PlatformLane(grounding, async (argv, env) => { calls.push({ argv, env }); return answer(argv); }) };
}

const ok = (body: unknown): CliResult => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });

test("every platform act is serialized through flock", async () => {
  const { calls, lane: subject } = lane(() => ok({ demands: [] }));
  await subject.pending();
  await subject.register("10.0.0.5", 6768, coordinate(grounding.edgeOrigin, RUN));
  assert.equal(calls.length, 2);
  for (const { argv, env } of calls) {
    assert.deepEqual(argv.slice(0, 3), ["flock", grounding.lockFile, grounding.cliPath]);
    assert.equal(argv[3], "devenvironment");
    assert.equal(argv[5], "--in");
    assert.equal(env.HOME, grounding.cliHome);
    assert.equal(env.SDLC_CONFIG_CREDENTIAL_STORE, "file");
  }
  assert.equal(calls[0]!.argv[4], "pairing-pending");
  assert.deepEqual(JSON.parse(calls[1]!.argv[6]!), {
    private_address: { host: "10.0.0.5", port: 6768 }, coordinate: "https://b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works/",
  });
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

test("machine session end is a named refusal", async () => {
  const { lane: subject } = lane(() => ({ code: 1, stdout: "", stderr: "error: machine_session_ended" }));
  await assert.rejects(subject.pending(), (error: unknown) => error instanceof PlatformRefused && error.kind === "machine-session-ended");
});

test("the edge name and attach coordinate are derived from the run identity", () => {
  assert.equal(edgeName(RUN), "b51446d84a88427844e4d568a9f1b7c6");
  assert.equal(coordinate("https://edge.dev0.sdlc.works", RUN), "https://b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works/");
});
