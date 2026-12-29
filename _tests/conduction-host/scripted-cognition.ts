// The provider's messages wire on loopback: it logs what each request carried and plays scripted answers.

export type Heard = {
  credential: string;
  carrier: "x-api-key" | "bearer" | "none";
  model: string;
  effort: unknown;
  system: string;
  tools: string[];
  messages: { role: string; content: unknown }[];
};
export type Block = { type: "text"; text: string } | { type: "tool_use"; name: string; input: unknown };
export type Played =
  | { blocks: Block[]; stop?: string; usage?: Record<string, number>; delayMs?: number }
  | { status: number; type: string };

const AUTHORIZATION_PREFIX = "Bearer ";
// The driver guesses a user's next prompt after each answer; that request belongs to no telling.
const SUGGESTION = "[SUGGESTION MODE";

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value ?? "");

export const toolResults = (heard: Heard) =>
  heard.messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
    .filter((block) => block.type === "tool_result") as { tool_use_id: string; content: unknown; is_error?: boolean }[];

type Spoken = Extract<Played, { blocks: Block[] }>;

export const say = (text: string): Spoken => ({ blocks: [{ type: "text", text }] });
export const call = (name: string, input: unknown): Spoken => ({ blocks: [{ type: "tool_use", name, input }], stop: "tool_use" });

function streamed(model: string, played: Spoken): string {
  const usage = { input_tokens: 1, output_tokens: 1, ...played.usage };
  const events: Record<string, unknown>[] = [{
    type: "message_start",
    message: {
      id: `msg_${crypto.randomUUID()}`, type: "message", role: "assistant", model,
      content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 },
    },
  }];
  played.blocks.forEach((block, index) => {
    if (block.type === "text") {
      events.push(
        { type: "content_block_start", index, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
      );
    } else {
      events.push(
        { type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_${crypto.randomUUID()}`, name: block.name, input: {} } },
        { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } },
      );
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push(
    { type: "message_delta", delta: { stop_reason: played.stop ?? "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens } },
    { type: "message_stop" },
  );
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

const spoken = (model: string, played: Spoken) =>
  new Response(streamed(model, played), { headers: { "content-type": "text/event-stream" } });

export function startScriptedCognition(play: (heard: Heard, earlier: Heard[]) => Played) {
  const heard: Heard[] = [];
  const aside: Heard[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method !== "POST") return new Response(null, { status: 404 });
      const body = await request.json() as Record<string, any>;
      if (pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 1 });
      const key = request.headers.get("x-api-key");
      const authorization = request.headers.get("authorization");
      const one: Heard = {
        credential: authorization?.slice(AUTHORIZATION_PREFIX.length) ?? key ?? "",
        carrier: authorization !== null ? "bearer" : key !== null ? "x-api-key" : "none",
        model: body.model,
        effort: body.output_config?.effort,
        system: textOf(body.system),
        tools: (body.tools ?? []).map((tool: { name: string }) => tool.name),
        messages: body.messages,
      };
      if (JSON.stringify(one.messages.at(-1)).includes(SUGGESTION)) {
        aside.push(one);
        return spoken(body.model, say(""));
      }
      const earlier = [...heard];
      heard.push(one);
      const played = play(one, earlier);
      if ("status" in played) {
        return Response.json({ type: "error", error: { type: played.type, message: played.type } }, { status: played.status });
      }
      await Bun.sleep(played.delayMs ?? 0);
      return spoken(body.model, played);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, heard, aside, stop: () => server.stop(true) };
}
