import { describe, expect, test } from "bun:test";
import { occasionAbove } from "../../organization-integrations/starter-agent-runtime/conductor/context";
import type { Answer } from "../../organization-integrations/starter-agent-runtime/conductor/platform";
import { actHeadline, Presence } from "../../organization-integrations/starter-agent-runtime/conductor/presence";
import type { CarriageFrame, MessageView } from "../../organization-integrations/starter-agent-runtime/conductor/wire";
import { consoleMessage } from "./fake-platform";

const OK: Answer<void> = { ok: true, value: undefined };
const refused = (kind: string, status = 409): Answer<void> => ({ ok: false, refusal: { kind, message: "", status } });

function recording(answers: Answer<void>[] = [], delayMs = 0) {
  const carrier = {
    frames: [] as CarriageFrame[],
    establishes: [] as [string, number][],
    async relay(frame: CarriageFrame): Promise<Answer<void>> {
      carrier.frames.push(frame);
      if (delayMs > 0) await Bun.sleep(delayMs);
      return answers.shift() ?? OK;
    },
    async establish(threadId: string, afterPosition: number): Promise<Answer<void>> {
      carrier.establishes.push([threadId, afterPosition]);
      return OK;
    },
  };
  return carrier;
}

const engagements = (frames: CarriageFrame[]) => frames.filter((frame) => frame.type === "engagement");

describe("presence", () => {
  test("acknowledges once per advance and never regresses", async () => {
    const carrier = recording();
    const presence = new Presence(carrier);
    presence.acknowledge("t", 3);
    presence.acknowledge("t", 2);
    presence.acknowledge("t", 3);
    await presence.idle();
    expect(carrier.frames).toEqual([{ type: "ack", thread_id: "t", position: 3 }]);
  });

  test("establishes standing once when the platform has none, then repeats the frame", async () => {
    const carrier = recording([refused("subscription_not_standing")]);
    const presence = new Presence(carrier);
    presence.acknowledge("t", 3);
    await presence.idle();
    expect(carrier.establishes).toEqual([["t", 3]]);
    expect(carrier.frames).toEqual([
      { type: "ack", thread_id: "t", position: 3 },
      { type: "ack", thread_id: "t", position: 3 },
    ]);
  });

  test("engagement follows the ack and carries kind, anchor and horizon", async () => {
    const carrier = recording();
    const presence = new Presence(carrier);
    presence.acknowledge("t", 4);
    presence.engage("t", "thinking", { anchor: 4 });
    await presence.idle();
    presence.close();
    expect(carrier.frames).toEqual([
      { type: "ack", thread_id: "t", position: 4 },
      { type: "engagement", thread_id: "t", state: "engaged", kind: "thinking", anchor_position: 4, horizon_ms: 15000 },
    ]);
    expect(Object.keys(carrier.frames[1]!)).not.toContain("headline");
  });

  test("coalesces superseded engagement while one is in flight", async () => {
    const carrier = recording([], 50);
    const presence = new Presence(carrier);
    presence.engage("t", "thinking");
    presence.engage("t", "acting", { headline: "Reading a" });
    presence.engage("t", "acting", { headline: "Reading b" });
    await presence.idle();
    presence.close();
    const sent = engagements(carrier.frames);
    expect(sent.length).toBe(2);
    expect(sent[0]).toMatchObject({ state: "engaged", kind: "thinking" });
    expect(sent[1]).toMatchObject({ state: "engaged", kind: "acting", headline: "Reading b" });
  });

  test("ends only what it engaged", async () => {
    const alone = recording();
    const idle = new Presence(alone);
    idle.end("t");
    await idle.idle();
    expect(alone.frames).toEqual([]);
    const carrier = recording();
    const presence = new Presence(carrier);
    presence.engage("t", "thinking");
    presence.end("t");
    await presence.idle();
    expect(carrier.frames[carrier.frames.length - 1]).toEqual({ type: "engagement", thread_id: "t", state: "ended" });
  });

  test("renews an unchanged engagement after more than half its horizon", async () => {
    const carrier = recording();
    const presence = new Presence(carrier, { horizonMs: 200 });
    presence.engage("t", "thinking");
    await Bun.sleep(160);
    await presence.idle();
    const engaged = engagements(carrier.frames).filter((frame) => frame.state === "engaged");
    expect(engaged.length).toBe(2);
    expect(engaged[0]).toEqual(engaged[1]!);
    presence.end("t");
    await presence.idle();
    const before = engagements(carrier.frames).filter((frame) => frame.state === "engaged").length;
    await Bun.sleep(300);
    expect(engagements(carrier.frames).filter((frame) => frame.state === "engaged").length).toBe(before);
    presence.close();
  });

  test("close stops renewals", async () => {
    const carrier = recording();
    const presence = new Presence(carrier, { horizonMs: 200 });
    presence.engage("t", "thinking");
    await presence.idle();
    presence.close();
    await Bun.sleep(300);
    expect(carrier.frames.length).toBe(1);
  });

  test("a refused frame is dropped and logged once per kind", async () => {
    const carrier = recording([refused("invalid_engagement", 400), refused("invalid_engagement", 400)]);
    const logs: string[] = [];
    const presence = new Presence(carrier, { log: (line) => logs.push(line) });
    presence.engage("t", "thinking");
    await presence.idle();
    presence.engage("t", "acting", { headline: "x" });
    await presence.idle();
    presence.close();
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain("invalid_engagement");
  });
});

describe("actHeadline", () => {
  test("actHeadline names only the step", () => {
    expect(actHeadline({ name: "releases.read", kind: "read" })).toBe("Reading releases");
    expect(actHeadline({ name: "agent.scope_provision.read", kind: "read" })).toBe("Reading agent scope provision");
    expect(actHeadline({ name: "branch.declare", kind: "write" })).toBe("Working on branch");
    const h = actHeadline({ name: "x".repeat(300), kind: "read" });
    expect(Array.from(h).length).toBe(160);
  });
});

describe("occasionAbove", () => {
  test("occasionAbove finds the newest person's word above the answered frontier", () => {
    const messages: MessageView[] = [
      consoleMessage("t", 1, "person-1", "hi"),
      consoleMessage("t", 2, "hid-1", "hello", "assistant"),
      consoleMessage("t", 3, "person-1", "more"),
    ];
    expect(occasionAbove(messages, "hid-1", 1)).toBe(3);
    expect(occasionAbove(messages, "hid-1", 3)).toBeNull();
    const foreign: MessageView = { ...consoleMessage("t", 4, "person-1", "x"), content_structure: "application/other" };
    expect(occasionAbove([...messages, foreign], "hid-1", 3)).toBeNull();
  });
});
