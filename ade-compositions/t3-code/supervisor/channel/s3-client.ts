import { createHash, createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "../protocol.ts";
import { metadata } from "../t3/service.ts";

export type AwsCredentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiresAt: number };

export type CredentialSource = { get(): Promise<AwsCredentials>; invalidate(): void };

export type S3Request = {
  method: "GET" | "PUT";
  key?: string;
  query?: Array<[string, string]>;
  headers?: Record<string, string>;
  body?: Uint8Array;
};

const REFRESH_MARGIN_MILLISECONDS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
const EMPTY_PAYLOAD_HASH = createHash("sha256").update("").digest("hex");

export class InstanceRoleCredentials implements CredentialSource {
  readonly #request: typeof fetch;
  readonly #now: () => number;
  #current: AwsCredentials | undefined;
  #pending: Promise<AwsCredentials> | undefined;

  constructor(request: typeof fetch, now: () => number = Date.now) {
    this.#request = request;
    this.#now = now;
  }

  invalidate(): void {
    this.#current = undefined;
  }

  async get(): Promise<AwsCredentials> {
    const current = this.#current;
    if (current && this.#now() < current.expiresAt - REFRESH_MARGIN_MILLISECONDS) return current;
    this.#pending ??= this.#refresh().finally(() => { this.#pending = undefined; });
    try {
      return await this.#pending;
    } catch (error) {
      if (current && this.#now() < current.expiresAt) return current;
      throw error;
    }
  }

  async #refresh(): Promise<AwsCredentials> {
    const role = (await metadata("iam/security-credentials/", this.#request)).split("\n")[0].trim();
    if (!/^[\w+=,.@-]{1,128}$/.test(role)) throw new Error("imds-role-malformed");
    const body: unknown = JSON.parse(await metadata("iam/security-credentials/" + role, this.#request));
    if (!isRecord(body) || body.Code !== "Success" || typeof body.AccessKeyId !== "string" || !body.AccessKeyId ||
        typeof body.SecretAccessKey !== "string" || !body.SecretAccessKey ||
        (body.Token !== undefined && typeof body.Token !== "string") ||
        typeof body.Expiration !== "string" || !Number.isFinite(Date.parse(body.Expiration))) {
      throw new Error("imds-credentials-malformed");
    }
    this.#current = {
      accessKeyId: body.AccessKeyId, secretAccessKey: body.SecretAccessKey,
      ...(body.Token ? { sessionToken: body.Token } : {}), expiresAt: Date.parse(body.Expiration),
    };
    return this.#current;
  }
}

export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, char => "%" + char.charCodeAt(0).toString(16).toUpperCase());
}

const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data).digest();

export function signV4(request: {
  method: string; host: string; path: string; query: string; headers: Record<string, string>; payloadHash: string;
}, credentials: AwsCredentials, region: string, now: number): Record<string, string> {
  const amzDate = new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value])),
    host: request.host, "x-amz-content-sha256": request.payloadHash, "x-amz-date": amzDate,
    ...(credentials.sessionToken ? { "x-amz-security-token": credentials.sessionToken } : {}),
  };
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  const canonical = [
    request.method, request.path, request.query,
    names.map(name => name + ":" + headers[name].trim().replace(/\s+/g, " ") + "\n").join(""),
    signedHeaders, request.payloadHash,
  ].join("\n");
  const scope = day + "/" + region + "/s3/aws4_request";
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  const key = hmac(hmac(hmac(hmac("AWS4" + credentials.secretAccessKey, day), region), "s3"), "aws4_request");
  const { host: _, ...sent } = headers;
  return {
    ...sent,
    authorization: "AWS4-HMAC-SHA256 Credential=" + credentials.accessKeyId + "/" + scope +
      ", SignedHeaders=" + signedHeaders + ", Signature=" + hmac(key, toSign).toString("hex"),
  };
}

export class S3Error extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, code: string | undefined) {
    super("s3-" + status + (code ? "-" + code : ""));
    this.status = status;
    this.code = code;
  }
}

export function createS3Client(options: {
  bucket: string; region: string; fetch: typeof fetch; credentials: CredentialSource; now?: () => number;
}): (request: S3Request, signal: AbortSignal) => Promise<Response> {
  const { bucket, region, credentials } = options;
  const now = options.now ?? Date.now;
  const pathStyle = bucket.includes(".");
  const host = pathStyle ? "s3." + region + ".amazonaws.com" : bucket + ".s3." + region + ".amazonaws.com";
  const base = pathStyle ? "/" + encodeRfc3986(bucket) : "";
  return async (request, signal) => {
    const path = request.key === undefined ? base || "/" : base + "/" + request.key.split("/").map(encodeRfc3986).join("/");
    const query = (request.query ?? []).map(([name, value]) => [encodeRfc3986(name), encodeRfc3986(value)])
      .sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)
      .map(([name, value]) => name + "=" + value).join("&");
    const payloadHash = request.body ? createHash("sha256").update(request.body).digest("hex") : EMPTY_PAYLOAD_HASH;
    for (let attempt = 1; ; attempt++) {
      const headers = signV4({ method: request.method, host, path, query, headers: request.headers ?? {}, payloadHash },
        await credentials.get(), region, now());
      let response: Response;
      try {
        response = await options.fetch("https://" + host + path + (query ? "?" + query : ""), {
          method: request.method, headers, body: request.body, redirect: "error", signal,
        });
      } catch (error) {
        if (signal.aborted || attempt >= MAX_ATTEMPTS) throw error;
        await delay(Math.random() * 100 * 2 ** attempt, undefined, { signal });
        continue;
      }
      if (response.ok) return response;
      const code = /<Code>([^<]*)<\/Code>/.exec(await response.text().catch(() => ""))?.[1];
      if (attempt < MAX_ATTEMPTS && (code === "ExpiredToken" || code === "InvalidToken")) {
        credentials.invalidate();
        continue;
      }
      if (attempt < MAX_ATTEMPTS && (response.status >= 500 || response.status === 429 || code === "SlowDown")) {
        await delay(Math.random() * 100 * 2 ** attempt, undefined, { signal });
        continue;
      }
      throw new S3Error(response.status, code);
    }
  };
}
