import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { EdgeCredential, edgeHostOf, PlatformAddressBook } from "../src/addresses.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { ADDRESS_TTL_MS, EDGE_CREDENTIAL_STATE_FILE } from "../src/constants.ts";
import { discover } from "../src/discovery.ts";
import { ALPHA, brokerFixture, GHOST, MACHINE_DOMAIN } from "./broker-fixture.ts";
import { brokerEnv } from "./fixtures.ts";
import {
  EDGE_ACCESS_TOKEN, EDGE_CLIENT_ID, EDGE_REFRESH_TOKEN, platformEnv, platformFixture, REFRESH_TOKEN,
  type RunAddressRecord,
} from "./platform-fixture.ts";

const CONSOLE = "https://console.example.test";

test("broker configuration requires every setting and validates origins, ports and trust networks", () => {
  for (const key of Object.keys(brokerEnv())) {
    assert.throws(() => loadConfig(brokerEnv({ [key]: undefined })), new ConfigError(key));
  }
  const invalid = {
    BROKER_APEX_ORIGIN: "http://broker.example.test",
    BROKER_MACHINE_DOMAIN: "x.example.test/path",
    PLATFORM_ORIGIN: "http://platform.example.test",
    BROKER_LISTEN_PORT: "65536",
    BROKER_TRUSTED_FRONT_CIDRS: "10.0.0.0/33",
    BROKER_CONSOLE_MACHINE_URL: "https://console.example.test/machines",
  };
  for (const [key, value] of [...Object.entries(invalid),
    ["BROKER_APEX_ORIGIN", "https:broker.example.test"],
    ["BROKER_CONSOLE_MACHINE_URL", "https://console.example.test/\n{machineName}"],
    ["BROKER_CLIENT_ID", "sdlc machine broker"],
  ]) {
    assert.throws(() => loadConfig(brokerEnv({ [key]: value })), new ConfigError(key));
  }
});

test("the broker recognizes configured IPv4 and IPv6 front addresses", () => {
  const config = loadConfig(brokerEnv());
  assert.equal(config.isTrustedFront("10.1.2.3"), true);
  assert.equal(config.isTrustedFront("::ffff:10.1.2.3"), true);
  assert.equal(config.isTrustedFront("2001:db8::123"), true);
  assert.equal(config.isTrustedFront("11.1.2.3"), false);
  assert.equal(config.isTrustedFront("2001:db9::123"), false);
});

test("a host is the door by its 32-hex name, a preview by port and settled name, or nothing", () => {
  const at = (label: string) => edgeHostOf(`${label}.${MACHINE_DOMAIN}`, MACHINE_DOMAIN);
  assert.deepEqual(at(ALPHA), { family: "door", edgeName: ALPHA });
  for (const [label, port, previewName] of [
    ["3000-calm-otter", 3000, "calm-otter"], ["1024-x", 1024, "x"], ["5173-123", 5173, "123"],
    [`65535-${"a".repeat(57)}`, 65535, "a".repeat(57)], [`3000-${"a".repeat(33)}`, 3000, "a".repeat(33)],
  ] as const) {
    assert.deepEqual(at(label), { family: "preview", previewName, port }, label);
  }
  for (const label of [
    `3000-${ALPHA}`, `3000-${"a".repeat(58)}`, "3000-3001-x", "1023-x", "65536-x", "03000-x",
    "3000-", "3000--x", "3000-x-", "3000-Calm", "3000", "x.3000-calm-otter",
    `x.${ALPHA}`, ALPHA.toUpperCase(), ALPHA.slice(1), "alpha",
  ]) {
    assert.equal(at(label), null, label);
  }
  for (const host of ["3000-calm-otter.other.test", `${ALPHA}.other.test`, MACHINE_DOMAIN]) {
    assert.equal(edgeHostOf(host, MACHINE_DOMAIN), null, host);
  }
});

test("a dashed label that no port leads is a named preview, whole and unsplit", () => {
  const at = (label: string) => edgeHostOf(`${label}.${MACHINE_DOMAIN}`, MACHINE_DOMAIN);
  for (const label of ["web-calm-otter", "calm-otter", "a-b", "v2-3000-x", `${"a".repeat(31)}-${"b".repeat(31)}`]) {
    assert.deepEqual(at(label), { family: "named", label }, label);
  }
  assert.deepEqual(at("3000-calm-otter"), { family: "preview", previewName: "calm-otter", port: 3000 });
  for (const label of ["web", "80-calm-otter", "03000-x", "99999-x", "3000-3001-x", "-web-x", "web-x-", "web_x-y", `${"a".repeat(32)}-${"b".repeat(31)}`]) {
    assert.equal(at(label), null, label);
  }
});

test("routes an edge name to the platform-registered private address", async (t) => {
  const broker = await brokerFixture(t);
  const session = await broker.signIn();
  const reply = await broker.machine("/private", { cookie: session.paired });
  assert.equal(reply.status, 200);
  assert.equal(broker.adeRequests.at(-1)?.path, "/private");
  const read = broker.platform.addressReads.at(-1)!;
  assert.equal(read.authorization, `Bearer ${EDGE_ACCESS_TOKEN}`);
  assert.deepEqual(read.body, { edge_name: ALPHA });
});

test("an absent run is a named 404", async (t) => {
  const broker = await brokerFixture(t);
  for (const path of ["/", "/oauth/token", "/_broker/admit"]) {
    const reply = await broker.machine(path, { machineName: GHOST, method: path === "/oauth/token" ? "POST" : "GET" });
    assert.equal(reply.status, 404, path);
    assert.equal(reply.body, "run-address-absent");
    assert.equal(reply.headers.location, undefined);
  }
  assert.equal(broker.adeConnections(), 0);
});

test("platform unavailability is a named 503 and nothing is forwarded", async (t) => {
  const broker = await brokerFixture(t);
  const session = await broker.signIn();
  broker.advance(ADDRESS_TTL_MS / 1000);
  broker.platform.behavior.addressStatus = 502;
  for (const options of [{ cookie: session.paired }, { method: "POST", headers: { origin: CONSOLE, authorization: "Bearer ade" } }]) {
    const reply = await broker.machine("/private", options);
    assert.equal(reply.status, 503);
    assert.equal(reply.body, "edge-platform-unavailable");
  }
  broker.platform.behavior.addressStatus = 200;
  broker.platform.addresses.set(ALPHA, { ...broker.run, private_address: { host: "203.0.113.7", port: 22 } });
  assert.equal((await broker.machine("/private", { cookie: session.paired })).status, 503);
  assert.equal(broker.adeConnections(), 0);
});

const RECORD: RunAddressRecord = {
  edge_name: ALPHA, run_id: "run-1", organization_id: "org-1", holder_principal_id: "holder-1",
  private_address: { host: "10.0.0.5", port: 3773 },
};
const PREVIEW: RunAddressRecord = { ...RECORD, preview_name: "calm-otter" };
const NAMED: RunAddressRecord = { ...PREVIEW, named_preview: "web-calm-otter", app_name: "web" };

test("a cached address expires after ADDRESS_TTL_MS", async (t) => {
  const platform = await platformFixture(t);
  let now = 0;
  const book = new PlatformAddressBook(platform.origin, { current: async () => EDGE_ACCESS_TOKEN }, undefined, () => now);
  platform.addresses.set(ALPHA, RECORD);
  assert.deepEqual(await book.resolve("edge_name", ALPHA), {
    runId: "run-1", organizationId: "org-1", holderPrincipalId: "holder-1", scheme: "http", host: "10.0.0.5", port: 3773,
  });
  platform.addresses.delete(ALPHA);
  now = ADDRESS_TTL_MS - 1;
  assert.equal(typeof await book.resolve("edge_name", ALPHA), "object");
  now = ADDRESS_TTL_MS;
  assert.equal(await book.resolve("edge_name", ALPHA), "absent");
  platform.behavior.addressStatus = 500;
  now += ADDRESS_TTL_MS;
  assert.equal(await book.resolve("edge_name", ALPHA), "unavailable");
  assert.equal(platform.addressReads.length, 3);
});

test("a preview ask carries only the preview name and is checked only against it", async (t) => {
  const platform = await platformFixture(t);
  const book = new PlatformAddressBook(platform.origin, { current: async () => EDGE_ACCESS_TOKEN }, undefined, () => 0);
  platform.previews.set("calm-otter", PREVIEW);
  const resolved = await book.resolve("preview_name", "calm-otter");
  assert.deepEqual(resolved, {
    runId: "run-1", organizationId: "org-1", holderPrincipalId: "holder-1", scheme: "http", host: "10.0.0.5", port: 3773,
  });
  assert.deepEqual(platform.addressReads.at(-1)!.body, { preview_name: "calm-otter" });
  for (const preview_name of [undefined, "calm-badger", ALPHA]) {
    platform.previews.set("sly-fox", { ...PREVIEW, preview_name });
    assert.equal(await book.resolve("preview_name", "sly-fox"), "unavailable", String(preview_name));
  }
  platform.previews.set("sly-fox", { ...PREVIEW, edge_name: "sly-fox", preview_name: undefined });
  assert.equal(await book.resolve("preview_name", "sly-fox"), "unavailable");
});

test("answers are kept by the key and name asked, and absence is forgotten as fast as presence", async (t) => {
  const platform = await platformFixture(t);
  let now = 0;
  const book = new PlatformAddressBook(platform.origin, { current: async () => EDGE_ACCESS_TOKEN }, undefined, () => now);
  platform.addresses.set(ALPHA, PREVIEW);
  assert.equal(await book.resolve("preview_name", "calm-otter"), "absent");
  assert.equal(typeof await book.resolve("edge_name", ALPHA), "object");
  platform.previews.set("calm-otter", PREVIEW);
  now = ADDRESS_TTL_MS - 1;
  assert.equal(await book.resolve("preview_name", "calm-otter"), "absent");
  assert.equal(platform.addressReads.length, 2);
  now = ADDRESS_TTL_MS;
  assert.equal(typeof await book.resolve("preview_name", "calm-otter"), "object");
  platform.previews.delete("calm-otter");
  now += ADDRESS_TTL_MS;
  assert.equal(await book.resolve("preview_name", "calm-otter"), "absent");
});

test("a named ask carries the whole label and accepts only a split that rebuilds it", async (t) => {
  const platform = await platformFixture(t);
  const book = new PlatformAddressBook(platform.origin, { current: async () => EDGE_ACCESS_TOKEN }, undefined, () => 0);
  platform.labels.set("web-calm-otter", NAMED);
  assert.deepEqual(await book.resolve("named_preview", "web-calm-otter"), {
    runId: "run-1", organizationId: "org-1", holderPrincipalId: "holder-1", scheme: "http", host: "10.0.0.5", port: 3773, appName: "web",
  });
  assert.deepEqual(platform.addressReads.at(-1)!.body, { named_preview: "web-calm-otter" });
  for (const patch of [
    { named_preview: undefined }, { named_preview: "api-calm-otter" }, { app_name: undefined }, { app_name: "api" },
    { preview_name: undefined }, { preview_name: "otter" },
  ]) {
    platform.labels.set("web-sly-fox", { ...NAMED, named_preview: "web-sly-fox", preview_name: "sly-fox", ...patch });
    assert.equal(await book.resolve("named_preview", "web-sly-fox"), "unavailable", JSON.stringify(patch));
  }
});

test("named answers are kept by the whole label, and absence heals as fast as presence", async (t) => {
  const platform = await platformFixture(t);
  let now = 0;
  const book = new PlatformAddressBook(platform.origin, { current: async () => EDGE_ACCESS_TOKEN }, undefined, () => now);
  platform.previews.set("calm-otter", PREVIEW);
  platform.labels.set("web-calm-otter", NAMED);
  assert.equal(typeof await book.resolve("named_preview", "web-calm-otter"), "object");
  assert.equal(await book.resolve("named_preview", "api-calm-otter"), "absent");
  await book.resolve("preview_name", "calm-otter");
  await book.resolve("named_preview", "web-calm-otter");
  assert.equal(platform.addressReads.length, 3);
  platform.labels.set("api-calm-otter", { ...NAMED, named_preview: "api-calm-otter", app_name: "api" });
  now = ADDRESS_TTL_MS;
  assert.equal(typeof await book.resolve("named_preview", "api-calm-otter"), "object");
});

test("a non-holder navigation is refused", async (t) => {
  const broker = await brokerFixture(t);
  broker.platform.behavior.principal = "member-other";
  const other = await broker.signIn();
  const reply = await broker.machine("/", { cookie: other.paired });
  assert.equal(reply.status, 403);
  assert.equal(broker.adeConnections(), 0);
});

test("a host outside the machine domain is refused", async (t) => {
  const broker = await brokerFixture(t);
  const reads = broker.platform.addressReads.length;
  for (const host of [`${ALPHA}.elsewhere.test`, `alpha.${MACHINE_DOMAIN}`, `x.${ALPHA}.${MACHINE_DOMAIN}`, "127.0.0.1"]) {
    const reply = await broker.machine("/", { headers: { host } });
    assert.equal(reply.status, 404, host);
  }
  assert.equal(broker.platform.addressReads.length, reads);
  assert.equal(broker.adeConnections(), 0);
});

test("credentialed token exchange is forwarded without an edge session", async (t) => {
  const broker = await brokerFixture(t);
  const reply = await broker.machine("/oauth/token", {
    method: "POST", cookie: "pairing=fake-ade-pairing-only", body: "subject_token=one-time",
    headers: { origin: CONSOLE, "content-type": "application/x-www-form-urlencoded" },
  });
  assert.equal(reply.status, 200);
  assert.equal(broker.adeRequests.at(-1)?.path, "/oauth/token");
});

test("the edge credential renews unattended and keeps its rotated handle", async (t) => {
  const platform = await platformFixture(t);
  const config = loadConfig(platformEnv(platform));
  const discovered = await discover(config.platformOrigin);
  let now = Date.UTC(3000, 0, 1);
  const credential = await EdgeCredential.load(config.edgeCredentialFile, config.stateDir, discovered, undefined, () => now);
  const [first, second] = await Promise.all([credential.current(), credential.current()]);
  assert.equal(first, second);
  assert.equal(platform.forms.length, 1);
  assert.equal(platform.forms[0].get("grant_type"), "refresh_token");
  assert.equal(platform.forms[0].get("client_id"), EDGE_CLIENT_ID);
  assert.equal(platform.forms[0].get("refresh_token"), EDGE_REFRESH_TOKEN);
  const kept = JSON.parse(await readFile(join(config.stateDir, EDGE_CREDENTIAL_STATE_FILE), "utf8"));
  assert.equal(kept.refresh_token, REFRESH_TOKEN + "-renewed");
  const restarted = await EdgeCredential.load(config.edgeCredentialFile, config.stateDir, discovered, undefined, () => now);
  assert.equal(await restarted.current(), first);
  now += 180_000;
  await restarted.current();
  assert.equal(platform.forms[1].get("refresh_token"), REFRESH_TOKEN + "-renewed");
  await writeFile(config.edgeCredentialFile, JSON.stringify({
    refresh_token: "edge-fresh-chain", client_id: EDGE_CLIENT_ID, chain_root_id: "chain-2",
  }));
  now += 180_000;
  const reseeded = await EdgeCredential.load(config.edgeCredentialFile, config.stateDir, discovered, undefined, () => now);
  await reseeded.current();
  assert.equal(platform.forms[2].get("refresh_token"), "edge-fresh-chain");
});

test("a lapsed edge credential makes routing a named 503, never a cached forward", async (t) => {
  const platform = await platformFixture(t);
  const config = loadConfig(platformEnv(platform));
  let now = Date.UTC(3000, 0, 1);
  const credential = await EdgeCredential.load(
    config.edgeCredentialFile, config.stateDir, await discover(config.platformOrigin), undefined, () => now,
  );
  const book = new PlatformAddressBook(platform.origin, credential, undefined, () => now);
  platform.behavior.refreshStatus = 400;
  platform.addresses.set(ALPHA, {
    edge_name: ALPHA, run_id: "run-1", organization_id: "org-1", holder_principal_id: "holder-1",
    private_address: { host: "10.0.0.5", port: 3773 },
  });
  assert.equal(await book.resolve("edge_name", ALPHA), "unavailable");
  assert.equal(platform.addressReads.length, 0);
});

test("provision domains are optional, normalized, and refused when malformed", () => {
  assert.deepEqual(loadConfig(brokerEnv()).provisionDomains, []);
  assert.deepEqual(loadConfig(brokerEnv({ SDLC_MACHINE_PROVISION_DOMAINS: "" })).provisionDomains, []);
  assert.deepEqual(loadConfig(brokerEnv({ SDLC_MACHINE_PROVISION_DOMAINS: ".e2b.app, Sandbox.Example.Test" })).provisionDomains, ["e2b.app", "sandbox.example.test"]);
  for (const value of ["e2b..app", "*.e2b.app", "e2b.app/x", "app", ".e2b.app,", "10.0.0.0"])
    assert.throws(() => loadConfig(brokerEnv({ SDLC_MACHINE_PROVISION_DOMAINS: value })), new ConfigError("SDLC_MACHINE_PROVISION_DOMAINS"));
});

const at = (address: { scheme?: string; host: string; port: unknown }) => ({
  edge_name: ALPHA, run_id: "run-1", organization_id: "org-1", holder_principal_id: "holder-1", private_address: address,
});

test("an https run address is admitted only inside a recognized provision domain at port 443", async (t) => {
  const platform = await platformFixture(t);
  let now = 0;
  const book = new PlatformAddressBook(
    platform.origin, { current: async () => EDGE_ACCESS_TOKEN }, undefined, () => now, ["provision.example.test"],
  );
  platform.addresses.set(ALPHA, at({ scheme: "https", host: "6768-sbx.provision.example.test", port: 443 }));
  assert.deepEqual(await book.resolve("edge_name", ALPHA), {
    runId: "run-1", organizationId: "org-1", holderPrincipalId: "holder-1",
    scheme: "https", host: "6768-sbx.provision.example.test", port: 443,
  });
  for (const address of [
    { scheme: "https", host: "6768-sbx.elsewhere.test", port: 443 },
    { scheme: "https", host: "6768-sbxprovision.example.test", port: 443 },
    { scheme: "https", host: "provision.example.test", port: 443 },
    { scheme: "https", host: "6768-SBX.provision.example.test", port: 443 },
    { scheme: "https", host: "6768-sbx.provision.example.test.", port: 443 },
    { scheme: "https", host: "6768-sbx.provision.example.test", port: 8443 },
    { scheme: "https", host: "6768-sbx.provision.example.test", port: "443" },
    { scheme: "https", host: "10.0.0.5", port: 443 },
    { scheme: "ftp", host: "10.0.0.5", port: 3773 },
    { scheme: "http", host: "6768-sbx.provision.example.test", port: 443 },
  ]) {
    platform.addresses.set(ALPHA, at(address));
    now += ADDRESS_TTL_MS;
    assert.equal(await book.resolve("edge_name", ALPHA), "unavailable", JSON.stringify(address));
  }
  platform.addresses.set(ALPHA, at({ scheme: "http", host: "10.0.0.5", port: 3773 }));
  now += ADDRESS_TTL_MS;
  assert.equal((await book.resolve("edge_name", ALPHA) as { scheme: string }).scheme, "http");
});

test("without provision domains every https run address is refused", async (t) => {
  const platform = await platformFixture(t);
  const book = new PlatformAddressBook(platform.origin, { current: async () => EDGE_ACCESS_TOKEN }, undefined, () => 0);
  platform.addresses.set(ALPHA, at({ scheme: "https", host: "6768-sbx.provision.example.test", port: 443 }));
  assert.equal(await book.resolve("edge_name", ALPHA), "unavailable");
});
