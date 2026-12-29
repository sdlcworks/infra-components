import { afterEach, describe, expect, test } from "bun:test";
import { resolveCapacity } from "../../organization-integrations/starter-agent-runtime/catalogue";
import { addressedAbove, answeredFrontier, composeTurn, replyMessageId } from "../../organization-integrations/starter-agent-runtime/conductor/context";
import { judgeEvent, judgeParticipation, typeKey } from "../../organization-integrations/starter-agent-runtime/conductor/telling";
import { EventRecord, MessageView, ThreadProjection } from "../../organization-integrations/starter-agent-runtime/conductor/wire";
import { AGENT_ID, agentEvent, appendMessage, consoleMessage, HELD_IDENTITY_ID, envelopeFor, messageEvent, newWorld, PROJECT_ID, startFakePlatform } from "./fake-platform";
import { interiorFile, of, runConductor, until } from "./harness";

const capacity = (() => {
  const resolved = resolveCapacity({});
  if (!resolved.ok) throw new Error("capacity");
  return resolved.capacity;
})();
const admittedAt = "2026-12-12T10:00:00.000Z";
const agent = (frontier: Record<string, number> = {}) => ({
  agent_id: AGENT_ID, project_id: PROJECT_ID, held_identity_id: HELD_IDENTITY_ID, admitted_at: admittedAt, frontier,
});
const record = (entry: { event: unknown }) => EventRecord.parse(entry.event);
const views = (messages: unknown[]) => messages.map((message) => MessageView.parse(message));

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

describe("telling judgment and context", () => {
  test("typeKey follows the dispatch-name rule", () => {
    expect(typeKey({ scope: { Kind: "", ID: "" }, Namespace: "conversation", Name: "message-accepted" })).toBe("conversation.message-accepted");
    expect(typeKey({ scope: { Kind: "", ID: "" }, Namespace: "x", Name: "x" })).toBe("x");
  });

  test("events before admitted_at are never tellings", () => {
    const before = record(messageEvent("c", "t1", 1, "person-1", "2026-12-12T09:59:59.000Z"));
    expect(judgeEvent(before, agent())).toEqual({ kind: "ignore", reason: "before-admission" });
    const equal = record(messageEvent("c", "t1", 1, "person-1", admittedAt));
    expect(judgeEvent(equal, agent())).toEqual({ kind: "telling", threadId: "t1", position: 1, authorId: "person-1" });
  });

  test("self-authored and foreign-project are ignored", () => {
    expect(judgeEvent(record(messageEvent("c", "t1", 2, HELD_IDENTITY_ID, admittedAt)), agent()))
      .toEqual({ kind: "ignore", reason: "self-authored" });
    expect(judgeEvent(record(messageEvent("c", "t1", 2, "person-1", admittedAt, "p2")), agent()))
      .toEqual({ kind: "ignore", reason: "foreign-project" });
  });

  test("frontier is the read frontier, not the reply position", () => {
    const read = views([1, 2, 3].map((position) => consoleMessage("t1", position, "person-1", `m${position}`)));
    const turn = composeTurn("charter", read, HELD_IDENTITY_ID, capacity)!;
    expect(turn.includedFrontier).toBe(3);
    const frontier = { t1: turn.includedFrontier };
    expect(judgeEvent(record(messageEvent("c", "t1", 4, "person-1", admittedAt)), agent(frontier)).kind).toBe("telling");
    expect(judgeEvent(record(messageEvent("c", "t1", 5, HELD_IDENTITY_ID, admittedAt)), agent(frontier)))
      .toEqual({ kind: "ignore", reason: "self-authored" });
    expect(judgeEvent(record(messageEvent("c", "t1", 3, "person-1", admittedAt)), agent(frontier)))
      .toEqual({ kind: "ignore", reason: "already-included" });
  });

  test("directives are recognized only for this agent", () => {
    expect(judgeEvent(record(agentEvent("c", "conclusion-demanded", "a1")), agent()))
      .toEqual({ kind: "directive", directive: "conclusion-demanded" });
    expect(judgeEvent(record(agentEvent("c", "conclusion-demanded", "a2")), agent()))
      .toEqual({ kind: "ignore", reason: "foreign-agent" });
  });

  test("composeTurn maps roles, windows, merges and drops leading assistant", () => {
    const messages = views([
      consoleMessage("t1", 1, HELD_IDENTITY_ID, "hello from me", "assistant"),
      consoleMessage("t1", 2, "person-1", "first"),
      { ...consoleMessage("t1", 3, "person-1", "ignored"), content_structure: "text/plain" },
      consoleMessage("t1", 4, "person-2", "second"),
      consoleMessage("t1", 5, HELD_IDENTITY_ID, "answer", "assistant"),
      consoleMessage("t1", 6, "person-1", "third"),
    ]);
    const turn = composeTurn("charter", messages, HELD_IDENTITY_ID, capacity)!;
    expect(turn.system).toBe("charter");
    expect(turn.messages).toEqual([
      { role: "user", text: "first\n\nsecond" },
      { role: "assistant", text: "answer" },
      { role: "user", text: "third" },
    ]);
    expect(turn.includedFrontier).toBe(6);
    const windowed = composeTurn("charter", messages, HELD_IDENTITY_ID, { ...capacity, history_window_messages: 2 })!;
    expect(windowed.messages).toEqual([{ role: "user", text: "third" }]);
    expect(composeTurn("charter", views([consoleMessage("t1", 1, HELD_IDENTITY_ID, "x", "assistant")]), HELD_IDENTITY_ID, capacity)).toBeNull();
  });

  test("only a person's console message above the frontier addresses the agent", () => {
    const answeredThread = views([
      consoleMessage("t1", 1, "person-1", "ping"),
      consoleMessage("t1", 2, HELD_IDENTITY_ID, "pong", "assistant"),
      { ...consoleMessage("t1", 3, "person-1", "trace"), content_structure: "application/vnd.example.trace+json" },
      consoleMessage("t1", 4, "other-agent", "echo", "assistant"),
    ]);
    expect(addressedAbove(answeredThread, HELD_IDENTITY_ID, 1)).toBe(false);
    expect(composeTurn("charter", answeredThread, HELD_IDENTITY_ID, capacity, 1)).toBeNull();
    const asked = [...answeredThread, ...views([consoleMessage("t1", 5, "person-1", "again")])];
    expect(addressedAbove(asked, HELD_IDENTITY_ID, 4)).toBe(true);
    expect(composeTurn("charter", asked, HELD_IDENTITY_ID, capacity, 4)!.messages).toEqual([
      { role: "user", text: "ping" },
      { role: "assistant", text: "pong\n\necho" },
      { role: "user", text: "again" },
    ]);
  });

  test("any agent's reply answers what it read, and names how far it read", () => {
    const naming = (position: number, frontier: number) => {
      const reply = consoleMessage("t1", position, "old-agent", "answer", "assistant");
      return { ...reply, content: { ...(reply.content as object), local_message_id: replyMessageId("a0", "t1", frontier) } };
    };
    const asked = [consoleMessage("t1", 1, "person-1", "first"), consoleMessage("t1", 2, "person-1", "second")];
    expect(answeredFrontier(views(asked))).toBe(0);
    expect(answeredFrontier(views([...asked, naming(3, 1)]))).toBe(1);
    expect(answeredFrontier(views([...asked, naming(3, 2)]))).toBe(2);
    expect(answeredFrontier(views([...asked, consoleMessage("t1", 3, "old-agent", "unnamed", "assistant")]))).toBe(3);
  });

  test("a message that arrived while answering is the turn's last word", () => {
    const messages = views([
      consoleMessage("t1", 1, "person-1", "first"),
      consoleMessage("t1", 2, "person-1", "second"),
      consoleMessage("t1", 3, HELD_IDENTITY_ID, "answer to first", "assistant"),
    ]);
    const turn = composeTurn("charter", messages, HELD_IDENTITY_ID, capacity, 1)!;
    expect(turn.messages).toEqual([
      { role: "user", text: "first" },
      { role: "assistant", text: "answer to first" },
      { role: "user", text: "second" },
    ]);
    expect(turn.includedFrontier).toBe(2);
  });

  test("a history the read left out is paged in whole, up to the window", async () => {
    const world = newWorld();
    world.readsWithoutMessages = true;
    world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, { configuration: { history_window_messages: 300 } }));
    for (let i = 1; i <= 249; i++) world.threads.get("t1")!.messages.push({ ...consoleMessage("t1", i, "person-1", `said-${i}.`), position: i });
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "said-250."));
    await until(() => running.harness.tellings.length === 1);
    expect(of(fake.requests, "conversation.history").map(({ query }) => query.before_position)).toEqual(["251", "51"]);
    for (const position of [1, 50, 51, 250]) expect(running.harness.tellings[0]!.telling.text).toContain(`said-${position}.`);
  });

  test("participation is checked at reading", () => {
    const thread = ThreadProjection.parse({ thread: { thread_id: "t1", project_id: PROJECT_ID, participant_agent_ids: ["person-1"], frontier: 0 } });
    expect(judgeParticipation(thread, HELD_IDENTITY_ID)).toBe(false);
  });

  test("a thread the agent does not stand in is read once, not at every message", async () => {
    const world = newWorld();
    world.threads.set("t2", { thread_id: "t2", project_id: PROJECT_ID, participant_agent_ids: ["person-1"], messages: [] });
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const running = await runConductor(fake.address, world, await interiorFile());
    cleanups.push(running.stop);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t2", consoleMessage("t2", 0, "person-1", "one"));
    appendMessage(world, "t2", consoleMessage("t2", 0, "person-1", "two"));
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "mine"));
    await until(() => of(fake.requests, "conversation.append").length === 1);
    expect(of(fake.requests, "conversation.read").filter((r) => r.path.includes("/conversations/t2/")).length).toBe(1);
    expect(of(fake.requests, "conversation.append")[0]!.path).toContain("/conversations/t1/");
  });

  test("delivery resumes from the held cursor", async () => {
    const world = newWorld();
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const file = await interiorFile();
    const first = await runConductor(fake.address, world, file);
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", "hi"));
    await until(() => of(fake.requests, "conversation.append").length === 1);
    await until(() => first.store.read().agents[AGENT_ID]?.cursor === world.ledger[world.ledger.length - 1]!.cursor);
    await first.stop();
    const held = first.store.read().agents[AGENT_ID]!.cursor!;
    const before = fake.requests.length;
    const second = await runConductor(fake.address, world, file);
    cleanups.push(second.stop);
    await until(() => of(fake.requests.slice(before), "notification.deliver").length > 0);
    expect(of(fake.requests.slice(before), "notification.deliver")[0]!.body).toEqual({ cursor: held, within: { seconds: 300 } });
    await second.stop();
    await second.store.update((draft) => {
      draft.agents[AGENT_ID]!.cursor = "unknown-cursor";
    });
    await second.store.flush();
    const reconnectFrom = fake.requests.length;
    const third = await runConductor(fake.address, world, file);
    cleanups.push(third.stop);
    await until(() => of(fake.requests.slice(reconnectFrom), "notification.deliver").length >= 2);
    await until(() => third.store.read().agents[AGENT_ID]?.cursor === world.ledger[world.ledger.length - 1]!.cursor);
    const delivers = of(fake.requests.slice(reconnectFrom), "notification.deliver");
    expect((delivers[1]!.body as { cursor?: string }).cursor).toBeUndefined();
    expect(of(fake.requests, "conversation.append").length).toBe(1);
  });
});
