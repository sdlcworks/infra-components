import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  COGNITION_UNAVAILABLE_NOTICE,
  LEASE_WITHDRAWN_NOTICE,
  MODEL_REFUSAL_NOTICE,
} from "../../organization-integrations/starter-agent-runtime/conductor/conductor";
import type { Expression } from "../../organization-integrations/starter-agent-runtime/harness/face";
import { elect, FakeHarness, type Script } from "./fake-harness";
import { AGENT_ID, appendMessage, consoleMessage, newWorld, RUNTIME, startFakePlatform } from "./fake-platform";
import { attests, interiorFile, of, runConductor, until } from "./harness";

let cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

const answered = (text: string): Expression => ({ outcome: "answered", text, model: "m" });
const scripted = (...answers: Expression[]): Script => {
  const remaining = [...answers];
  return () => remaining.shift()!;
};

async function leasedWorld(script: Script, configure: (world: ReturnType<typeof newWorld>) => void = () => undefined) {
  const world = newWorld();
  world.disclosure = { provider_label: "anthropic", revision: "rev-1", material: { ANTHROPIC_API_KEY: "secret-material-1" }, withdrawn: false };
  configure(world);
  const fake = startFakePlatform(world);
  cleanups.push(fake.stop);
  const file = await interiorFile();
  const harness = new FakeHarness(script);
  const running = await runConductor(fake.address, world, file, { harness });
  cleanups.push(running.stop);
  await until(() => of(fake.requests, "notification.deliver").length > 0);
  const ask = (text: string) => appendMessage(world, "t1", consoleMessage("t1", 0, "person-1", text));
  const replies = () => of(fake.requests, "conversation.append").map((request) => (request.body as { content: { text: string; model: string } }).content);
  return { world, fake, file, harness, running, ask, replies };
}

describe("custody", () => {
  test("disclose is act-scoped under the standing credential", async () => {
    const { world, fake, ask, replies } = await leasedWorld(scripted(answered("a")));
    ask("hi");
    await until(() => replies().length === 1);
    const disclose = of(fake.requests, "agent.custody.disclose")[0]!;
    expect(disclose.body).toEqual({ runtime: RUNTIME, agent_id: AGENT_ID });
    expect(world.accessChains.get(disclose.bearer!)).toBe("standing");
  });

  test("each telling is spoken under a fresh disclosure", async () => {
    const { world, fake, harness, ask, replies } = await leasedWorld(scripted(answered("one"), answered("two")));
    ask("first");
    await until(() => replies().length === 1);
    world.disclosure.revision = "rev-2";
    world.disclosure.material = { ANTHROPIC_API_KEY: "secret-material-2" };
    ask("second");
    await until(() => replies().length === 2);
    expect(of(fake.requests, "agent.custody.disclose").length).toBe(2);
    expect(harness.tellings.map((told) => told.material.revision)).toEqual(["rev-1", "rev-2"]);
    expect(harness.tellings[1]!.material.credential).toEqual({ ANTHROPIC_API_KEY: "secret-material-2" });
  });

  test("a refused credential is redisclosed once and retold", async () => {
    const { fake, harness, ask, replies } = await leasedWorld(scripted({ outcome: "credential-refused" }, answered("after rotation")));
    ask("hi");
    await until(() => replies().length === 1);
    expect(replies().map((reply) => reply.text)).toEqual(["after rotation"]);
    expect(of(fake.requests, "agent.custody.disclose").length).toBe(2);
    expect(harness.tellings.length).toBe(2);
  });

  test("two refusals conclude with the unavailable notice", async () => {
    const { harness, ask, replies } = await leasedWorld(() => ({ outcome: "credential-refused" }));
    ask("hi");
    await until(() => replies().length === 1);
    expect(replies()[0]!.text).toBe(COGNITION_UNAVAILABLE_NOTICE);
    expect(harness.tellings.length).toBe(2);
  });

  test("a credential refused after an embodied act is not retold", async () => {
    const { harness, running, ask, replies } = await leasedWorld(async ({ agentId }) => {
      await elect(harness.charges.find((charge) => charge.agentId === agentId)!.surface, "conversation_read", { project_name: "p", thread_id: "t1" });
      return { outcome: "credential-refused" };
    });
    ask("hi");
    await until(() => replies().length === 1);
    expect(replies()[0]!.text).toBe(COGNITION_UNAVAILABLE_NOTICE);
    expect(harness.tellings.length).toBe(1);
    expect(running.logs.some((line) => /^agent a1 telling concluded outcome=credential-refused model=notice ms=\d+$/.test(line))).toBe(true);
  });

  test("a withdrawn lease is answered without a telling", async () => {
    const { harness, ask, replies } = await leasedWorld(scripted(), (world) => {
      world.disclosure.withdrawn = true;
    });
    ask("hi");
    await until(() => replies().length === 1);
    expect(replies()[0]!.text).toBe(LEASE_WITHDRAWN_NOTICE);
    expect(harness.tellings).toEqual([]);
  });

  test("an unsupported label faults with cognition-provider-unsupported:<label>", async () => {
    const { fake, harness, ask, replies } = await leasedWorld(scripted(), (world) => {
      world.disclosure.provider_label = "nope";
    });
    ask("hi");
    await until(() => attests(fake.requests, "faulted").length === 1);
    expect((attests(fake.requests, "faulted")[0]!.body as { fact: string }).fact).toBe("cognition-provider-unsupported:nope");
    expect(harness.tellings).toEqual([]);
    expect(harness.retired).toEqual([AGENT_ID]);
    expect(replies()).toEqual([]);
  });

  test("a model's refusal and an unavailable provider are answered with their notices", async () => {
    const { running, ask, replies } = await leasedWorld(scripted(
      { outcome: "refused-by-model" },
      { outcome: "unavailable", detail: "x".repeat(1_000) },
    ));
    ask("one");
    await until(() => replies().length === 1);
    ask("two");
    await until(() => replies().length === 2);
    expect(replies().map((reply) => reply.text)).toEqual([MODEL_REFUSAL_NOTICE, COGNITION_UNAVAILABLE_NOTICE]);
    expect(replies().map((reply) => reply.model)).toEqual(["notice", "notice"]);
    const detail = running.logs.find((line) => line.includes("cognition unavailable"))!;
    expect(detail).toContain("x".repeat(240));
    expect(detail).not.toContain("x".repeat(241));
  });

  test("material never reaches the interior file or the logs", async () => {
    const { file, running, ask, replies } = await leasedWorld(scripted(answered("answer")));
    ask("hi");
    await until(() => replies().length === 1);
    await running.stop();
    expect(await readFile(file, "utf8")).not.toContain("secret-material");
    expect(running.logs.join("\n")).not.toContain("secret-material");
  });
});
