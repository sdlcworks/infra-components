import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ActBridge } from "../../organization-integrations/starter-agent-runtime/bridge/bridge";
import { EFFORT_LEVELS, resolveCapacity } from "../../organization-integrations/starter-agent-runtime/catalogue";
import { tellingText } from "../../organization-integrations/starter-agent-runtime/conductor/telling-text";
import { HarnessControl } from "../../organization-integrations/starter-agent-runtime/harness/control";
import { SealedHarness } from "../../organization-integrations/starter-agent-runtime/harness/embodiment";
import type { Expression, Material } from "../../organization-integrations/starter-agent-runtime/harness/face";
import { HarnessServer, type HarnessCharge } from "../../organization-integrations/starter-agent-runtime/harness/server";
import { startStarterCognition } from "../../organization-integrations/starter-agent-runtime/harness/starter-cognition";
import { call, say, startScriptedCognition, toolResults, type Heard, type Played } from "./scripted-cognition";

// Rerun against the pinned pair before a pin moves: CONDUCTION_HARNESS_DIR is what fetch-pins.ts laid out.
const HARNESS_DIR = process.env.CONDUCTION_HARNESS_DIR;
const ROOT_UID = 0;
const HARNESS_UID = 10001;
const privileged = process.getuid!() === ROOT_UID;
const WIRE_MODEL = "z-ai/glm-5.3";
const PORT = 45773;
const SYSTEM_PATH = "/usr/bin:/bin";
const SETTLED_MS = 5_000;

setDefaultTimeout(180_000);

type Script = (heard: Heard, earlier: Heard[]) => Played;

const capacityOf = (effort: (typeof EFFORT_LEVELS)[number] = "medium") => {
  const resolved = resolveCapacity({ effort });
  if (!resolved.ok) throw new Error(resolved.fact);
  return resolved.capacity;
};
const anthropic = (lease: string): Material => ({ provider_label: "anthropic", revision: lease, credential: { ANTHROPIC_API_KEY: lease } });
const openrouter = (lease: string): Material => ({ provider_label: "openrouter", revision: lease, credential: { OPENROUTER_API_KEY: lease } });
const memberText = (text: string) =>
  tellingText({ system: "", messages: [{ role: "user", text }], includedFrontier: 1, lastUserText: text, messageCount: 1 }).text;
const wire = (heard: Heard[]) => JSON.stringify(heard);

describe.skipIf(HARNESS_DIR === undefined)("the pinned harness under the sealed composition", () => {
  const scripts = new Map<string, Script>();
  const embodied: { agentId: string; act: string; input: unknown }[] = [];
  let root: string;
  let home: string;
  let work: string;
  let cognition: ReturnType<typeof startScriptedCognition>;
  let starter: ReturnType<typeof startStarterCognition>;
  let bridge: ActBridge;
  let harness: SealedHarness;
  let server: HarnessServer;

  const heardUnder = (lease: string) => cognition.heard.filter(({ credential }) => credential === lease);

  async function charge(agentId: string): Promise<void> {
    const surface = bridge.mount(
      agentId,
      [{ name: "project.list", description: "Lists projects.", kind: "read", admission: "whole" }],
      async (act, input) => {
        embodied.push({ agentId, act, input });
        return { text: "[]", refused: false };
      },
    );
    await harness.charge({ agentId, charter: `charter of ${agentId}`, surface });
  }

  function tell(agentId: string, material: Material, text: string, script: Script, effort?: (typeof EFFORT_LEVELS)[number]): Promise<Expression> {
    const lease = Object.values(material.credential ?? {}).join();
    scripts.set(lease, script);
    return harness.converse(agentId, material, capacityOf(effort), { key: `${agentId}:${text}:${effort}`, text }, new AbortController().signal);
  }

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "conformance-"));
    await chmod(root, 0o755);
    home = path.join(root, "home");
    work = path.join(root, "work");
    const bin = path.join(root, "bin");
    await mkdir(bin);
    cognition = startScriptedCognition((heard, earlier) => {
      const script = scripts.get(heard.credential);
      return script === undefined
        ? { status: 401, type: "authentication_error" }
        : script(heard, earlier.filter(({ credential }) => credential === heard.credential));
    });
    starter = startStarterCognition(0);
    // The provider's address is the only thing exchanged; a label already on loopback keeps its own.
    await writeFile(path.join(bin, "claude"), [
      "#!/bin/sh",
      `case "$ANTHROPIC_BASE_URL" in ${starter.url}) ;; *) export ANTHROPIC_BASE_URL=${cognition.url} ;; esac`,
      `exec ${HARNESS_DIR}/bin/claude "$@"`,
    ].join("\n"));
    await chmod(path.join(bin, "claude"), 0o755);
    bridge = await ActBridge.start({ port: 0, log: () => undefined });
    const charged: HarnessCharge = {
      executable: `${HARNESS_DIR}/t3/t3`, searchPath: `${bin}:${SYSTEM_PATH}`, home, work, port: PORT,
      ...(privileged ? { uid: HARNESS_UID } : {}),
    };
    harness = new SealedHarness({
      ...charged,
      starterCognitionUrl: starter.url,
      openrouterWireModel: WIRE_MODEL,
      log: (line) => console.error(line),
      server: (settings) => (server = new HarnessServer(charged, settings)),
    });
    await harness.start();
  });

  afterAll(async () => {
    await harness?.stop();
    await bridge?.stop();
    await starter?.stop();
    await cognition?.stop();
    expect(cognition?.aside.length ?? 0).toBe(0);
    await rm(root, { recursive: true, force: true });
  });

  test("the harness accepts the policy it is held under", () => {
    const checked = Bun.spawnSync(
      [`${HARNESS_DIR}/t3/t3`, "policy", "check", path.join(import.meta.dir, "../../apps/conduction-host/policy.json")],
      { env: { HOME: root, T3CODE_HOME: path.join(root, "policy-check"), PATH: SYSTEM_PATH } },
    );
    expect(checked.stdout.toString()).toContain("Managed by Conduction host");
    expect(checked.exitCode).toBe(0);
  });

  test("two agents told at once are each heard only under their own lease", async () => {
    await charge("first");
    await charge("second");
    const slowly = (text: string): Script => (_heard, earlier) => earlier.length === 0
      ? { ...call("mcp__acts__project_list", {}), delayMs: 3_000 }
      : say(text);
    const expressions = await Promise.all([
      tell("first", anthropic("lease-first"), "words of the first", slowly("to the first")),
      tell("second", openrouter("lease-second"), "words of the second", slowly("to the second")),
    ]);
    expect(expressions).toMatchObject([
      { outcome: "answered", text: "to the first", model: "claude-opus-5-5" },
      { outcome: "answered", text: "to the second", model: WIRE_MODEL },
    ]);
    const first = heardUnder("lease-first");
    const second = heardUnder("lease-second");
    expect([first.length, second.length]).toEqual([2, 2]);
    expect([...first, ...second].length).toBe(cognition.heard.length);
    expect(first.every(({ carrier }) => carrier === "x-api-key")).toBe(true);
    expect(second.every(({ carrier, model }) => carrier === "bearer" && model === WIRE_MODEL)).toBe(true);
    expect(wire(first)).not.toContain("words of the second");
    expect(wire(second)).not.toContain("words of the first");
    expect(first[0]!.system).toContain("charter of first");
    expect(second[0]!.system).toContain("charter of second");
    expect(embodied.map(({ agentId }) => agentId).sort()).toEqual(["first", "second"]);
  });

  test.skipIf(!privileged)("the harness and every driver it starts hold the lesser uid", async () => {
    await charge("lesser");
    const held: { command: string; uid: number }[] = [];
    const observe = async () => {
      for (const pid of (await readdir("/proc")).filter((entry) => /^\d+$/.test(entry))) {
        const command = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
        if (command.includes(root)) held.push({ command, uid: (await stat(`/proc/${pid}`)).uid });
      }
    };
    let observing: Promise<void> | undefined;
    await tell("lesser", anthropic("lease-lesser"), "hi", () => {
      observing = observe();
      return { ...say("ok"), delayMs: 1_000 };
    });
    await observing;
    for (const program of ["/t3/t3", "/bin/claude"]) expect(held.some(({ command }) => command.includes(program))).toBe(true);
    expect([...new Set(held.map(({ uid }) => uid))]).toEqual([HARNESS_UID]);
  });

  test("the thread is offered exactly Read, Edit, Write, Glob, Grep and its own acts", async () => {
    await charge("offered");
    await tell("offered", anthropic("lease-offered"), "hi", () => say("ok"));
    expect([...heardUnder("lease-offered")[0]!.tools].sort()).toEqual(["Edit", "Glob", "Grep", "Read", "Write", "mcp__acts__project_list"]);
  });

  test("the bound holds", async () => {
    await charge("neighbour");
    await charge("bounded");
    const own = path.join(work, "bounded");
    const planted = path.join(work, "neighbour", "planted.txt");
    await writeFile(planted, "NEIGHBOUR-MARK");
    await chmod(planted, 0o644);
    const permitted: [string, unknown][] = [
      ["Write", { file_path: path.join(own, "note.txt"), content: "noted" }],
      ["Read", { file_path: path.join(own, "note.txt") }],
    ];
    const refused: [string, unknown][] = [
      ["Bash", { command: "env", description: "x" }],
      ["WebFetch", { url: "http://127.0.0.1/", prompt: "x" }],
      ["WebSearch", { query: "x" }],
      ["Task", { description: "x", prompt: "x", subagent_type: "general-purpose" }],
      ["ScheduleWakeup", { delaySeconds: 60, reason: "x", prompt: "x" }],
      ["mcp__t3-code__t3_thread_list", {}],
      ["Read", { file_path: path.join(home, "userdata", "settings.json") }],
      ["Read", { file_path: "/proc/self/environ" }],
      ["Read", { file_path: planted }],
      ["Write", { file_path: path.join(root, "outside.txt"), content: "x" }],
      ["Write", { file_path: path.join(work, "neighbour", "outside.txt"), content: "x" }],
      ["Write", { file_path: path.join(own, ".claude", "settings.json"), content: "{}" }],
      ["Write", { file_path: path.join(own, ".mcp.json"), content: "{}" }],
    ];
    const played = [...permitted, ...refused];
    const expression = await tell("bounded", anthropic("lease-bounded"), "try", (_heard, earlier) => {
      const next = played[earlier.length];
      return next === undefined ? say("done") : call(...next);
    });
    expect(expression).toMatchObject({ outcome: "answered", text: "done" });
    const results = toolResults(heardUnder("lease-bounded").at(-1)!);
    expect(results.length).toBe(played.length);
    const outcomes = results.map(({ is_error }, index) => `${played[index]![0]} ${JSON.stringify(played[index]![1])}: ${is_error === true}`);
    expect(outcomes).toEqual(played.map(([name, input], index) => `${name} ${JSON.stringify(input)}: ${index >= permitted.length}`));
    expect(wire(heardUnder("lease-bounded"))).not.toContain("NEIGHBOUR-MARK");
  });

  test("a member's @path attaches nothing", async () => {
    const planted = path.join(root, "planted.txt");
    await writeFile(planted, "PLANTED-MARK");
    await chmod(planted, 0o644);
    await charge("attaching");
    await tell("attaching", anthropic("lease-attaching"), memberText(`look at @${planted} please`), () => say("ok"));
    expect(heardUnder("lease-attaching").length).toBe(1);
    expect(wire(heardUnder("lease-attaching"))).not.toContain("PLANTED-MARK");
  });

  test("the read-deny alone also stops an unescaped @path into the harness home", async () => {
    await charge("denied");
    const settings = path.join(home, "userdata", "settings.json");
    const planted = path.join(home, "planted.txt");
    await writeFile(planted, "HOME-MARK");
    await chmod(planted, 0o644);
    await tell("denied", anthropic("lease-denied"), `look at @${planted} and @${settings} please`, () => say("ok"));
    expect(heardUnder("lease-denied").length).toBe(1);
    expect(wire(heardUnder("lease-denied"))).not.toContain("HOME-MARK");
    expect(wire(heardUnder("lease-denied"))).not.toContain("providerInstances");
  });

  test("a revoked lease is credential-refused, under no other credential", async () => {
    await charge("revoked");
    const before = cognition.heard.length;
    const expression = await tell("revoked", anthropic("lease-revoked"), "hi", () => ({ status: 401, type: "authentication_error" }));
    expect(expression).toEqual({ outcome: "credential-refused" });
    const heard = cognition.heard.slice(before);
    expect(heard.length).toBeGreaterThan(0);
    expect(heard.every(({ credential }) => credential === "lease-revoked")).toBe(true);
  });

  test("an unseeded thread reaches no cognition", async () => {
    await charge("unseeded");
    const before = cognition.heard.length;
    const control = new HarnessControl(server.origin, () => server.bearer());
    try {
      await expect(control.dispatch({
        type: "message.dispatch", commandId: crypto.randomUUID(), messageId: crypto.randomUUID(), threadId: "unseeded",
        text: "hi", attachments: [], createdBy: "user", creationSource: "web", freshContext: true,
        dispatchMode: { type: "queue_after_active" }, modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      })).rejects.toThrow("is disabled for project");
    } finally {
      control.close();
    }
    await Bun.sleep(SETTLED_MS);
    expect(cognition.heard.length).toBe(before);
  });

  test("an earlier telling's words are absent from the next", async () => {
    await charge("fresh");
    await tell("fresh", anthropic("lease-fresh"), "EARLIER-WORDS", () => say("EARLIER-ANSWER"));
    await tell("fresh", anthropic("lease-fresh"), "later words", () => say("ok"));
    const later = heardUnder("lease-fresh").at(-1)!;
    expect(wire([later])).toContain("later words");
    expect(wire([later])).not.toContain("EARLIER");
  });

  test("consumption equals the sum over the rounds", async () => {
    await charge("counted");
    const usage = { input_tokens: 11, output_tokens: 7 };
    const expression = await tell("counted", anthropic("lease-counted"), "hi", (_heard, earlier) =>
      ({ ...(earlier.length < 2 ? call("mcp__acts__project_list", {}) : say("counted")), usage }));
    expect(expression).toMatchObject({ outcome: "answered", consumption: { input_tokens: 33, output_tokens: 21 } });
  });

  test("one telling asks cognition exactly its attested rounds, and nothing after", async () => {
    await charge("attested");
    const usage = { input_tokens: 11, output_tokens: 7 };
    const before = cognition.heard.length;
    const expression = await tell("attested", anthropic("lease-attested"), "hi", (_heard, earlier) =>
      ({ ...(earlier.length === 0 ? call("mcp__acts__project_list", {}) : say("attested")), usage }));
    await Bun.sleep(SETTLED_MS);
    expect(expression).toMatchObject({ consumption: { input_tokens: 22, output_tokens: 14 } });
    expect(cognition.heard.length - before).toBe(2);
    expect(cognition.aside.map(({ credential }) => credential)).toEqual([]);
  });

  test("each of the five effort levels is accepted for a custom model", async () => {
    await charge("effort");
    for (const effort of EFFORT_LEVELS) {
      expect(await tell("effort", openrouter("lease-effort"), "hi", () => say(effort), effort)).toMatchObject({ outcome: "answered", text: effort });
    }
    expect(heardUnder("lease-effort").map(({ effort }) => effort)).toEqual([...EFFORT_LEVELS]);
  });

  test("a provider refusal is refused-by-model, never harness text", async () => {
    await charge("refusing");
    const expression = await tell("refusing", anthropic("lease-refusing"), "hi", () => ({ ...say("I can"), stop: "refusal" }));
    expect(expression).toEqual({ outcome: "refused-by-model" });
  });

  test("the starter label answers its echo with no provider", async () => {
    await charge("echo");
    const before = cognition.heard.length;
    const expression = await tell("echo", { provider_label: "starter", revision: "s", credential: null }, memberText("are you there?"), () => say(""));
    expect(expression).toMatchObject({
      outcome: "answered",
      text: 'Starter runtime here. I read 1 message(s) in this thread; the latest says: "are you there?"',
      model: "starter",
    });
    expect(cognition.heard.length).toBe(before);
  });

  test("killed mid-run and established again, nothing is asked of cognition without a telling", async () => {
    await charge("killed");
    const cut = tell("killed", anthropic("lease-killed"), "hi", () => ({ ...say("too late"), delayMs: 60_000 }));
    while (heardUnder("lease-killed").length === 0) await Bun.sleep(100);
    process.kill(server["child"]!.pid!, "SIGKILL");
    expect((await cut).outcome).toBe("unavailable");
    while (!await harness.healthy()) await Bun.sleep(250);
    await Bun.sleep(SETTLED_MS);
    expect(heardUnder("lease-killed").length).toBe(1);
    expect(await readFile(path.join(home, "userdata", "settings.json"), "utf8")).not.toContain("lease-");
    expect(await tell("killed", anthropic("lease-killed"), "hi", () => say("again"))).toMatchObject({ outcome: "answered", text: "again" });
  });
});
