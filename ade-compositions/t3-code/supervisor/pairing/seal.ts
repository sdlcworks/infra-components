import { createCipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import { ENVELOPE_VERSION, isCommandId, MAX_SEALED_BYTES, x25519Spki, type SealedEnvelope } from "../protocol.ts";

export const PAIRING_BOX_CONTEXT = "sdlc-pairing-v1";
const NONCE_BYTES = 12;
const KEY_BYTES = 32;

export type SealedPairing = SealedEnvelope;

function deriveKey(privateKey: KeyObject, peer: KeyObject, commandId: string): Buffer {
  const secret = diffieHellman({ privateKey, publicKey: peer });
  try {
    return Buffer.from(hkdfSync("sha256", secret, commandId, PAIRING_BOX_CONTEXT, KEY_BYTES));
  } finally {
    secret.fill(0);
  }
}

export function sealPairing(link: Uint8Array, recipientPublicKey: string, commandId: string): SealedPairing {
  if (!isCommandId(commandId)) throw new Error("command-id-malformed");
  const peer = createPublicKey({ key: x25519Spki(recipientPublicKey), format: "der", type: "spki" });
  const plaintext = Buffer.from(link);
  let key: Buffer | undefined;
  try {
    if (!plaintext.length || plaintext.length > MAX_SEALED_BYTES) throw new Error("pairing-link-size");
    const ephemeral = generateKeyPairSync("x25519");
    key = deriveKey(ephemeral.privateKey, peer, commandId);
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(commandId, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      version: ENVELOPE_VERSION,
      commandId,
      ephemeralPublicKey: ephemeral.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      nonce: nonce.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
    };
  } finally {
    plaintext.fill(0);
    key?.fill(0);
  }
}
