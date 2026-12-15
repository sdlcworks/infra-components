export type AnthropicCall = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

export function anthropicMessage(text: string, opts: { model?: string; stop_reason?: string; usage?: { input_tokens: number; output_tokens: number } } = {}) {
  return new Response(JSON.stringify({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: opts.model ?? "claude-opus-5-5",
    content: [{ type: "text", text }],
    stop_reason: opts.stop_reason ?? "end_turn",
    stop_sequence: null,
    usage: opts.usage ?? { input_tokens: 1, output_tokens: 1 },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

export function anthropicError(status: number, type: string) {
  return new Response(JSON.stringify({ type: "error", error: { type, message: type } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function mockAnthropic(respond: (call: AnthropicCall, init?: RequestInit) => Response | Promise<Response>) {
  const calls: AnthropicCall[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const call = { url: String(input), headers, body: JSON.parse(String(init?.body ?? "{}")) };
    calls.push(call);
    return respond(call, init);
  }) as typeof fetch;
  return { calls, fetcher };
}

export function anthropicToolUse(uses: { id: string; name: string; input: unknown }[], opts: { text?: string; model?: string } = {}) {
  return new Response(JSON.stringify({
    id: "msg_tool",
    type: "message",
    role: "assistant",
    model: opts.model ?? "claude-opus-5-5",
    content: [
      ...(opts.text !== undefined ? [{ type: "text", text: opts.text }] : []),
      ...uses.map((use) => ({ type: "tool_use", ...use })),
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 2, output_tokens: 3 },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

export function hangUntilAborted(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
  });
}
