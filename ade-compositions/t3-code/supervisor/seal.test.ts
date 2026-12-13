// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { mintPairing } from "./pairing/mint.ts";
import { FACET_BOX_CONTEXT, PAIRING_BOX_CONTEXT, openEnvelope, sealPairing } from "./pairing/seal.ts";

const syntheticToken = "2345ABCDEFGH";
const pairingUrl = "http://172.17.0.2:3773/pair#token=" + syntheticToken;
const t3PairOutput = (url: string): string => [
  "Pairing with ca7c72748542 (http://172.17.0.2:3773).",
  "Pairing URL: " + url,
  "App link: t3code://pair?pairingUrl=" + encodeURIComponent(url),
  "Token: " + syntheticToken,
  "",
].join("\n");

test("pairing emits only an authenticated capsule bound to the recipient, command and context", async () => {
  const recipient = generateKeyPairSync("x25519");
  const wrong = generateKeyPairSync("x25519");
  const publicKey = recipient.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const link = pairingUrl;
  const raw = Buffer.from(t3PairOutput(link));
  const minted = await mintPairing(31, "test device", async args => {
    assert.deepEqual(args, ["pair", "--ttl", "31s", "--label", "test device"]);
    return raw;
  });
  assert.equal(minted.toString(), link);
  assert(raw.every(byte => byte === 0));
  const commandId = "pairing-fixture";
  const capsule = Buffer.from(sealPairing(minted, publicKey, commandId));
  assert(!capsule.includes(link));
  assert(!capsule.includes(syntheticToken));
  const envelope = JSON.parse(capsule.toString());
  assert.equal(openEnvelope(envelope, recipient.privateKey, commandId, PAIRING_BOX_CONTEXT).toString(), link);
  assert.throws(() => openEnvelope(envelope, wrong.privateKey, commandId, PAIRING_BOX_CONTEXT));
  assert.throws(() => openEnvelope({ ...envelope, commandId: "rebound" }, recipient.privateKey, "rebound", PAIRING_BOX_CONTEXT));
  assert.throws(() => openEnvelope(envelope, recipient.privateKey, commandId, FACET_BOX_CONTEXT));
  await assert.rejects(mintPairing(31, "device", async () => Buffer.from("no link")), /pairing-output-unrecognised/);
});

test("pairing takes only the explicit Pairing URL record, with CRLF tolerated", async () => {
  const minted = await mintPairing(31, "device", async () => Buffer.from(t3PairOutput(pairingUrl).replaceAll("\n", "\r\n")));
  assert.equal(minted.toString(), pairingUrl);
  const ipv6 = "http://[fd00::2]:3773/pair#token=" + syntheticToken;
  assert.equal((await mintPairing(31, "device", async () => Buffer.from(t3PairOutput(ipv6)))).toString(), ipv6);
});

test("pairing refuses output without exactly one well-formed pair record", async () => {
  const refused = [
    "Pairing with ca7c72748542 (http://172.17.0.2:3773).\nApp link: t3code://pair?pairingUrl=x\nToken: " + syntheticToken + "\n",
    "Open t3code://pair/one-time-fixture\n",
    t3PairOutput(pairingUrl) + "Pairing URL: " + pairingUrl + "\n",
    "  Pairing URL: " + pairingUrl + "\n",
    t3PairOutput("http://172.17.0.2:3773/pair?token=" + syntheticToken),
    t3PairOutput("http://172.17.0.2:3773/pairing#token=" + syntheticToken),
    t3PairOutput("http://172.17.0.2:3773/x/pair#token=" + syntheticToken),
    t3PairOutput("http://172.17.0.2:3773/pair#code=" + syntheticToken),
    t3PairOutput("http://172.17.0.2:3773/pair#token=short"),
    t3PairOutput("http://172.17.0.2:3773/pair#token=2345ABCDEFG0"),
    t3PairOutput("http://172.17.0.2:3773/pair#token=" + "A".repeat(13)),
    t3PairOutput("http://172.17.0.2:3773/pair#token=" + syntheticToken + "&next=/"),
    t3PairOutput("http://172.17.0.2:3773/pair#token=" + syntheticToken + " trailing"),
    t3PairOutput("http://user:pw@172.17.0.2:3773/pair#token=" + syntheticToken),
    t3PairOutput("ftp://172.17.0.2:3773/pair#token=" + syntheticToken),
    t3PairOutput("t3code://pair#token=" + syntheticToken),
    t3PairOutput("/pair#token=" + syntheticToken),
  ];
  for (const output of refused) {
    const raw = Buffer.from(output);
    await assert.rejects(mintPairing(31, "device", async () => raw), /pairing-output-unrecognised/, output);
    assert(raw.every(byte => byte === 0));
  }
});
