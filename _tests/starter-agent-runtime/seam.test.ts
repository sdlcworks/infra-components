import { afterEach, describe, expect, test } from "bun:test";
import { InteriorStore } from "../../organization-integrations/starter-agent-runtime/conductor/interior";
import { PlatformClient } from "../../organization-integrations/starter-agent-runtime/conductor/platform";
import {
  attentionCriteria,
  Embodiment,
  heartbeatSeconds,
  performAttentionDuty,
} from "../../organization-integrations/starter-agent-runtime/conductor/seam";
import { ExecutionEnvelope } from "../../organization-integrations/starter-agent-runtime/conductor/wire";
import { ALL_ACTS, AGENT_ID, envelopeFor, HELD_IDENTITY_ID, newWorld, PROJECT_ID, RUNTIME, startFakePlatform } from "./fake-platform";
import { attests, interiorFile, of, runConductor, until, type Running } from "./harness";

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function setup() {
  const world = newWorld();
  const fake = startFakePlatform(world);
  cleanups.push(fake.stop);
  const file = await interiorFile();
  return { world, fake, file };
}

async function conduct(...args: Parameters<typeof runConductor>): Promise<Running> {
  const running = await runConductor(...args);
  cleanups.push(running.stop);
  return running;
}

describe("seam acts and embodiment", () => {
  test("pending and claim act under the standing credential confined to the coordinate", async () => {
    const { world, fake, file } = await setup();
    await conduct(fake.address, world, file);
    await until(() => attests(fake.requests, "heartbeat").length > 0);
    const seam = fake.requests.filter((request) => request.intent.startsWith("agent."));
    expect(seam.length).toBeGreaterThan(2);
    for (const request of seam) {
      expect(world.accessChains.get(request.bearer!)).toBe("standing");
      expect((request.body as { runtime: string }).runtime).toBe(RUNTIME);
    }
    expect((of(fake.requests, "agent.conduction.claim")[0]!.body as { agent_id: string }).agent_id).toBe(AGENT_ID);
  });

  test("claim emptiness is first-class", async () => {
    const { world, fake, file } = await setup();
    world.claimAnswer = { claimed: false };
    await conduct(fake.address, world, file);
    await until(() => of(fake.requests, "agent.conduction.claim").length >= 2);
    expect(of(fake.requests, "token").length).toBe(1);
    expect(of(fake.requests, "notification.filter_declare").length).toBe(0);
    expect(attests(fake.requests).length).toBe(0);
  });

  test("envelope redeems to a working bearer and names the held identity", async () => {
    const { world, fake, file } = await setup();
    const store = await InteriorStore.open(file, world.standingSeed);
    const client = new PlatformClient({ address: fake.address });
    const envelope = ExecutionEnvelope.parse(envelopeFor(world.embodimentRefresh));
    const embodied = await Embodiment.redeem(client, store, envelope, new Date().toISOString());
    expect(embodied.ok).toBe(true);
    const tokenRequest = of(fake.requests, "token")[0]!.body as Record<string, string>;
    expect(tokenRequest.refresh_token).toBe(world.embodimentRefresh);
    expect(tokenRequest.client_id).toBe("embodiment-client");
    expect(embodied.ok && embodied.value.heldIdentityId).toBe(HELD_IDENTITY_ID);
    const stored = store.read().agents[AGENT_ID]!.embodiment.refresh_token;
    expect(stored).not.toBe(world.embodimentRefresh);
    expect(world.tokens.has(stored)).toBe(true);
  });

  test("attention duty declares and self-attaches under the embodiment credential", async () => {
    const { world, fake, file } = await setup();
    await conduct(fake.address, world, file);
    await until(() => attests(fake.requests, "heartbeat").length > 0);
    const declare = of(fake.requests, "notification.filter_declare")[0]!;
    const attach = of(fake.requests, "notification.attach")[0]!;
    expect(world.accessChains.get(declare.bearer!)).toBe("embodiment");
    expect(world.accessChains.get(attach.bearer!)).toBe("embodiment");
    const envelope = ExecutionEnvelope.parse(envelopeFor("x"));
    expect(declare.body).toEqual({ name: "starter-agent-a1", criteria: attentionCriteria(envelope) });
    const criteria = attentionCriteria(envelope);
    expect(criteria.clauses[0]!.subjects[0]).toEqual({ reference: "project", in: [PROJECT_ID] });
    expect(criteria.clauses).toHaveLength(10);
    expect(criteria.clauses[1]).toEqual({
      pattern: "conversation.participant-enrolled",
      subjects: [{ reference: "participant", attached_identity: true }],
    });
    const agentClauses = criteria.clauses.slice(2);
    expect(agentClauses.map((clause) => clause.pattern).sort()).toEqual(
      [
        "agent.admitted",
        "agent.claimed",
        "agent.conclusion-demanded",
        "agent.concluded",
        "agent.custody-withdrawn",
        "agent.faulted",
        "agent.revoked",
        "agent.unwitnessed",
      ].sort(),
    );
    for (const clause of criteria.clauses) expect(clause.pattern).not.toContain("*");
    for (const clause of agentClauses) expect(clause.subjects[0]).toEqual({ reference: "agent", in: [AGENT_ID] });
    expect(attach.body).toEqual({ filter: "starter-agent-a1", identity: HELD_IDENTITY_ID });
    const order = fake.requests.map((request) => request);
    expect(order.indexOf(declare)).toBeLessThan(order.indexOf(attach));
    expect(order.indexOf(attach)).toBeLessThan(order.indexOf(attests(fake.requests, "heartbeat")[0]!));
  });

  test("redeclaration converges", async () => {
    const { world, fake, file } = await setup();
    const store = await InteriorStore.open(file, world.standingSeed);
    const client = new PlatformClient({ address: fake.address });
    const envelope = ExecutionEnvelope.parse(envelopeFor(world.embodimentRefresh));
    const embodied = await Embodiment.redeem(client, store, envelope, new Date().toISOString());
    if (!embodied.ok) throw new Error("redeem");
    expect((await performAttentionDuty(client, embodied.value, envelope)).ok).toBe(true);
    expect((await performAttentionDuty(client, embodied.value, envelope)).ok).toBe(true);
    const declares = of(fake.requests, "notification.filter_declare");
    expect(declares[0]!.body).toEqual(declares[1]!.body);
    const attaches = of(fake.requests, "notification.attach");
    expect(attaches[0]!.body).toEqual(attaches[1]!.body);
  });

  test("act not granted is not attempted", async () => {
    const { world, fake, file } = await setup();
    world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, {
      available_acts: ALL_ACTS.filter((name) => name !== "notification.attach")
        .map((name) => ({ name, description: name, kind: "write", admission: "admitted" })),
    }));
    const running = await conduct(fake.address, world, file);
    await until(() => attests(fake.requests, "faulted").length > 0);
    expect(of(fake.requests, "notification.attach").length).toBe(0);
    expect((attests(fake.requests, "faulted")[0]!.body as { fact: string }).fact).toBe("act-surface-lacks-attention");
    await until(() => running.store.read().agents[AGENT_ID] === undefined);
  });

  test("heartbeat cadence is a third of the bound", async () => {
    expect(heartbeatSeconds(30)).toBe(10);
    expect(heartbeatSeconds(2)).toBe(1);
    const { world, fake, file } = await setup();
    world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, { attest_bound_seconds: 3 }));
    await conduct(fake.address, world, file);
    await until(() => attests(fake.requests, "heartbeat").length > 0);
    await Bun.sleep(3500);
    const beats = attests(fake.requests, "heartbeat");
    expect(beats.length).toBeGreaterThanOrEqual(2);
    expect(beats.length).toBeLessThanOrEqual(4);
    const ids = beats.map((request) => (request.body as { act_id: string }).act_id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const request of beats) {
      const body = (request.body as Record<string, unknown>);
      expect(String(body.act_id).length).toBeLessThanOrEqual(128);
      expect(body.witness).toBe("heartbeat");
      expect(body.outcome).toBeUndefined();
      expect(body.fact).toBeUndefined();
    }
  });

  test("restart after redemption resumes with rotated token", async () => {
    const { world, fake, file } = await setup();
    const first = await runConductor(fake.address, world, file);
    await until(() => attests(fake.requests, "heartbeat").length > 0);
    await first.stop();
    const rotated = first.store.read().agents[AGENT_ID]!.embodiment.refresh_token;
    const before = fake.requests.length;
    world.pending.push({ agent_id: AGENT_ID, definition: "ask-ai", project_id: PROJECT_ID, plane: "provided", admitted_at: new Date().toISOString() });
    await conduct(fake.address, world, file);
    await until(() => attests(fake.requests.slice(before), "heartbeat").length > 0);
    const after = fake.requests.slice(before);
    expect(of(after, "token").map((request) => (request.body as Record<string, string>).refresh_token)).toContain(rotated);
    expect(of(after, "agent.conduction.claim").length).toBe(0);
    expect(of(after, "notification.filter_declare").length).toBe(0);
  });
});
