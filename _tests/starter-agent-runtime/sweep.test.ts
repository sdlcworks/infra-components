import { afterEach, describe, expect, test } from "bun:test";
import { FakeHarness, untilAborted } from "./fake-harness";
import {
  AGENT_ID,
  ALL_ACTS,
  appendMessage,
  consoleMessage,
  envelopeFor,
  HELD_IDENTITY_ID,
  messageEvent,
  newWorld,
  PROJECT_ID,
  seat,
  sha256,
  silentScopeProvision,
  startFakePlatform,
  type FakeWorld,
  type RecordedRequest,
} from "./fake-platform";
import { sweepOrder } from "../../organization-integrations/starter-agent-runtime/conductor/conductor";
import { attests, interiorFile, of, runConductor, until } from "./harness";

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

const SWEEP_ACTS = [...ALL_ACTS, "conversation.list"];

function sweepingWorld() {
  const world = newWorld();
  world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, {
    available_acts: SWEEP_ACTS.map((name) => ({ name, description: name, kind: "write", admission: "admitted" })),
  }));
  return world;
}

function seedPreAdmission(world: FakeWorld, threadId: string, text: string) {
  const thread = world.threads.get(threadId)!;
  const position = thread.messages.reduce((max, m) => Math.max(max, m.position), 0) + 1;
  thread.messages.push({ ...consoleMessage(threadId, position, "person-1", text), position });
  world.ledger.push(messageEvent(`pre-${threadId}-${position}`, threadId, position, "person-1", new Date(Date.now() - 120_000).toISOString()));
}

function addThread(world: FakeWorld, threadId: string, participants: string[]) {
  world.threads.set(threadId, { thread_id: threadId, project_id: PROJECT_ID, participant_agent_ids: participants, messages: [] });
}

const appendsTo = (requests: RecordedRequest[], thread: string) =>
  of(requests, "conversation.append").filter((r) => r.path.includes(`/conversations/${thread}/`));

const appendKey = (request: RecordedRequest) => (request.body as { append_key: string }).append_key;

describe("at-claim participation sweep", () => {
  test("at claim, a participating thread's pre-admission message is answered exactly once", async () => {
    const world = sweepingWorld();
    seedPreAdmission(world, "t1", "hello");
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "conversation.append").length === 1);
    await until(() => running.store.read().agents[AGENT_ID]?.cursor === world.ledger.at(-1)!.cursor);
    await Bun.sleep(200);
    const appends = of(fake.requests, "conversation.append");
    expect(appends.length).toBe(1);
    expect(running.store.read().agents[AGENT_ID]!.frontier.t1).toBe(1);
    const body = appends[0]!.body as { append_key: string; append_meaning_identity: string };
    expect(body.append_key).toBe("starter-agent-runtime:a1:t1:1");
    expect(body.append_meaning_identity).toBe(sha256("starter-agent-runtime:a1:t1:1"));
    const reply = world.threads.get("t1")!.messages.find((m) => m.append_key === body.append_key)!;
    expect(reply.author_agent_id).toBe(HELD_IDENTITY_ID);
    const firstList = fake.requests.findIndex((r) => r.intent === "conversation.list");
    const firstHeartbeat = fake.requests.findIndex((r) =>
      r.intent === "agent.conduction.attest" && (r.body as { witness: string }).witness === "heartbeat"
    );
    const firstDeliver = fake.requests.findIndex((r) => r.intent === "notification.deliver");
    expect(firstList).toBeGreaterThan(firstHeartbeat);
    expect(firstDeliver).toBeGreaterThan(firstHeartbeat);
    expect(firstDeliver).toBeLessThan(firstList);
    expect(attests(fake.requests, "faulted").length).toBe(0);
  });

  test("a newly bound agent leaves its predecessor's answered question alone, and answers the next one with it in view", async () => {
    const world = sweepingWorld();
    seedPreAdmission(world, "t1", "what can you do?");
    world.threads.get("t1")!.messages.push(consoleMessage("t1", 2, "old-agent", "I read and change things.", "assistant"));
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => running.store.read().agents[AGENT_ID]?.cursor === world.ledger.at(-1)!.cursor);
    expect(of(fake.requests, "conversation.read").length).toBe(1);
    expect(running.harness.tellings).toEqual([]);
    expect(of(fake.requests, "conversation.append")).toEqual([]);

    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "then do it"));
    await until(() => running.store.read().agents[AGENT_ID]?.cursor === world.ledger.at(-1)!.cursor);
    expect(of(fake.requests, "conversation.append").map(appendKey)).toEqual(["starter-agent-runtime:a1:t1:3"]);
    expect(running.harness.tellings[0]!.telling.text).toContain("I read and change things.");
  });

  test("threads where the agent is not a participant are not answered", async () => {
    const world = sweepingWorld();
    addThread(world, "t2", ["person-1"]);
    seedPreAdmission(world, "t2", "hi");
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => running.store.read().agents[AGENT_ID]?.cursor === world.ledger.at(-1)!.cursor);
    expect(of(fake.requests, "conversation.append").length).toBe(0);
    expect(of(fake.requests, "agent.custody.disclose").length).toBe(0);
    expect(running.store.read().agents[AGENT_ID]!.frontier.t2).toBeUndefined();
    expect(of(fake.requests, "conversation.read").some((r) => r.path.includes("/conversations/t2/"))).toBe(true);
  });

  test("without conversation.list in the envelope the sweep is not attempted", async () => {
    const world = newWorld();
    seedPreAdmission(world, "t1", "hello");
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    await until(() => running.store.read().agents[AGENT_ID]?.cursor === world.ledger.at(-1)!.cursor);
    expect(of(fake.requests, "conversation.list").length).toBe(0);
    expect(of(fake.requests, "conversation.append").length).toBe(0);
    expect(attests(fake.requests, "faulted").length).toBe(0);
    expect(running.store.read().agents[AGENT_ID]).toBeDefined();
  });

  test("a refused allocation verdict skips the sweep", async () => {
    const world = sweepingWorld();
    world.scopeProvision = silentScopeProvision({ inert: true });
    seedPreAdmission(world, "t1", "hello");
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    expect(of(fake.requests, "conversation.list").length).toBe(0);
    expect(of(fake.requests, "conversation.append").length).toBe(0);
  });

  test("the sweep pages through the project's threads", async () => {
    const world = sweepingWorld();
    for (let i = 0; i < 100; i++) addThread(world, `x${String(i).padStart(3, "0")}`, ["person-1"]);
    addThread(world, "late", ["person-1", HELD_IDENTITY_ID]);
    seedPreAdmission(world, "late", "hello");
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => appendsTo(fake.requests, "late").length === 1, 10_000);
    const lists = of(fake.requests, "conversation.list");
    expect(lists.length).toBe(2);
    expect(lists[1]!.query.after_thread_id).toBe("x098");
    await until(() => running.store.read().agents[AGENT_ID]?.frontier.late === 1);
    expect(running.store.read().agents[AGENT_ID]!.frontier.late).toBe(1);
  });

  test("a refused list leaves the agent live and delivering", async () => {
    const world = sweepingWorld();
    world.refusals["conversation.list"] = [{ status: 503, kind: "transport-fault" }];
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "after"));
    await until(() => of(fake.requests, "conversation.append").length === 1);
    expect(running.logs.some((line) => line.includes("sweep list refused: transport-fault"))).toBe(true);
    expect(attests(fake.requests, "faulted").length).toBe(0);
  });

  test("a refused thread read skips that thread and the sweep continues", async () => {
    const world = sweepingWorld();
    const t1 = world.threads.get("t1")!;
    world.threads = new Map([["t1", t1], ["t0", { thread_id: "t0", project_id: PROJECT_ID, participant_agent_ids: ["person-1", HELD_IDENTITY_ID], messages: [] }]]);
    seedPreAdmission(world, "t0", "first");
    seedPreAdmission(world, "t1", "hello");
    world.refusals["conversation.read"] = [{ status: 404, kind: "conversation_not_found" }];
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => appendsTo(fake.requests, "t1").length === 1);
    expect(appendsTo(fake.requests, "t0").length).toBe(0);
    expect(attests(fake.requests, "faulted").length).toBe(0);
  });

  const readsOf = (requests: RecordedRequest[], thread: string) =>
    of(requests, "conversation.read").filter((r) => r.path.includes(`/conversations/${thread}/`)).length;

  test("an agent seated after its first sweep answers what was asked before and after its seating, at once", async () => {
    const world = sweepingWorld();
    world.deliversFromPresent = true;
    world.threads.get("t1")!.participant_agent_ids = ["person-1"];
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => readsOf(fake.requests, "t1") === 1);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "the message that caused the rebind"));
    await until(() => running.logs.some((line) => line.endsWith(`agent ${AGENT_ID} message held: not seated thread=t1 position=1`)));
    seat(world, "t1", HELD_IDENTITY_ID);
    await until(() => appendsTo(fake.requests, "t1").length === 1);
    expect(running.logs.filter((line) => line.endsWith(`agent ${AGENT_ID} hold cleared: seated thread=t1`)).length).toBe(1);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "and another"));
    await until(() => appendsTo(fake.requests, "t1").length === 2);
    await Bun.sleep(200);
    expect(appendsTo(fake.requests, "t1").map(appendKey)).toEqual(["starter-agent-runtime:a1:t1:1", "starter-agent-runtime:a1:t1:3"]);
  });

  test("a seating that lands while the sweep is still running is heard", async () => {
    const world = sweepingWorld();
    world.deliversFromPresent = true;
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    addThread(world, "t2", ["person-1"]);
    seedPreAdmission(world, "t2", "the message that caused the rebind");
    world.threads.get("t1")!.last_activity_at = hourAgo;
    seedPreAdmission(world, "t1", "an older question");
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const harness = new FakeHarness(() => {
      if (harness.tellings.length === 1) seat(world, "t2", HELD_IDENTITY_ID);
      return { outcome: "answered", text: "ok", model: "stub" };
    });
    const running = await runConductor(fake.address, world, await interiorFile(), { harness });
    cleanups.push(running.stop);
    await until(() => appendsTo(fake.requests, "t2").length === 1);
    expect(appendsTo(fake.requests, "t1").length).toBe(1);
  });

  test("a thread another agent holds stays held, by name, through another's seating", async () => {
    const world = sweepingWorld();
    addThread(world, "t2", ["person-1"]);
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => readsOf(fake.requests, "t2") === 1);
    seat(world, "t2", "other-agent");
    appendMessage(world, "t2", consoleMessage("t2", 0, "person-1", "for the other agent"));
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "mine"));
    await until(() => appendsTo(fake.requests, "t1").length === 1);
    expect(appendsTo(fake.requests, "t2")).toEqual([]);
    expect(readsOf(fake.requests, "t2")).toBe(1);
    expect(running.logs.filter((line) => line.endsWith(`agent ${AGENT_ID} message held: not seated thread=t2 position=1`)).length).toBe(1);
    expect(running.logs.some((line) => line.includes("hold cleared"))).toBe(false);
  });

  test("sweep order puts the most recently active thread first", () => {
    expect(sweepOrder([
      { thread_id: "a", created_at: "2026-12-01T00:00:00Z" },
      { thread_id: "b", created_at: "2026-12-02T00:00:00Z" },
      { thread_id: "c", created_at: "2026-11-30T00:00:00Z" },
    ])).toEqual(["b", "a", "c"]);
    expect(sweepOrder([
      { thread_id: "a", created_at: "2026-12-01T00:00:00Z", last_activity_at: "2026-12-10T00:00:00Z" },
      { thread_id: "b", created_at: "2026-12-02T00:00:00Z", last_activity_at: "2026-12-05T00:00:00Z" },
    ])).toEqual(["a", "b"]);
    expect(sweepOrder([{ thread_id: "a" }, { thread_id: "b" }, { thread_id: "c" }])).toEqual(["c", "b", "a"]);
  });

  test("the first-claim sweep reads the demanding thread first", async () => {
    const world = sweepingWorld();
    const t1 = world.threads.get("t1")!;
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    world.threads = new Map([["t1", { ...t1, last_activity_at: new Date().toISOString() }]]);
    for (const id of ["o1", "o2", "o3"]) {
      world.threads.set(id, { thread_id: id, project_id: PROJECT_ID, participant_agent_ids: ["person-1"], messages: [], last_activity_at: hourAgo });
    }
    seedPreAdmission(world, "t1", "hello");
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => appendsTo(fake.requests, "t1").length === 1);
    expect(of(fake.requests, "conversation.read")[0]!.path).toContain("/conversations/t1/");
  });

  test("a message landing mid-sweep is answered by delivery", async () => {
    const world = sweepingWorld();
    seedPreAdmission(world, "t1", "hello");
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const harness = new FakeHarness(() => {
      if (harness.tellings.length === 1) appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "follow-up"));
      return { outcome: "answered", text: "ok", model: "stub" };
    });
    const running = await runConductor(fake.address, world, await interiorFile(), { harness });
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "conversation.append").length === 2);
    await until(() => running.store.read().agents[AGENT_ID]?.cursor === world.ledger.at(-1)!.cursor);
    await Bun.sleep(200);
    const appends = of(fake.requests, "conversation.append");
    expect(appends.length).toBe(2);
    expect(appends.map(appendKey)).toEqual(["starter-agent-runtime:a1:t1:1", "starter-agent-runtime:a1:t1:2"]);
    expect(running.store.read().agents[AGENT_ID]!.frontier.t1).toBe(2);
  });

  test("a restart mid-telling answers once, from the sweep", async () => {
    const world = sweepingWorld();
    seedPreAdmission(world, "t1", "hello");
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const file = await interiorFile();
    const cut = new FakeHarness(({ signal }) => untilAborted(signal));
    const first = await runConductor(fake.address, world, file, { harness: cut });
    await until(() => cut.tellings.length === 1);
    await first.stop();
    expect(of(fake.requests, "conversation.append").length).toBe(0);

    const second = await runConductor(fake.address, world, file);
    cleanups.push(second.stop);
    await until(() => second.store.read().agents[AGENT_ID]?.cursor === world.ledger.at(-1)!.cursor);
    await Bun.sleep(200);
    expect(of(fake.requests, "conversation.append").map(appendKey)).toEqual(["starter-agent-runtime:a1:t1:1"]);
    expect(second.harness.tellings[0]!.telling.key).toBe(cut.tellings[0]!.telling.key);
    expect(of(fake.requests, "agent.conduction.claim").length).toBe(1);
  });

  test("restart re-tells nothing answered and answers what landed during downtime once", async () => {
    const world = sweepingWorld();
    seedPreAdmission(world, "t1", "hello");
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const file = await interiorFile();

    const first = await runConductor(fake.address, world, file);
    await until(() => of(fake.requests, "conversation.append").length === 1);
    await until(() => first.store.read().agents[AGENT_ID]?.cursor === world.ledger.at(-1)!.cursor);
    await first.stop();

    const before = fake.requests.length;
    const second = await runConductor(fake.address, world, file);
    await until(() => of(fake.requests.slice(before), "conversation.read").length > 0);
    await Bun.sleep(200);
    const slice = fake.requests.slice(before);
    expect(of(slice, "conversation.list").length).toBe(0);
    expect(of(slice, "conversation.read").some((r) => r.path.includes("/conversations/t1/"))).toBe(true);
    expect(of(slice, "conversation.append").length).toBe(0);
    expect(of(slice, "agent.custody.disclose").length).toBe(0);
    await second.stop();

    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "during downtime"));

    const third = await runConductor(fake.address, world, file);
    cleanups.push(third.stop);
    await until(() => of(fake.requests, "conversation.append").length === 2);
    await until(() => third.store.read().agents[AGENT_ID]?.cursor === world.ledger.at(-1)!.cursor);
    await Bun.sleep(200);
    expect(of(fake.requests, "conversation.append").length).toBe(2);
    expect(third.store.read().agents[AGENT_ID]!.frontier.t1).toBe(3);
  });
});
