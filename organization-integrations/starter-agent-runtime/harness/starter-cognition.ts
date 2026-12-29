import { STARTER_MODEL } from "./seeding.ts";

const LOOPBACK = "127.0.0.1";
const MESSAGES_PATH = "/v1/messages";
const COUNT_PATH = "/v1/messages/count_tokens";
const LAST_TEXT_LIMIT = 200;
const NOTHING_TOLD = "Starter runtime here.";

type Block = { type: string; text?: string };
type Spoken = { role: string; content: string | Block[] };
type MessagesRequest = { stream?: boolean; messages?: Spoken[] };

export function starterCognitionText(told: string): string {
  const messages = told.split("\n").flatMap((line) => {
    if (!line.startsWith("{\"from\":")) return [];
    try {
      return [String((JSON.parse(line) as { text: unknown }).text)];
    } catch {
      return [];
    }
  });
  if (messages.length === 0) return NOTHING_TOLD;
  return `Starter runtime here. I read ${messages.length} message(s) in this thread; the latest says: "${messages[messages.length - 1]!.slice(0, LAST_TEXT_LIMIT)}"`;
}

const textOf = ({ content }: Spoken) =>
  typeof content === "string" ? content : content.flatMap((block) => block.text === undefined ? [] : [block.text]).join("\n");

function spokenAnswer(text: string, streamed: boolean): Response {
  const usage = { input_tokens: 0, output_tokens: 0 };
  const message = {
    id: `msg_${crypto.randomUUID()}`, type: "message", role: "assistant", model: STARTER_MODEL,
    content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage,
  };
  if (!streamed) return Response.json(message);
  const events = [
    { type: "message_start", message: { ...message, content: [], stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
    { type: "message_stop" },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

export function startStarterCognition(port: number): { url: string; stop(): Promise<void> } {
  const server = Bun.serve({
    hostname: LOOPBACK,
    port,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method !== "POST") return new Response(null, { status: 404 });
      if (pathname === COUNT_PATH) return Response.json({ input_tokens: 0 });
      if (pathname !== MESSAGES_PATH) return new Response(null, { status: 404 });
      const { messages = [], stream = false } = await request.json() as MessagesRequest;
      const told = messages.filter(({ role }) => role === "user").map(textOf).join("\n");
      return spokenAnswer(starterCognitionText(told), stream);
    },
  });
  return { url: `http://${LOOPBACK}:${server.port}`, stop: () => server.stop(true) };
}
