// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { S3LaneClient, type S3Sender } from "../src/channel/s3-lane-client.ts";
import { address, testimony } from "./fakes.ts";

type Message = { constructor: { name: string }; input: Record<string, unknown> };
function sender(send: (command: Message) => Promise<object>): S3Sender {
  return { send } as unknown as S3Sender;
}

test("allocates an immutable sequence across list pages and retries a conflicting write", async () => {
  const puts: Message["input"][] = [];
  const lists: Message["input"][] = [];
  const lane = new S3LaneClient(sender(async message => {
    if (message.constructor.name === "ListObjectsV2Command") {
      lists.push(message.input);
      return message.input.ContinuationToken
        ? { KeyCount: 1 }
        : { KeyCount: 1, IsTruncated: true, NextContinuationToken: "next" };
    }
    assert.equal(message.constructor.name, "PutObjectCommand");
    puts.push(message.input);
    if (puts.length === 1) throw Object.assign(new Error(), { name: "PreconditionFailed" });
    return {};
  }));
  const command = { version: 1, kind: "retire-provider-instance", commandId: "retire-xai", providerKey: "xai" } as const;
  await lane.sendCommand(address, command);
  assert.equal(lists[1].ContinuationToken, "next");
  assert.equal(lists[0].Prefix, address.runPrefix + "/supervisor/commands/custodian/");
  assert.deepEqual(puts.map(put => [put.Key, put.IfNoneMatch, JSON.parse(String(put.Body))]), [
    [address.runPrefix + "/supervisor/commands/custodian/00000000000000000003.json", "*", command],
    [address.runPrefix + "/supervisor/commands/custodian/00000000000000000004.json", "*", command],
  ]);
});

test("consumes a pairing object by reading then deleting, and hides garbled testimony", async () => {
  const calls: string[] = [];
  const logs: string[] = [];
  let object = true;
  let witness = "garbled";
  const lane = new S3LaneClient(sender(async message => {
    const kind = message.constructor.name;
    const key = String(message.input.Key);
    calls.push(kind + " " + key);
    if (kind === "DeleteObjectCommand") {
      object = false;
      return {};
    }
    if (key.endsWith("/testimony.json")) return { Body: { transformToString: async () => witness } };
    if (!object) throw Object.assign(new Error(), { name: "NoSuchKey" });
    return { Body: { transformToByteArray: async () => Uint8Array.of(1, 2, 3) } };
  }), event => logs.push(event));
  assert.deepEqual(await lane.takePairing(address, "demand"), Uint8Array.of(1, 2, 3));
  const pairingKey = address.runPrefix + "/supervisor/pairing/demand.json";
  assert.deepEqual(calls, ["GetObjectCommand " + pairingKey, "DeleteObjectCommand " + pairingKey]);
  assert.equal(await lane.takePairing(address, "demand"), null);
  assert.equal(await lane.readTestimony(address), null);
  assert.deepEqual(logs, ["custodian-testimony-invalid"]);
  witness = JSON.stringify(testimony());
  assert.deepEqual(await lane.readTestimony(address), testimony());
});
