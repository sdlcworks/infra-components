// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFilesystemChannel, MAX_COMMAND_BYTES } from "./channel/lane.ts";
import { createS3Channel } from "./channel/s3-lane.ts";
import { InstanceRoleCredentials, signV4 } from "./channel/s3-client.ts";
import type { SupervisorTestimony } from "./protocol.ts";

const resume = { version: 1, commandId: "resuming", kind: "resume" };
const bad = { ...resume, commandId: "malformed", extra: true };
const prefix = "run-prefix";
const realization = prefix + "/supervisor/commands/realization/";
const custodian = prefix + "/supervisor/commands/custodian/";
const padded = "0000000000000000000";
const status = { sequence: 1 } as SupervisorTestimony;

type Sent = { method: string; url: URL; headers: Headers; body?: string };

function fakeAws(respond: (sent: Sent) => Response | undefined) {
  const sent: Sent[] = [];
  let credentialReads = 0;
  let expiration = "2026-12-11T18:00:00Z";
  let imdsDown = false;
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(init?.redirect, "error");
    if (url.origin === "http://169.254.169.254") {
      if (imdsDown) throw new Error("imds-down");
      if (url.pathname === "/latest/api/token") return new Response("imds-token");
      assert.equal(headers.get("x-aws-ec2-metadata-token"), "imds-token");
      if (url.pathname === "/latest/meta-data/iam/security-credentials/") return new Response("machine-role\n");
      assert.equal(url.pathname, "/latest/meta-data/iam/security-credentials/machine-role");
      credentialReads++;
      return Response.json({
        Code: "Success", AccessKeyId: "AKID" + credentialReads, SecretAccessKey: "secret", Token: "session-" + credentialReads, Expiration: expiration,
      });
    }
    const body = init?.body ? Buffer.from(init.body as Uint8Array).toString("utf8") : undefined;
    const entry = { method: init?.method ?? "GET", url, headers, body };
    sent.push(entry);
    return respond(entry) ?? new Response(null, { status: 200 });
  };
  return {
    sent, request,
    get credentialReads() { return credentialReads; },
    expire(next: string) { expiration = next; },
    imds(down: boolean) { imdsDown = down; },
  };
}

const listing = (keys: string[], next?: string) => new Response(
  '<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
  keys.map(key => "<Contents><Key>" + encodeURIComponent(key) + "</Key><Size>1</Size></Contents>").join("") +
  "<IsTruncated>" + (next !== undefined) + "</IsTruncated>" + (next === undefined ? "" : "<NextContinuationToken>" + next + "</NextContinuationToken>") +
  "</ListBucketResult>");

async function channelFixture(t: { after(fn: () => Promise<void>): void }, respond: (sent: Sent) => Response | undefined, now = () => Date.parse("2026-12-11T12:00:00Z")) {
  const dir = await mkdtemp(join(tmpdir(), "s3-lane-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const deliveryPath = join(dir, "delivery.json");
  await writeFile(deliveryPath, JSON.stringify({ carriage: { bucket: "carriage-bucket", runPrefix: prefix } }));
  const aws = fakeAws(respond);
  const credentials = new InstanceRoleCredentials(aws.request, now);
  return { aws, credentials, channel: createS3Channel({ deliveryPath }, "eu-west-1", aws.request, credentials) };
}

test("S3 signing reproduces the published SigV4 examples", () => {
  const credentials = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", expiresAt: Infinity };
  const at = Date.parse("2013-05-24T00:00:00Z");
  const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const signature = (headers: Record<string, string>) => headers.authorization.split("Signature=")[1];
  assert.equal(signature(signV4({
    method: "GET", host: "examplebucket.s3.amazonaws.com", path: "/test.txt", query: "", headers: { Range: "bytes=0-9" }, payloadHash: empty,
  }, credentials, "us-east-1", at)), "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  assert.equal(signature(signV4({
    method: "GET", host: "examplebucket.s3.amazonaws.com", path: "/", query: "max-keys=2&prefix=J", headers: {}, payloadHash: empty,
  }, credentials, "us-east-1", at)), "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
});

test("S3 lists every page from each cursor and writes testimony and pairing with the declared atomicity", async t => {
  const pairings = new Set<string>();
  const { aws, channel } = await channelFixture(t, ({ method, url, headers }) => {
    if (method === "GET" && url.pathname === "/") {
      if (url.searchParams.get("prefix") !== realization) return listing([]);
      return url.searchParams.get("continuation-token") === "page+2/="
        ? listing([realization + padded + "2.json"])
        : listing([realization + padded + "3.json", prefix + "/elsewhere/" + padded + "4.json"], "page+2/=");
    }
    if (method === "GET") return new Response(url.pathname.endsWith("2.json") ? JSON.stringify(resume) : JSON.stringify(bad));
    if (headers.get("if-none-match") === "*") {
      if (pairings.has(url.pathname)) return new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 });
      pairings.add(url.pathname);
    }
    return undefined;
  });
  const commands = await channel.readCommands({ realization: 1, custodian: 0 });
  assert.deepEqual(commands, [
    { lane: "realization", sequence: 2, command: resume },
    { lane: "realization", sequence: 3, command: null, commandId: "malformed", kind: "resume" },
  ]);
  await channel.writeTestimony(status);
  await channel.writePairingObject("a-command", Buffer.from("sealed bytes"));
  await assert.rejects(channel.writePairingObject("a-command", Buffer.from("replacement")), /supervisor-carriage-put-object-failed/);

  const calls = aws.sent;
  const list = (index: number) => Object.fromEntries(calls[index].url.searchParams);
  assert(calls.every(call => call.url.host === "carriage-bucket.s3.eu-west-1.amazonaws.com"));
  assert.deepEqual(list(0), { "list-type": "2", "encoding-type": "url", prefix: realization, "start-after": realization + padded + "1.json" });
  assert.deepEqual(list(1), { ...list(0), "continuation-token": "page+2/=" });
  assert.deepEqual(list(2), { "list-type": "2", "encoding-type": "url", prefix: custodian, "start-after": custodian + padded + "0.json" });
  assert.deepEqual(calls.slice(3).map(call => [call.method, call.url.pathname]), [
    ["GET", "/" + realization + padded + "2.json"],
    ["GET", "/" + realization + padded + "3.json"],
    ["PUT", "/" + prefix + "/supervisor/testimony.json"],
    ["PUT", "/" + prefix + "/supervisor/pairing/a-command.json"],
    ["PUT", "/" + prefix + "/supervisor/pairing/a-command.json"],
  ]);
  assert.equal(calls[5].headers.get("if-none-match"), null);
  assert.equal(calls[6].headers.get("if-none-match"), "*");
  assert.equal(calls[5].body, JSON.stringify(status));
  assert.equal(calls[6].body, "sealed bytes");
  const signingDate = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  for (const call of calls) {
    assert.match(call.headers.get("authorization")!, new RegExp(
      "^AWS4-HMAC-SHA256 Credential=AKID1/" + signingDate +
      "/eu-west-1/s3/aws4_request, SignedHeaders=[a-z0-9;-]*host;[a-z0-9;-]*x-amz-security-token, Signature=[0-9a-f]{64}$"));
    assert.equal(call.headers.get("x-amz-security-token"), "session-1");
    assert.equal(call.headers.get("x-amz-content-sha256"), createHash("sha256").update(call.body ?? "").digest("hex"));
  }
  assert.equal(aws.credentialReads, 1);
});

test("S3 refuses malformed listings and maps every failure to the operation that failed", async t => {
  let mode = "malformed";
  const { channel } = await channelFixture(t, ({ url }) => {
    if (mode === "malformed") return new Response("<Error/>");
    if (mode === "denied") return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    if (url.pathname !== "/") return new Response("{".repeat(MAX_COMMAND_BYTES + 1));
    return listing(url.searchParams.get("prefix") === realization ? [realization + padded + "1.json"] : []);
  });
  await assert.rejects(channel.readCommands({ realization: 0, custodian: 0 }), { message: "supervisor-carriage-list-malformed" });
  mode = "denied";
  await assert.rejects(channel.readCommands({ realization: 0, custodian: 0 }), { message: "supervisor-carriage-list-objects-v2-failed" });
  await assert.rejects(channel.writeTestimony(status), { message: "supervisor-carriage-put-object-failed" });
  await assert.rejects(channel.writePairingObject("../elsewhere", Buffer.from("bad")), /command-id-malformed/);
  mode = "oversized";
  assert.deepEqual(await channel.readCommands({ realization: 0, custodian: 0 }), [
    { lane: "realization", sequence: 1, command: null, commandId: "malformed-realization-1", kind: null },
  ]);
});

test("S3 retries transient faults, refreshes expiring role credentials and survives an IMDS outage while they last", async t => {
  let now = Date.parse("2026-12-11T12:00:00Z");
  let faults: Response[] = [];
  const { aws, channel } = await channelFixture(t, () => faults.shift(), () => now);
  faults = [new Response("<Error><Code>SlowDown</Code></Error>", { status: 503 })];
  await channel.writeTestimony(status);
  assert.equal(aws.sent.length, 2);
  assert.equal(aws.credentialReads, 1);

  now = Date.parse("2026-12-11T17:55:00Z");
  aws.imds(true);
  await channel.writeTestimony(status);
  assert.equal(aws.sent.at(-1)!.headers.get("x-amz-security-token"), "session-1");

  aws.imds(false);
  aws.expire("2026-12-12T00:00:00Z");
  await channel.writeTestimony(status);
  assert.equal(aws.credentialReads, 2);
  assert.equal(aws.sent.at(-1)!.headers.get("x-amz-security-token"), "session-2");

  faults = [new Response("<Error><Code>ExpiredToken</Code></Error>", { status: 400 })];
  await channel.writeTestimony(status);
  assert.equal(aws.credentialReads, 3);
  assert.equal(aws.sent.at(-1)!.headers.get("x-amz-security-token"), "session-3");

  now = Date.parse("2026-12-12T00:00:01Z");
  aws.imds(true);
  await assert.rejects(channel.writeTestimony(status), { message: "supervisor-carriage-put-object-failed" });
});

test("filesystem writes replace testimony and never overwrite a pairing capsule", async t => {
  const dir = await mkdtemp(join(tmpdir(), "fs-lane-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const channel = createFilesystemChannel(dir);
  assert.deepEqual(await channel.readCommands({ realization: 0, custodian: 0 }), []);
  await channel.writeTestimony(status);
  await channel.writeTestimony({ ...status, sequence: 2 });
  assert.deepEqual(JSON.parse(await readFile(join(dir, "supervisor/testimony.json"), "utf8")), { sequence: 2 });
  await channel.writePairingObject("a-command", Buffer.from("original"));
  await assert.rejects(channel.writePairingObject("a-command", Buffer.from("replacement")), { code: "EEXIST" });
  assert.equal(await readFile(join(dir, "supervisor/pairing/a-command.json"), "utf8"), "original");
  await assert.rejects(channel.writePairingObject("../elsewhere", Buffer.from("bad")));
});
