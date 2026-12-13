import { createRequire } from "node:module";
import type { ZodType } from "zod";
import { isRecord } from "../../../../ade-compositions/t3-code/supervisor/protocol.ts";
import { PortRefusal, PortTransportFault } from "../ports.ts";

const require = createRequire(new URL("../../../../.js/package.json", import.meta.url));
export const { z }: typeof import("zod") = require("zod");
export const textField = z.string().min(1);
export const timestamp = z.iso.datetime({ offset: true });

const requestTimeoutMs = 30_000;

export class PlatformHttp {
  private readonly origin: string;
  private readonly apiSecret: string;

  constructor(url: string, apiSecret: string) {
    const parsed = URL.parse(url);
    if (!parsed || !["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password ||
        parsed.pathname !== "/" || parsed.search || parsed.hash) {
      throw new PortRefusal("platform-url-invalid");
    }
    if (parsed.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
      throw new PortRefusal("platform-url-insecure");
    }
    if (!apiSecret || /[^!-~]/.test(apiSecret)) throw new PortRefusal("platform-api-secret-invalid");
    this.origin = parsed.origin;
    this.apiSecret = apiSecret;
  }

  async intent<T>(path: string, schema: ZodType<T>, body?: object): Promise<T> {
    const headers = new Headers({ accept: "application/json", "X-Api-Secret": this.apiSecret });
    if (body !== undefined) headers.set("content-type", "application/json");
    let response: Response;
    try {
      response = await fetch(this.origin + path, {
        method: body === undefined ? "GET" : "POST",
        body: body === undefined ? undefined : JSON.stringify(body),
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch {
      throw new PortTransportFault();
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch (error) {
      if (!(error instanceof SyntaxError) || response.ok) throw new PortTransportFault(response.status);
    }

    if (!response.ok) {
      const kind = isRecord(raw) && isRecord(raw.detail) ? raw.detail.kind : undefined;
      if (kind === "platform_unavailable") throw new PortTransportFault(response.status);
      if (typeof kind === "string" && /^[\w-]+$/.test(kind)) throw new PortRefusal(kind);
      if (response.status >= 500 || response.status === 408 || response.status === 429) {
        throw new PortTransportFault(response.status);
      }
      throw new PortRefusal("platform-http-" + response.status);
    }

    const result = schema.safeParse(isRecord(raw) ? raw.data : undefined);
    if (!result.success) throw new PortRefusal("platform-response-invalid");
    return result.data;
  }
}
