import { afterEach, describe, expect, test } from "bun:test";
import { elect, FakeHarness } from "./fake-harness";
import { AGENT_ID, ALL_ACTS, appendMessage, consoleMessage, envelopeFor, HELD_IDENTITY_ID, newWorld, startFakePlatform } from "./fake-platform";
import { attests, interiorFile, of, runConductor, until } from "./harness";

const REASONING_MS = 300;
const SUBSCRIBE = "conversation.subscribe";

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

const grantedActs = (extra: { name: string; description: string; kind: string; admission: string; input_schema?: unknown }[] = []) => [
  ...[...ALL_ACTS, SUBSCRIBE].map((name) => ({ name, description: name, kind: "write", admission: "whole" })),
  ...extra,
];

type Frame = Record<string, unknown>;
const frames = (world: { carried: { frame: Frame }[] }) => world.carried.map((carried) => carried.frame);
const ended = (frame: Frame) => frame.type === "engagement" && frame.state === "ended";

async function grantedWorld(configure: (world: ReturnType<typeof newWorld>) => void = () => undefined) {
  const world = newWorld();
  world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, { available_acts: grantedActs() }));
  configure(world);
  const fake = startFakePlatform(world);
  cleanups.push(fake.stop);
  const running = await runConductor(fake.address, world, await interiorFile());
  cleanups.push(running.stop);
  await until(() => of(fake.requests, "notification.deliver").length > 0);
  return { world, fake, running };
}

describe("presence flow", () => {
  test("a granted agent is read, thinks, and ends around its reply", async () => {
    const { world, fake, running } = await grantedWorld();
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hello"));
    await until(() => frames(world).some(ended));
    const carried = frames(world);
    expect(carried.slice(0, 2)).toEqual([
      { type: "ack", thread_id: "t1", position: 1 },
      { type: "engagement", thread_id: "t1", state: "engaged", kind: "thinking", anchor_position: 1, horizon_ms: 15000 },
    ]);
    expect(carried[carried.length - 1]).toEqual({ type: "engagement", thread_id: "t1", state: "ended" });
    const observes = of(fake.requests, "observe");
    expect(observes.length).toBe(1);
    expect((observes[0]!.body as { after_position: number }).after_position).toBe(1);
    expect(world.carried.every((entry) => entry.subject === HELD_IDENTITY_ID)).toBe(true);
    for (const request of [...observes, ...of(fake.requests, "relay")]) {
      expect(world.accessChains.get(request.bearer!)).toBe("embodiment");
    }
    const endedAt = fake.requests.findIndex((request) => request.intent === "relay" && ended((request.body as { frame: Frame }).frame));
    const appendedAt = fake.requests.findIndex((request) => request.intent === "conversation.append");
    expect(endedAt).toBeGreaterThan(appendedAt);
    expect(of(fake.requests, "conversation.append").length).toBe(1);
    expect(running.logs.some((line) => line.includes("presence: carried"))).toBe(true);
  });

  test("acting is asserted during the election and thinking after it", async () => {
    const world = newWorld();
    world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, {
      available_acts: grantedActs([{ name: "project.list", description: "Lists projects.", kind: "read", admission: "whole" }]),
    }));
    world.acts.set("project_list", () => ({ text: JSON.stringify({ projects: ["acme"] }) }));
    world.actDelayMs = REASONING_MS;
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const harness = new FakeHarness(async () => {
      await Bun.sleep(REASONING_MS);
      await elect(harness.charges[0]!.surface, "project_list", { limit: 5 });
      await Bun.sleep(REASONING_MS);
      return { outcome: "answered", text: "You have one project.", model: "m" };
    });
    const running = await runConductor(fake.address, world, await interiorFile(), { harness });
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "what projects do we have?"));
    await until(() => frames(world).some(ended), 10_000);
    const engaged = frames(world).filter((frame) => frame.state === "engaged");
    expect(engaged.map((frame) => frame.kind)).toEqual(["thinking", "acting", "thinking"]);
    expect(engaged.map((frame) => frame.headline)).toEqual([undefined, "Reading project", undefined]);
    const serialized = JSON.stringify(world.carried);
    for (const interior of ["limit", "acme", "what projects", "one project"]) expect(serialized).not.toContain(interior);
  });

  test("without conversation.subscribe the agent claims nothing", async () => {
    const world = newWorld();
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hello"));
    await until(() => of(fake.requests, "conversation.append").length === 1);
    expect(of(fake.requests, "observe")).toEqual([]);
    expect(of(fake.requests, "relay")).toEqual([]);
    expect(running.logs.some((line) => line.includes("presence: withheld"))).toBe(true);
  });

  test("a refused carriage never disturbs the answer", async () => {
    const { world, fake, running } = await grantedWorld((w) => {
      w.relayRefusals = Array.from({ length: 20 }, () => ({ status: 503, kind: "carriage_unavailable" }));
    });
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hello"));
    await until(() => of(fake.requests, "conversation.append").length === 1);
    await Bun.sleep(200);
    expect(of(fake.requests, "conversation.append").length).toBe(1);
    expect(attests(fake.requests, "faulted")).toEqual([]);
    expect(running.store.read().agents[AGENT_ID]).toBeDefined();
  });

  test("a second telling acknowledges further without re-establishing", async () => {
    const { world, fake } = await grantedWorld();
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hello"));
    await until(() => frames(world).some(ended));
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "and again"));
    await until(() => frames(world).some((frame) => frame.type === "ack" && frame.position === 3));
    expect(of(fake.requests, "observe").length).toBe(1);
  });
});
