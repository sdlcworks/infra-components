import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes,
  type KeyObject,
} from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hasErrno } from "../channel/lane.ts";
import { isCommandId, MAX_SEALED_BYTES, parseEnvelope, x25519Spki, type SealedEnvelope } from "../protocol.ts";

export const PAIRING_BOX_CONTEXT = "sdlc-pairing-v1";
export const FACET_BOX_CONTEXT = "sdlc-provided-cognition-v1";
export const CODE_HOST_BOX_CONTEXT = "sdlc-code-host-v1";
type Context = typeof PAIRING_BOX_CONTEXT | typeof FACET_BOX_CONTEXT | typeof CODE_HOST_BOX_CONTEXT;

function publicKey(encoded: string): KeyObject {
  return createPublicKey({ key: x25519Spki(encoded), format: "der", type: "spki" });
}

function encodeKey(key: KeyObject): string {
  return key.export({ format: "der", type: "spki" }).toString("base64");
}

function deriveKey(privateKey: KeyObject, peer: KeyObject, commandId: string, context: Context): Buffer {
  const secret = diffieHellman({ privateKey, publicKey: peer });
  try {
    return Buffer.from(hkdfSync("sha256", secret, commandId, context, 32));
  } finally {
    secret.fill(0);
  }
}

export async function bindEnvironmentKey(stateDir: string, runId: string, publicKey: string): Promise<void> {
  if (!runId) throw new Error("environment-run-id-absent");
  x25519Spki(publicKey);
  const directory = join(stateDir, "span-keys");
  const path = join(directory, createHash("sha256").update(runId).digest("hex"));
  await mkdir(directory, { mode: 0o700, recursive: true });
  try {
    await writeFile(path, publicKey, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (!hasErrno(error, "EEXIST")) throw error;
    if (await readFile(path, "utf8") !== publicKey) throw new Error("environment-key-conflict");
  }
}

export function generateEnvironmentKey(): { publicKey: string; privateKey: KeyObject } {
  const pair = generateKeyPairSync("x25519");
  return { publicKey: encodeKey(pair.publicKey), privateKey: pair.privateKey };
}

export async function obtainEnvironmentKey(
  stateDir: string,
  runId: string,
): Promise<{ publicKey: string; privateKey: KeyObject }> {
  if (!runId) throw new Error("environment-run-id-absent");
  const directory = join(stateDir, "span-keys");
  const name = createHash("sha256").update(runId).digest("hex");
  const publicPath = join(directory, name);
  const privatePath = join(directory, name + ".key");
  try {
    const [storedPublic, storedPrivate] = await Promise.all([
      readFile(publicPath, "utf8"),
      readFile(privatePath, "utf8"),
    ]);
    const privateKey = createPrivateKey({
      key: Buffer.from(storedPrivate, "base64"),
      format: "der",
      type: "pkcs8",
    });
    const publicKey = encodeKey(createPublicKey(privateKey));
    if (publicKey !== storedPublic.trim()) throw new Error("environment-key-conflict");
    x25519Spki(publicKey);
    return { publicKey, privateKey };
  } catch (error) {
    if (!hasErrno(error, "ENOENT")) throw error;
  }
  const generated = generateEnvironmentKey();
  await mkdir(directory, { mode: 0o700, recursive: true });
  const der = generated.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  await writeFile(privatePath, der.toString("base64"), { mode: 0o600 });
  await writeFile(publicPath, generated.publicKey, { mode: 0o600 });
  return generated;
}

export function sealPairing(link: string | Uint8Array, recipientPublicKeyB64: string, commandId: string): Uint8Array {
  if (!isCommandId(commandId)) throw new Error("command-id-malformed");
  const plaintext = typeof link === "string" ? Buffer.from(link, "utf8") : Buffer.from(link);
  let key: Buffer | undefined;
  try {
    if (!plaintext.length || plaintext.length > MAX_SEALED_BYTES) throw new Error("pairing-link-size");
    const ephemeral = generateKeyPairSync("x25519");
    key = deriveKey(ephemeral.privateKey, publicKey(recipientPublicKeyB64), commandId, PAIRING_BOX_CONTEXT);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(commandId, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const envelope: SealedEnvelope = {
      version: 1, commandId, ephemeralPublicKey: encodeKey(ephemeral.publicKey),
      nonce: nonce.toString("base64"), ciphertext: ciphertext.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
    };
    return Buffer.from(JSON.stringify(envelope));
  } finally {
    plaintext.fill(0);
    key?.fill(0);
  }
}

export function openEnvelope(value: unknown, recipientPrivateKey: KeyObject, commandId: string, context: Context): Buffer {
  const envelope = parseEnvelope(value, commandId);
  const key = deriveKey(recipientPrivateKey, publicKey(envelope.ephemeralPublicKey), commandId, context);
  let plaintext: Buffer | undefined;
  let final: Buffer | undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "base64"), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(commandId, "utf8"));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
    plaintext = decipher.update(Buffer.from(envelope.ciphertext, "base64"));
    final = decipher.final();
    return Buffer.concat([plaintext, final]);
  } finally {
    plaintext?.fill(0);
    final?.fill(0);
    key.fill(0);
  }
}
