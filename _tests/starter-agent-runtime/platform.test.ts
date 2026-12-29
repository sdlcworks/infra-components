import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { jwtSubject, PlatformClient, ROUTES, type DeliveryFrame } from "../../organization-integrations/starter-agent-runtime/conductor/platform";
import { AppendAnswer, ClaimAnswer, PendingAnswer, ThreadListAnswer } from "../../organization-integrations/starter-agent-runtime/conductor/wire";
import { accessToken, agentEvent, messageEvent, newWorld, RESOURCE, startFakePlatform } from "./fake-platform";

const EXPECTED_ROUTES = {
  "agent.conduction.pending": { verb: "POST", path: "/agents/conduction/pending" },
  "agent.conduction.claim": { verb: "POST", path: "/agents/conduction/claim" },
  "agent.conduction.attest": { verb: "POST", path: "/agents/conduction/attest" },
  "agent.custody.disclose": { verb: "POST", path: "/agents/custody/disclose" },
  "agent.scope_provision.read": { verb: "POST", path: "/agents/scope-provision/read" },
  "notification.filter_declare": { verb: "POST", path: "/notifications/filters/declare" },
  "notification.attach": { verb: "POST", path: "/notifications/attachments/attach" },
  "notification.deliver": { verb: "POST", path: "/notifications/deliver" },
  "conversation.list": { verb: "GET", path: "/projects/:project_name/conversations" },
  "conversation.read": { verb: "GET", path: "/projects/:project_name/conversations/:thread_id/read" },
  "conversation.history": { verb: "GET", path: "/projects/:project_name/conversations/:thread_id/history" },
  "conversation.append": { verb: "POST", path: "/projects/:project_name/conversations/:thread_id/messages" },
};

type Captured = { url: string; init?: RequestInit };
function capturing(respond: (call: Captured) => Response | Promise<Response>) {
  const calls: Captured[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { calls, fetcher };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

let stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
});

async function collect(frames: AsyncGenerator<DeliveryFrame>): Promise<DeliveryFrame[]> {
  const out: DeliveryFrame[] = [];
  for await (const frame of frames) out.push(frame);
  return out;
}

describe("platform client", () => {
  test("conversation.list places project in the path and the resume cursor in the query", async () => {
    const { calls, fetcher } = capturing(() => json({ threads: [{ thread_id: "t1", created_at: "2026-12-14T00:00:00Z" }] }));
    const client = new PlatformClient({ address: "http://p", fetch: fetcher });
    const first = await client.invoke("conversation.list", { project_name: "acme" }, "tok", ThreadListAnswer);
    expect(calls[0]!.url).toBe("http://p/projects/acme/conversations");
    expect(calls[0]!.init!.method).toBe("GET");
    expect(first.ok && first.value.threads?.[0]?.thread_id).toBe("t1");
    await client.invoke("conversation.list", { project_name: "acme", after_thread_id: "t9" }, "tok", ThreadListAnswer);
    expect(calls[1]!.url).toBe("http://p/projects/acme/conversations?after_thread_id=t9");
  });

  test("routes are the versionless intent projections", () => {
    expect(ROUTES).toEqual(EXPECTED_ROUTES as typeof ROUTES);
    for (const route of Object.values(ROUTES)) expect(route.path).not.toMatch(/\/v\d+\//);
  });

  test("invoke places body, path and query per verb", async () => {
    const { calls, fetcher } = capturing(() => json({ thread_id: "t1", position: 1 }));
    const client = new PlatformClient({ address: "http://p", fetch: fetcher });
    await client.invoke("conversation.append", { project_name: "acme", thread_id: "t1", body: { content: { a: 1 }, content_structure: "x" } }, "tok", AppendAnswer);
    expect(calls[0]!.url).toBe("http://p/projects/acme/conversations/t1/messages");
    expect(calls[0]!.init!.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({ content: { a: 1 }, content_structure: "x" });
    expect((calls[0]!.init!.headers as Record<string, string>).authorization).toBe("Bearer tok");
    await client.invoke("conversation.read", { project_name: "acme", thread_id: "t1", after_position: 3 }, "tok", z.unknown());
    expect(calls[1]!.url).toBe("http://p/projects/acme/conversations/t1/read?after_position=3");
    expect(calls[1]!.init!.method).toBe("GET");
    expect(calls[1]!.init!.body).toBeUndefined();
    await client.invoke("notification.filter_declare", { name: "f", criteria: { clauses: [] } }, "tok", z.unknown());
    expect(JSON.parse(String(calls[2]!.init!.body))).toEqual({ name: "f", criteria: { clauses: [] } });
  });

  test("invoke maps refusals to named kinds", async () => {
    const answers = [
      json({ message: "no", detail: { kind: "agent_not_claimable" } }, 409),
      json({ message: "ended", detail: { kind: "identity_grant_ended" } }, 401),
    ];
    const { fetcher } = capturing(() => answers.shift() ?? Promise.reject(new Error("network down")));
    const client = new PlatformClient({ address: "http://p", fetch: fetcher });
    const claim = await client.invoke("agent.conduction.claim", { body: { runtime: "r" } }, "t", ClaimAnswer);
    expect(claim).toEqual({ ok: false, refusal: { kind: "agent_not_claimable", message: "no", status: 409 } });
    const grant = await client.invoke("agent.conduction.claim", { body: { runtime: "r" } }, "t", ClaimAnswer);
    expect(!grant.ok && grant.refusal.kind).toBe("identity_grant_ended");
    const network = await client.invoke("agent.conduction.claim", { body: { runtime: "r" } }, "t", ClaimAnswer);
    expect(!network.ok && network.refusal.kind).toBe("transport-fault");
  });

  test("invoke unwraps the {message, data} envelope", async () => {
    const { fetcher } = capturing(() => json({ message: "ok", data: { claimed: false } }));
    const client = new PlatformClient({ address: "http://p", fetch: fetcher });
    expect(await client.invoke("agent.conduction.claim", { body: {} }, "t", ClaimAnswer)).toEqual({ ok: true, value: { claimed: false } });
  });

  test("the envelope is recognised by what it must have, whatever else it carries", async () => {
    for (const extra of [{}, { interaction_id: "x" }, { interaction_id: "x", later: { any: 1 } }]) {
      const { fetcher } = capturing(() => json({ message: "Success.", data: { demands: [] }, ...extra }));
      const client = new PlatformClient({ address: "http://p", fetch: fetcher });
      expect(await client.invoke("agent.conduction.pending", { body: {} }, "t", PendingAnswer)).toEqual({ ok: true, value: { demands: [] } });
    }
  });

  test("a bare answer carrying an interaction identity is read as itself", async () => {
    const { fetcher } = capturing(() => json({ demands: [], interaction_id: "x" }));
    const answer = await new PlatformClient({ address: "http://p", fetch: fetcher }).invoke("agent.conduction.pending", { body: {} }, "t", PendingAnswer);
    expect(answer.ok && answer.value.demands).toEqual([]);
  });

  test("redeem posts the refresh grant with resource and rotates", async () => {
    const world = newWorld();
    const fake = startFakePlatform(world);
    stops.push(fake.stop);
    const client = new PlatformClient({ address: fake.address });
    const first = await client.redeem(world.standingSeed.refresh_token, world.standingSeed.client_id, RESOURCE);
    expect(first.ok).toBe(true);
    expect(fake.requests[0]!.body).toEqual({
      grant_type: "refresh_token",
      refresh_token: world.standingSeed.refresh_token,
      client_id: world.standingSeed.client_id,
      resource: RESOURCE,
    });
    expect(first.ok && first.value.refresh_token).not.toBe(world.standingSeed.refresh_token);
    const second = await client.redeem(world.standingSeed.refresh_token, world.standingSeed.client_id, RESOURCE);
    expect(!second.ok && second.refusal.kind).toBe("invalid_grant");
  });

  test("discoverResource reads the protected-resource document", async () => {
    const fake = startFakePlatform(newWorld());
    stops.push(fake.stop);
    expect(await new PlatformClient({ address: fake.address }).discoverResource()).toBe(RESOURCE);
  });

  test("deliver yields event, standing and ended frames in order and passes cursor/within", async () => {
    const world = newWorld();
    world.ledger.push(agentEvent("c0", "lifecycle"), messageEvent("c1", "t1", 1, "person-1"), agentEvent("c2", "conclusion-demanded"));
    const fake = startFakePlatform(world);
    stops.push(fake.stop);
    const client = new PlatformClient({ address: fake.address });
    const token = (await client.redeem(world.standingSeed.refresh_token, world.standingSeed.client_id, RESOURCE));
    const bearer = token.ok ? token.value.access_token : "";
    const frames = await collect(client.deliver({ cursor: "c0", within: { seconds: 1 } }, bearer, new AbortController().signal));
    const events = frames.filter((frame) => frame.type === "event");
    expect(events.map((frame) => frame.type === "event" && frame.delivered.cursor)).toEqual(["c1", "c2"]);
    expect(events.map((frame) => frame.type === "event" && frame.delivered.event.EventTypeRef.Name)).toEqual(["message-accepted", "conclusion-demanded"]);
    expect(frames.some((frame) => frame.type === "standing")).toBe(true);
    expect(frames[frames.length - 1]).toEqual({ type: "ended" });
    expect(frames.findIndex((frame) => frame.type === "event")).toBeLessThan(frames.findIndex((frame) => frame.type === "standing"));
    expect(fake.requests.find((request) => request.intent === "notification.deliver")!.body).toEqual({ cursor: "c0", within: { seconds: 1 } });
  });

  test("deliver surfaces stream error and pre-stream refusal", async () => {
    const world = newWorld();
    world.streamError = { kind: "identity_lineage_revoked", message: "revoked" };
    const fake = startFakePlatform(world);
    stops.push(fake.stop);
    const client = new PlatformClient({ address: fake.address });
    const token = await client.redeem(world.standingSeed.refresh_token, world.standingSeed.client_id, RESOURCE);
    const bearer = token.ok ? token.value.access_token : "";
    const revoked = await collect(client.deliver({ within: { seconds: 1 } }, bearer, new AbortController().signal));
    expect(revoked[revoked.length - 1]).toMatchObject({ type: "refused", refusal: { kind: "identity_lineage_revoked" } });
    const invalid = await collect(client.deliver({ cursor: "nope", within: { seconds: 1 } }, bearer, new AbortController().signal));
    expect(invalid).toEqual([{ type: "refused", refusal: { kind: "notification_cursor_invalid", message: "notification_cursor_invalid", status: 400 } }]);
  });

  test("jwtSubject reads sub", () => {
    expect(jwtSubject(accessToken("hid-1", 60))).toBe("hid-1");
  });
});

const stream = (blocks: string[], close: boolean) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const block of blocks) controller.enqueue(new TextEncoder().encode(block));
    if (close) controller.close();
  },
});
const sse = (blocks: string[], close: boolean) =>
  new Response(stream(blocks, close), { status: 200, headers: { "content-type": "text/event-stream" } });

describe("carriage transport", () => {
  test("relayFrame posts the project and the frame verbatim and reads 204 as accepted", async () => {
    const { calls, fetcher } = capturing(() => new Response(null, { status: 204 }));
    const client = new PlatformClient({ address: "http://p", fetch: fetcher });
    const answer = await client.relayFrame("acme", { type: "ack", thread_id: "t", position: 3 }, "tok");
    expect(calls[0]!.url).toBe("http://p/realtime/observe/frames");
    expect(calls[0]!.init!.method).toBe("POST");
    expect((calls[0]!.init!.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({ project_name: "acme", frame: { type: "ack", thread_id: "t", position: 3 } });
    expect(answer).toEqual({ ok: true, value: undefined });
  });

  test("relayFrame names the platform's refusal", async () => {
    const { fetcher } = capturing(() => json({ detail: { kind: "subscription_not_standing", message: "There is no standing subscription to this thread." } }, 409));
    const client = new PlatformClient({ address: "http://p", fetch: fetcher });
    const answer = await client.relayFrame("acme", { type: "ack", thread_id: "t", position: 3 }, "tok");
    expect(answer.ok).toBe(false);
    if (answer.ok) return;
    expect(answer.refusal.kind).toBe("subscription_not_standing");
    expect(answer.refusal.status).toBe(409);
  });

  test("establishStanding stops at the result frame of a stream that stays open", async () => {
    const { calls, fetcher } = capturing(() => sse(['data: {"type":"result","thread_id":"t"}\n\n'], false));
    const client = new PlatformClient({ address: "http://p", fetch: fetcher });
    const answer = await Promise.race([
      client.establishStanding("acme", "t", 4, "tok"),
      Bun.sleep(1000).then(() => "timeout" as const),
    ]);
    expect(answer).toEqual({ ok: true, value: undefined });
    expect(calls[0]!.url.endsWith("/realtime/observe")).toBe(true);
    expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({ project_name: "acme", thread_id: "t", after_position: 4 });
    expect(calls[0]!.init!.signal!.aborted).toBe(true);
  });

  test("establishStanding names a rejection frame's kind", async () => {
    const { fetcher } = capturing(() => sse(['data: {"type":"rejection","thread_id":"t","detail":{"kind":"conversation_principal_not_participant","message":"m"}}\n\n'], false));
    const client = new PlatformClient({ address: "http://p", fetch: fetcher });
    const answer = await client.establishStanding("acme", "t", 4, "tok");
    expect(!answer.ok && answer.refusal.kind).toBe("conversation_principal_not_participant");
  });

  test("establishStanding without a result is a transport fault", async () => {
    const { fetcher } = capturing(() => sse(['data: {"type":"standing","thread_id":"t"}\n\n'], true));
    const client = new PlatformClient({ address: "http://p", fetch: fetcher });
    const answer = await client.establishStanding("acme", "t", 4, "tok");
    expect(!answer.ok && answer.refusal.kind).toBe("transport-fault");
  });
});
