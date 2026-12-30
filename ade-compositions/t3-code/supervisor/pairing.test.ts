// sdlc:claim rel:ade-compositions/t3-code=pairing-conveyance=env:platform-intent-surface
import assert from "node:assert/strict";
import { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject } from "node:crypto";
import { test } from "node:test";
import { mintPairing } from "./pairing/mint.ts";
import { PAIRING_BOX_CONTEXT, sealPairing, type SealedPairing } from "./pairing/seal.ts";
import { demandFor, LINK, World } from "./resident-fixture.test.ts";

function open(envelope: SealedPairing, privateKey: KeyObject): string {
  const peer = createPublicKey({ key: Buffer.from(envelope.ephemeralPublicKey, "base64"), format: "der", type: "spki" });
  const key = Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey, publicKey: peer }), envelope.commandId, "sdlc-pairing-v1", 32));
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(envelope.commandId, "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]).toString("utf8");
}

test("a disclosed demand is minted, sealed to its key and delivered once across repeated polls", async () => {
  const world = new World();
  const { demand, privateKey } = demandFor("s".repeat(43));
  const stale = { ...demand };
  world.demands = [demand];
  const resident = world.resident();
  await resident.tick();
  world.demands = [stale];
  await resident.tick();
  await resident.tick();
  assert.equal(world.mints, 1);
  assert.equal(world.deliveries.length, 1);
  const [delivery] = world.deliveries;
  assert.equal(delivery!.sessionRef, demand.sessionRef);
  assert.equal(delivery!.envelope.commandId, demand.commandId);
  assert.equal(delivery!.expiresAt.getTime(), world.now + 30 * 60 * 1000);
  assert.ok(!JSON.stringify(delivery!.envelope).includes("2345ABCDEFGH"));
  assert.equal(open(delivery!.envelope, privateKey), LINK);
  assert.throws(() => open(delivery!.envelope, generateKeyPairSync("x25519").privateKey));
});

test("a demand still disclosed after a conflicting redelivery is not minted again", async () => {
  const world = new World();
  const { demand } = demandFor("t".repeat(43));
  const answers: string[] = [];
  const minted: Buffer[] = [];
  const resident = world.resident({
    lane: {
      pending: async () => [demand],
      deliver: async () => { answers.push("already"); return "already"; },
      register: async () => 1,
      withdraw: async () => true,
      attest: async () => {},
    },
    mint: async () => { const link = Buffer.from(LINK); minted.push(link); return link; },
  });
  await resident.tick();
  await resident.tick();
  assert.equal(minted.length, 1);
  assert.deepEqual(answers, ["already"]);
  assert.ok(minted[0]!.every(byte => byte === 0));
});

test("a malformed demand is skipped", async () => {
  const world = new World();
  const { demand } = demandFor("u".repeat(43));
  const other = demandFor("v".repeat(43)).demand;
  world.demands = [{ ...demand, commandId: other.commandId }, { ...other, sessionRef: other.sessionRef, recipientKey: "AAAA" }];
  await world.resident().tick();
  assert.equal(world.mints, 0);
  assert.equal(world.deliveries.length, 0);
  assert.deepEqual(world.reports, ["pairing-demand-malformed", "pairing-demand-malformed"]);
});

test("no demand is answered before T3 serves", async () => {
  const world = new World();
  world.healthy = false;
  world.demands = [demandFor("w".repeat(43)).demand];
  await world.resident().tick();
  assert.equal(world.mints, 0);
});

test("the minted link is taken only from T3's pairing record and the raw output is zero-filled", async () => {
  const raw = Buffer.from("Pairing with host.\nPairing URL: " + LINK + "\nToken: 2345ABCDEFGH\n");
  const minted = await mintPairing(1800, "sdlc-console", async args => {
    assert.deepEqual(args, ["pair", "--ttl", "1800s", "--label", "sdlc-console"]);
    return raw;
  });
  assert.equal(minted.toString(), LINK);
  assert.ok(raw.every(byte => byte === 0));
  await assert.rejects(mintPairing(1800, "sdlc-console", async () => Buffer.from("no link")), /pairing-output-unrecognised/);
});

test("sealing refuses a command id that is not a session digest and zero-fills its plaintext copy", () => {
  const { demand } = demandFor("x".repeat(43));
  assert.equal(PAIRING_BOX_CONTEXT, "sdlc-pairing-v1");
  assert.throws(() => sealPairing(Buffer.from(LINK), demand.recipientKey, "not-a-digest"), /command-id-malformed/);
  const link = Buffer.from(LINK);
  sealPairing(link, demand.recipientKey, demand.commandId);
  assert.equal(link.toString(), LINK);
});
