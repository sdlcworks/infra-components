import { afterEach, describe, expect, test } from "bun:test";
import { LEASE_WITHDRAWN_NOTICE } from "../../organization-integrations/starter-agent-runtime/conductor/conductor";
import { CONSOLE_MESSAGE_STRUCTURE } from "../../organization-integrations/starter-agent-runtime/conductor/context";
import { InteriorStore } from "../../organization-integrations/starter-agent-runtime/conductor/interior";
import { FakeHarness, untilAborted } from "./fake-harness";
import {
  AGENT_ID,
  agentEvent,
  appendMessage,
  consoleMessage,
  envelopeFor,
  HELD_IDENTITY_ID,
  newWorld,
  startFakePlatform,
} from "./fake-platform";
import { attests, interiorFile, of, runConductor, until } from "./harness";

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

type AppendBody = { content: Record<string, unknown>; content_structure: string; append_key: string; append_meaning_identity: string };
const appendBody = (request: { body: unknown }) => (request.body as AppendBody);

async function started(configure: (world: ReturnType<typeof newWorld>) => void = () => {}, opts: Parameters<typeof runConductor>[3] = {}) {
  const world = newWorld();
  configure(world);
  const fake = startFakePlatform(world);
  cleanups.push(fake.stop);
  const file = await interiorFile();
  const running = await runConductor(fake.address, world, file, opts);
  cleanups.push(running.stop);
  await until(() => of(fake.requests, "notification.deliver").length > 0);
  return { world, fake, file, running };
}

const ask = (world: ReturnType<typeof newWorld>, text: string) =>
  appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", text));

describe("reply and directives", () => {
  test("reply lands under the agent identity in console structure", async () => {
    const { world, fake } = await started();
    ask(world, "what is up?");
    await until(() => of(fake.requests, "conversation.append").length === 1);
    const append = of(fake.requests, "conversation.append")[0]!;
    expect(append.path).toBe("/projects/acme/conversations/t1/messages");
    expect(world.accessChains.get(append.bearer!)).toBe("embodiment");
    const body = appendBody(append);
    expect(body.content.role).toBe("assistant");
    expect(body.content.schema).toBe(CONSOLE_MESSAGE_STRUCTURE);
    expect(body.content_structure).toBe(CONSOLE_MESSAGE_STRUCTURE);
    expect(body.content.text).toBe('Starter runtime here. I read 1 message(s) in this thread; the latest says: "what is up?"');
    expect(body.content.model).toBe("starter");
    const thread = world.threads.get("t1")!;
    expect(thread.messages[1]!.author_agent_id).toBe(HELD_IDENTITY_ID);
    await Bun.sleep(400);
    expect(of(fake.requests, "conversation.append").length).toBe(1);
  });

  test("answers only where it participates", async () => {
    const { world, fake, running } = await started((world) => {
      world.threads.get("t1")!.participant_agent_ids = ["person-1"];
    });
    ask(world, "anyone?");
    await until(() => running.store.read().agents[AGENT_ID]?.cursor === world.ledger[0]!.cursor);
    expect(of(fake.requests, "agent.custody.disclose").length).toBe(0);
    expect(of(fake.requests, "conversation.append").length).toBe(0);
  });

  test("a replayed telling finds its reply in the thread and is not told again", async () => {
    const world = newWorld();
    const fake = startFakePlatform(world);
    cleanups.push(fake.stop);
    const file = await interiorFile();
    const store = await InteriorStore.open(file, world.standingSeed);
    const update = store.update.bind(store);
    let injected = false;
    store.update = (mutate) => {
      if (!injected && of(fake.requests, "conversation.append").length > 0) {
        injected = true;
        return Promise.reject(new Error("injected-store-failure"));
      }
      return update(mutate);
    };
    const first = await runConductor(fake.address, world, file, { store });
    await until(() => of(fake.requests, "notification.deliver").length > 0);
    ask(world, "hello?");
    await until(() => injected);
    await first.stop();
    const second = await runConductor(fake.address, world, file);
    cleanups.push(second.stop);
    await until(() => second.store.read().agents[AGENT_ID]?.cursor === world.ledger.at(-1)!.cursor);
    expect(second.harness.tellings).toEqual([]);
    expect(of(fake.requests, "conversation.append").length).toBe(1);
    expect(world.threads.get("t1")!.messages.filter((message) => message.author_agent_id === HELD_IDENTITY_ID).length).toBe(1);
  });

  test("lease withdrawal reads as a notice, not silence", async () => {
    const { world, fake } = await started((world) => {
      world.disclosure.withdrawn = true;
      world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, { attest_bound_seconds: 3 }));
    });
    ask(world, "hello?");
    await until(() => of(fake.requests, "conversation.append").length === 1);
    const body = appendBody(of(fake.requests, "conversation.append")[0]!);
    expect(body.content.text).toBe(LEASE_WITHDRAWN_NOTICE);
    expect(body.content.model).toBe("notice");
    const beats = attests(fake.requests, "heartbeat").length;
    await until(() => attests(fake.requests, "heartbeat").length > beats, 3000);
  });

  test("conclusion demand winds down and concludes", async () => {
    const { world, fake, running } = await started((world) => {
      world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, { attest_bound_seconds: 3 }));
    });
    world.ledger.push(agentEvent("c-conclude", "conclusion-demanded"));
    await until(() => attests(fake.requests, "concluded").length === 1);
    expect((attests(fake.requests, "concluded")[0]!.body as Record<string, unknown>).outcome).toEqual({ reason: "conclusion-demanded" });
    await until(() => running.store.read().agents[AGENT_ID] === undefined);
    const beats = attests(fake.requests, "heartbeat").length;
    await Bun.sleep(1500);
    expect(attests(fake.requests, "heartbeat").length).toBe(beats);
  });

  test("revocation is learned by named refusal and obeyed", async () => {
    const { world, fake, running } = await started((world) => {
      world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, { attest_bound_seconds: 3 }));
    });
    world.refusals["agent.conduction.attest"] = [{ status: 409, kind: "agent_terminal" }];
    await until(() => running.store.read().agents[AGENT_ID] === undefined, 3000);
    const count = fake.requests.length;
    await Bun.sleep(1500);
    expect(fake.requests.slice(count).filter((request) => request.intent !== "agent.conduction.pending")).toEqual([]);
  });

  test("authority that dies under a live delivery ends the agent by name, and nothing more is done for it", async () => {
    const { world, fake, running } = await started((world) => {
      world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, { attest_bound_seconds: 3 }));
    }, { pacing: { deliveryBackoffInitialMs: 20 } });
    world.refusals["notification.deliver"] = [{ status: 401, kind: "identity_grant_ended" }];
    world.streamError = { kind: "transport-fault", message: "severed" };
    await until(() => running.store.read().agents[AGENT_ID] === undefined);
    const line = (text: string) => running.logs.filter((entry) => entry.endsWith(`agent ${AGENT_ID} ${text}`)).length;
    expect(line("delivery refused: transport-fault")).toBe(1);
    expect(line("ended: identity_grant_ended")).toBe(1);
    expect(running.harness.retired).toEqual([AGENT_ID]);
    const count = fake.requests.length;
    await Bun.sleep(1500);
    expect(fake.requests.slice(count).filter((request) => request.intent !== "agent.conduction.pending")).toEqual([]);
  });

  test("a renewal the platform refuses as dead ends the agent by name", async () => {
    const { world, fake, running } = await started((world) => {
      world.tokenTtlSeconds = 61;
    }, { pacing: { deliveryBackoffInitialMs: 1_200 } });
    for (const [token, entry] of world.tokens) if (entry.chain === "embodiment") world.tokens.delete(token);
    world.streamError = { kind: "transport-fault", message: "severed" };
    await until(() => running.store.read().agents[AGENT_ID] === undefined);
    expect(running.logs.filter((entry) => entry.endsWith(`agent ${AGENT_ID} ended: embodiment-refused:invalid_grant`)).length).toBe(1);
    expect((attests(fake.requests, "faulted")[0]!.body as Record<string, unknown>).fact).toBe("embodiment-refused:invalid_grant");
    expect(running.harness.retired).toEqual([AGENT_ID]);
  });

  test("custody-withdrawn is passed and the next telling is spoken under a fresh disclosure", async () => {
    const { world, fake } = await started();
    ask(world, "one");
    await until(() => of(fake.requests, "conversation.append").length === 1);
    world.ledger.push(agentEvent("c-withdrawn", "custody-withdrawn"));
    ask(world, "two");
    await until(() => of(fake.requests, "conversation.append").length === 2);
    expect(of(fake.requests, "agent.custody.disclose").length).toBe(2);
  });

  test("revocation stops the thread: converse sees its signal abort, and the agent is retired", async () => {
    let aborted = false;
    const harness = new FakeHarness(async ({ signal }) => {
      const expression = await untilAborted(signal);
      aborted = signal.aborted;
      return expression;
    });
    const { world, fake, running } = await started((world) => {
      world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, { attest_bound_seconds: 3 }));
    }, { harness });
    ask(world, "work on this");
    await until(() => harness.tellings.length === 1);
    world.refusals["agent.conduction.attest"] = [{ status: 409, kind: "agent_terminal" }];
    await until(() => running.store.read().agents[AGENT_ID] === undefined, 3000);
    expect(aborted).toBe(true);
    expect(harness.retired).toEqual([AGENT_ID]);
    expect(of(fake.requests, "conversation.append")).toEqual([]);
  });

  test("conclusion retires the thread before concluded is attested", async () => {
    const harness = new FakeHarness();
    let concludedAtRetirement: number | undefined;
    const { world, fake } = await started(() => {}, { harness });
    const retire = harness.retire.bind(harness);
    harness.retire = async (agentId) => {
      await Bun.sleep(50);
      concludedAtRetirement ??= attests(fake.requests, "concluded").length;
      await retire(agentId);
    };
    world.ledger.push(agentEvent("c-conclude", "conclusion-demanded"));
    await until(() => attests(fake.requests, "concluded").length === 1);
    expect(concludedAtRetirement).toBe(0);
    expect(harness.retired).toEqual([AGENT_ID]);
  });

  test("a stopped expression appends nothing and leaves the frontier unmoved", async () => {
    const harness = new FakeHarness(({ signal }) => untilAborted(signal));
    const { world, fake, running } = await started(() => {}, { harness });
    ask(world, "hello?");
    ask(world, "and more");
    await until(() => harness.tellings.length === 1);
    await running.stop();
    expect(of(fake.requests, "conversation.append")).toEqual([]);
    expect(harness.tellings.length).toBe(1);
    const agent = running.store.read().agents[AGENT_ID]!;
    expect(agent.frontier).toEqual({});
    expect(agent.cursor).toBeUndefined();
    expect(harness.retired).toEqual([]);
  });

  test("consumption rides the next heartbeat", async () => {
    const harness = new FakeHarness(() => ({
      outcome: "answered", text: "answer", model: "claude-opus-5-5", consumption: { input_tokens: 11, output_tokens: 7 },
    }));
    const { world, fake } = await started((world) => {
      world.disclosure = { provider_label: "anthropic", revision: "r1", material: { ANTHROPIC_API_KEY: "k" }, withdrawn: false };
      world.envelopes.set(AGENT_ID, envelopeFor(world.embodimentRefresh, { attest_bound_seconds: 3 }));
    }, { harness });
    ask(world, "count tokens");
    await until(() => of(fake.requests, "conversation.append").length === 1);
    const after = attests(fake.requests, "heartbeat").length;
    await until(() => attests(fake.requests, "heartbeat").length >= after + 2, 4000);
    const [next, following] = attests(fake.requests, "heartbeat").slice(after).map((request) => (request.body as Record<string, unknown>));
    expect(next!.consumption).toEqual({ provider_label: "anthropic", model: "claude-opus-5-5", input_tokens: 11, output_tokens: 7 });
    expect(following!.consumption).toBeUndefined();
  });
});
