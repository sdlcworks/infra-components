import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { CALLBACK_PATH, CALLBACK_TARGET_DIR } from "../config.ts";
import { hasKeys, isInteger } from "../protocol.ts";

const STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_TARGET_BYTES = 4096;

type CallbackOptions = { host: string; port: number; targetDir?: string; targetUid?: number; fetch?: typeof fetch };

async function claimTarget(options: CallbackOptions, state: string): Promise<{ port: number; path: string } | null> {
  try {
    const owner = options.targetUid ?? process.getuid?.();
    const directory = await open(options.targetDir ?? CALLBACK_TARGET_DIR, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if ((await directory.stat()).uid !== owner) return null;
      const path = join("/proc/self/fd", String(directory.fd), state + ".json");
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.uid !== owner) return null;
        await unlink(path);
        if (info.size > MAX_TARGET_BYTES) return null;
        const buffer = Buffer.alloc(MAX_TARGET_BYTES + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead > MAX_TARGET_BYTES) return null;
        const target: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
        if (!hasKeys(target, ["port", "path"]) || !isInteger(target.port, 1, 65535) ||
            typeof target.path !== "string" || !target.path.startsWith("/") || target.path.startsWith("//") ||
            /[\\?#\x00-\x1f]/.test(target.path)) return null;
        return { port: target.port, path: target.path };
      } finally {
        await file.close();
      }
    } finally {
      await directory.close();
    }
  } catch {
    return null;
  }
}

function reply(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    ...(status === 405 ? { Allow: "GET" } : {}),
  });
  response.end(body);
}

async function relay(request: IncomingMessage, response: ServerResponse, options: CallbackOptions): Promise<void> {
  const raw = request.url ?? "";
  if (raw.split("?", 1)[0] !== CALLBACK_PATH) return reply(response, 404, "not-found");
  if (request.method !== "GET") return reply(response, 405, "method-not-allowed");
  const parameters = new URLSearchParams(raw.substring(CALLBACK_PATH.length));
  const code = parameters.get("code");
  const state = parameters.get("state");
  if (parameters.size !== 2 || !code || !state || !STATE_PATTERN.test(state)) {
    return reply(response, 400, "callback-query-malformed");
  }
  const target = await claimTarget(options, state);
  if (!target) return reply(response, 404, "callback-target-absent");
  const url = new URL("http://127.0.0.1:" + target.port);
  url.pathname = target.path;
  url.search = new URLSearchParams({ code, state }).toString();
  try {
    const forwarded = await (options.fetch ?? fetch)(url, {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(8000),
    });
    await forwarded.body?.cancel().catch(() => {});
  } catch {
    return reply(response, 502, "callback-listener-unavailable");
  }
  reply(response, 200, "You can close this tab.");
}

export function startCallbackRelay(options: CallbackOptions): Promise<Server> {
  const server = createServer((request, response) => {
    void relay(request, response, options).catch(() => {
      if (response.headersSent) response.destroy();
      else reply(response, 502, "callback-listener-unavailable");
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });
}
