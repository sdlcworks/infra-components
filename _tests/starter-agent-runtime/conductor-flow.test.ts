import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { AGENT_ID, agentEvent, appendMessage, consoleMessage, newWorld, silentScopeProvision, startFakePlatform } from "./fake-platform";
import { attests, interiorFile, of, runConductor, until } from "./harness";

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

const SEAM = new Set(["agent.conduction.pending", "agent.conduction.claim", "agent.conduction.attest", "agent.custody.disclose", "agent.scope_provision.read"]);

describe("conductor flow", () => {
  test("claims, attends, answers and concludes in the seam's order", async () => {
    const world = newWorld();
    world.disclosure.material = { marker: "flow-material-value" };
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const file = await interiorFile();
    const running = await runConductor(fake.address, world, file);
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hello"));
    await until(() => of(fake.requests, "conversation.append").length === 1);
    await until(() => (running.store.read().agents[AGENT_ID]?.frontier.t1 ?? 0) === 1);
    world.ledger.push(agentEvent("c-conclude", "conclusion-demanded"));
    await until(() => attests(fake.requests, "concluded").length === 1);
    await until(() => running.store.read().agents[AGENT_ID] === undefined);
    await running.stop();

    let pendingSeen = false;
    let heartbeatSeen = false;
    const sequence: string[] = [];
    for (const request of fake.requests) {
      if (request.intent === "agent.conduction.pending") {
        if (pendingSeen) continue;
        pendingSeen = true;
      }
      if (request.intent === "agent.conduction.attest") {
        const witness = (request.body as { witness: string }).witness;
        if (witness === "heartbeat") {
          if (heartbeatSeen) continue;
          heartbeatSeen = true;
        } else {
          sequence.push(`agent.conduction.attest(${witness})`);
          continue;
        }
      }
      if (request.intent === "token") {
        sequence.push(`token (${(request.body as { client_id: string }).client_id === world.standingSeed.client_id ? "standing" : "embodiment"})`);
        continue;
      }
      sequence.push(request.intent);
    }
    expect(sequence).toEqual([
      "resource",
      "token (standing)",
      "agent.conduction.pending",
      "agent.conduction.claim",
      "token (embodiment)",
      "notification.filter_declare",
      "notification.attach",
      "agent.scope_provision.read",
      "agent.conduction.attest",
      "notification.deliver",
      "conversation.read",
      "agent.scope_provision.read",
      "agent.custody.disclose",
      "conversation.append",
      "agent.conduction.attest(concluded)",
    ]);
    for (const request of fake.requests) {
      if (request.intent === "token" || request.intent === "resource") continue;
      expect(world.accessChains.get(request.bearer!)).toBe(SEAM.has(request.intent) ? "standing" : "embodiment");
    }
    expect(await readFile(file, "utf8")).not.toContain("flow-material-value");
  });

  test("the first heartbeat after claim carries the allocation verdict, and an unchanged verdict is not repeated", async () => {
    const world = newWorld();
    world.scopeProvision = silentScopeProvision({ members: { "principal-1": { max_output_tokens_ceiling: 4000 } } });
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => attests(fake.requests, "heartbeat").length > 0);
    const first = attests(fake.requests, "heartbeat")[0]!.body as { allocation?: unknown };
    expect(first.allocation).toEqual({ verdict: "allocated", revision_witness: "rw-1", place: null, ceiling: { max_output_tokens_ceiling: 4000 } });
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hello"));
    await until(() => of(fake.requests, "conversation.append").length === 1);
    expect(of(fake.requests, "agent.scope_provision.read").length).toBe(2);
    await Bun.sleep(100);
    const carrying = attests(fake.requests).filter((request) => (request.body as { allocation?: unknown }).allocation !== undefined);
    expect(carrying.length).toBe(1);
  });

  test("a refused verdict leaves the telling unanswered and the agent live", async () => {
    const world = newWorld();
    world.scopeProvision = silentScopeProvision({ inert: true });
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    expect((attests(fake.requests, "heartbeat")[0]!.body as { allocation?: { verdict: string } }).allocation?.verdict).toBe("allocator-inert");
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hello"));
    await until(() => of(fake.requests, "agent.scope_provision.read").length === 2);
    await until(() => running.store.read().agents[AGENT_ID]?.cursor !== undefined);
    expect(of(fake.requests, "conversation.append").length).toBe(0);
    expect(of(fake.requests, "agent.custody.disclose").length).toBe(0);
    expect(running.store.read().agents[AGENT_ID]).toBeDefined();
    expect(attests(fake.requests, "faulted").length).toBe(0);
  });

  test("a transient scope read failure with no verdict yet leaves the telling unanswered without fault", async () => {
    const world = newWorld();
    world.refusals["agent.scope_provision.read"] = [
      { status: 503, kind: "transport-fault" },
      { status: 503, kind: "transport-fault" },
    ];
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hello"));
    await until(() => running.store.read().agents[AGENT_ID]?.cursor !== undefined);
    expect(of(fake.requests, "conversation.append").length).toBe(0);
    expect(attests(fake.requests, "faulted").length).toBe(0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "again"));
    await until(() => of(fake.requests, "conversation.append").length === 1);
  });

  test("a delivery stream that connected resets the reconnection backoff", async () => {
    const world = newWorld();
    world.refusals["notification.deliver"] = Array.from({ length: 5 }, () => ({ status: 503, kind: "transport-fault" }));
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile(), { pacing: { deliveryBackoffInitialMs: 40, deliveryBackoffCeilingMs: 1_600 } });
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length === 6);
    await Bun.sleep(world.standingIntervalMs + 100);
    world.streamError = { kind: "transport-fault", message: "dropped" };
    const dropped = Date.now();
    await until(() => of(fake.requests, "notification.deliver").length === 7);
    const gap = Date.now() - dropped;
    world.streamError = undefined;
    expect(gap).toBeLessThan(600);
  });
});
