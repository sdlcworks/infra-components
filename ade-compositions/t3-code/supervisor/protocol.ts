export const MAX_SEALED_BYTES = 65536;
export const ENVELOPE_VERSION = 1;

export type SealedEnvelope = {
  version: typeof ENVELOPE_VERSION;
  commandId: string;
  ephemeralPublicKey: string;
  nonce: string;
  ciphertext: string;
  tag: string;
};

export class ProtocolError extends Error {
  constructor(name: string) {
    super(name);
    this.name = "ProtocolError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function hasErrno(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

export function isCommandId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function isInteger(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

export function canonicalBase64(value: unknown, minBytes: number, maxBytes = minBytes): Buffer {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes / 3) * 4) {
    throw new ProtocolError("base64-malformed");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length < minBytes || bytes.length > maxBytes || bytes.toString("base64") !== value) {
    throw new ProtocolError("base64-malformed");
  }
  return bytes;
}

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export function x25519Spki(value: unknown): Buffer {
  const der = canonicalBase64(value, 44);
  if (!der.subarray(0, X25519_SPKI_PREFIX.length).equals(X25519_SPKI_PREFIX)) {
    throw new ProtocolError("recipient-key-malformed");
  }
  return der;
}
