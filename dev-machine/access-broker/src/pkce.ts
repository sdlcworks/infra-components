import { createHash, randomBytes } from "node:crypto";
import { PKCE_VERIFIER_BYTES } from "./constants.ts";

export function randomToken(bytes: number): string {
  return randomBytes(bytes).toString("base64url");
}

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = randomToken(PKCE_VERIFIER_BYTES);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}
