import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { ConfigError, loadConfig } from "../src/config.ts";
import { createPublicServer } from "../src/server.ts";
import { ALPHA, BETA, brokerFixture, MACHINE_DOMAIN } from "./broker-fixture.ts";
import { brokerEnv, listen, send } from "./fixtures.ts";

const CONSOLE = "https://console.example.test";

function intent() {
  const nonce = randomBytes(32).toString("base64url");
  return { nonce, digest: createHash("sha256").update(nonce).digest("base64url") };
}

function admitPath(digest: string, operation = "pair") {
  return `/_broker/admit?${new URLSearchParams({ operation, intent: digest })}`;
}

function admissionCode(location: string | undefined): string {
  const url = new URL(location!);
  assert.equal(url.origin + url.pathname, CONSOLE + "/");
  assert.equal(url.search, "");
  const fragment = new URLSearchParams(url.hash.slice(1));
  assert.deepEqual([...fragment.keys()], ["machine-admission"]);
  return fragment.get("machine-admission")!;
}

type Broker = Awaited<ReturnType<typeof brokerFixture>>;

function redeem(broker: Broker, form: Record<string, string>, options: { origin?: string; machineName?: string } = {}) {
  return broker.machine("/_broker/admission", {
    method: "POST",
    machineName: options.machineName,
    headers: { origin: options.origin ?? CONSOLE, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
}

test("a cold admission signs in at the platform and returns a single-use code to the console origin only", async (t) => {
  const broker = await brokerFixture(t);
  const { nonce, digest } = intent();
  const start = await broker.machine(admitPath(digest));
  assert.equal(start.status, 302);
  assert.ok(start.headers.location!.endsWith("#"));
  const authorize = new URL(start.headers.location!);
  assert.equal(authorize.pathname, "/oauth/authorize");
  const callback = await broker.callback(authorize);
  assert.ok(callback.headers.location!.endsWith("#"));
  const handoff = new URL(callback.headers.location!);
  const landed = await broker.machine(handoff.pathname + handoff.search);
  assert.equal(landed.status, 302);
  assert.equal(landed.headers.location, admitPath(digest) + "#");
  const cookie = landed.headers["set-cookie"]![0].split(";")[0];

  const returned = await broker.machine(admitPath(digest), { cookie });
  assert.equal(returned.status, 302);
  const code = admissionCode(returned.headers.location);
  assert.equal(returned.headers["set-cookie"], undefined);

  const confirmed = await redeem(broker, { code, intent: nonce });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.headers["access-control-allow-origin"], CONSOLE);
  assert.equal(confirmed.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(confirmed.body), { machineName: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", principalId: "member-alpha", operation: "pair" });
  assert.equal((await redeem(broker, { code, intent: nonce })).status, 400);
  assert.equal(broker.adeConnections(), 0);
});

test("a warm admission issues its code without a platform round trip", async (t) => {
  const broker = await brokerFixture(t);
  const session = await broker.signIn();
  const forms = broker.platform.forms.length;
  const { nonce, digest } = intent();
  const code = admissionCode((await broker.machine(admitPath(digest), { cookie: session.cookie })).headers.location);
  assert.equal(broker.platform.forms.length, forms);
  assert.equal((await redeem(broker, { code, intent: nonce })).status, 200);
});

test("confirmation is bound to the console origin, the tab's intent, the machine and a live session", async (t) => {
  const broker = await brokerFixture(t);
  broker.place(BETA);
  let current = (await broker.signIn()).cookie;
  const issue = async (machineName = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa") => {
    const { nonce, digest } = intent();
    const cookie = machineName === "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" ? current : (await broker.signIn(machineName)).cookie;
    const reply = await broker.machine(admitPath(digest), { cookie, machineName });
    return { nonce, code: admissionCode(reply.headers.location) };
  };

  const foreign = await issue();
  const refusedOrigin = await redeem(broker, { code: foreign.code, intent: foreign.nonce }, { origin: "https://attacker.example.test" });
  assert.equal(refusedOrigin.status, 403);
  assert.equal(refusedOrigin.headers["access-control-allow-origin"], undefined);
  assert.equal((await redeem(broker, { code: foreign.code, intent: foreign.nonce })).status, 200);

  const guessed = await issue();
  assert.equal((await redeem(broker, { code: guessed.code, intent: intent().nonce })).status, 400);
  assert.equal((await redeem(broker, { code: guessed.code, intent: guessed.nonce })).status, 400);

  const bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb = await issue("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  assert.equal((await redeem(broker, { code: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.code, intent: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.nonce })).status, 400);
  assert.equal((await redeem(broker, { code: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.code, intent: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.nonce }, { machineName: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" })).status, 200);

  const malformed = await issue();
  const forms: Array<Record<string, string>> = [{ code: malformed.code }, { code: malformed.code, intent: malformed.nonce, extra: "1" }];
  for (const form of forms) {
    assert.equal((await redeem(broker, form)).status, 400);
  }
  const query = await broker.machine("/_broker/admission?admitted=1", {
    method: "POST", headers: { origin: CONSOLE, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: malformed.code, intent: malformed.nonce }).toString(),
  });
  assert.equal(query.status, 404);
  assert.equal((await redeem(broker, { code: malformed.code, intent: malformed.nonce })).status, 200);

  const stale = await issue();
  broker.advance(60);
  assert.equal((await redeem(broker, { code: stale.code, intent: stale.nonce })).status, 400);

  current = (await broker.signIn()).cookie;
  const replaced = await issue();
  await broker.signIn();
  assert.equal((await redeem(broker, { code: replaced.code, intent: replaced.nonce })).status, 400);
  assert.equal(broker.adeConnections(), 0);
});

test("admission refuses the wrong member, revoked admission and malformed intents without signing in", async (t) => {
  const broker = await brokerFixture(t);
  broker.platform.behavior.principal = "member-other";
  const other = await broker.signIn();
  const { digest } = intent();
  const wrong = await broker.machine(admitPath(digest), { cookie: other.cookie });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.headers.location, undefined);

  broker.place(ALPHA, { holder_principal_id: "member-other" });
  const admitted = intent();
  const code = admissionCode((await broker.machine(admitPath(admitted.digest), { cookie: other.cookie })).headers.location);
  broker.place(ALPHA);
  assert.equal((await redeem(broker, { code, intent: admitted.nonce })).status, 400);

  const forms = broker.platform.forms.length;
  for (const path of [
    admitPath(digest, "open"),
    admitPath("short"),
    `${admitPath(digest)}&return=https://attacker.example.test/`,
    `/_broker/admit?operation=pair&intent=${digest}&intent=${digest}`,
  ]) {
    const reply = await broker.machine(path);
    assert.equal(reply.status, 400);
    assert.equal(reply.headers.location, undefined);
  }
  assert.equal((await broker.machine(admitPath(digest), { method: "POST" })).status, 404);
  assert.equal(broker.platform.forms.length, forms);
});

test("an unadmitted pairing link restarts at the console and never enters platform sign-in", async (t) => {
  const broker = await brokerFixture(t);
  for (const path of ["/pair", "/pair?from=copy"]) {
    for (const method of ["GET", "HEAD"]) {
      const reply = await broker.machine(path, { method });
      assert.equal(reply.status, 302);
      assert.equal(reply.headers.location, `${CONSOLE}/#machine-pairing=restart&machine=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`);
    }
  }
  assert.equal(broker.platform.requests.filter((path) => path.startsWith("/oauth/token")).length, 0);
  assert.equal(broker.adeConnections(), 0);

  const session = await broker.signIn();
  const warm = await broker.machine("/pair", { cookie: session.cookie });
  assert.equal(warm.status, 401);
  assert.equal(warm.body, "ade-pairing-required");
  assert.equal(broker.adeRequests.at(-1)?.path, "/pair");
});

test("a broker restart between admission and pairing restarts cleanly with a fresh intent", async (t) => {
  const broker = await brokerFixture(t);
  const session = await broker.signIn();
  const before = intent();
  const code = admissionCode((await broker.machine(admitPath(before.digest), { cookie: session.cookie })).headers.location);

  const port = await listen(t, createPublicServer(broker.config, broker.addresses, broker.oauth, broker.now));
  const restarted = (path: string, options: { method?: string; cookie?: string; headers?: Record<string, string>; body?: string } = {}) =>
    send(port, path, {
      method: options.method, body: options.body,
      headers: { host: `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.${MACHINE_DOMAIN}`, ...(options.cookie ? { cookie: options.cookie } : {}), ...options.headers },
    });

  const lost = await restarted("/_broker/admission", {
    method: "POST", headers: { origin: CONSOLE, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, intent: before.nonce }).toString(),
  });
  assert.equal(lost.status, 400);
  const pair = await restarted("/pair", { cookie: session.cookie });
  assert.equal(pair.status, 302);
  assert.equal(pair.headers.location, `${CONSOLE}/#machine-pairing=restart&machine=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`);

  const after = intent();
  const cold = await restarted(admitPath(after.digest), { cookie: session.cookie });
  assert.equal(new URL(cold.headers.location!).pathname, "/oauth/authorize");
});

test("the console return is the configured console origin, never one embedding the machine", () => {
  assert.equal(loadConfig(brokerEnv()).consoleOrigin, CONSOLE);
  for (const value of ["https://{machineName}.console.example.test/machine", "https://console.example.test/m/{machineName}#x"]) {
    assert.throws(() => loadConfig(brokerEnv({ BROKER_CONSOLE_MACHINE_URL: value })), new ConfigError("BROKER_CONSOLE_MACHINE_URL"));
  }
});
