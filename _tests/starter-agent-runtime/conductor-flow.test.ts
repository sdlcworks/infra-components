import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { AGENT_ID, agentEvent, appendMessage, consoleMessage, newWorld, startFakePlatform } from "./fake-platform";
import { attests, interiorFile, of, runConductor, until } from "./harness";

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

const SEAM = new Set(["agent.conduction.pending", "agent.conduction.claim", "agent.conduction.attest", "agent.custody.disclose"]);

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
      "agent.conduction.attest",
      "notification.deliver",
      "conversation.read",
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
});
