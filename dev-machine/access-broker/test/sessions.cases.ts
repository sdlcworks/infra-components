import assert from "node:assert/strict";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BETA, brokerFixture, openUpgrade, PAIRING } from "./broker-fixture.ts";
import { ACCESS_TOKEN, REFRESH_TOKEN } from "./platform-fixture.ts";

test("the one-time handoff restores a machine-local page after sign-in", async (t) => {
  const broker = await brokerFixture(t);
  const selected = "/threads/environment-5/thread_9";
  for (const [requested, expected] of [[selected, selected + "#"], ["//other.example/page", "/#"], ["/other?ticket=private", "/#"]]) {
    const ticket = await broker.handoff(await broker.begin("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", requested));
    const handoff = ticket.pathname + ticket.search;
    const result = await broker.machine(handoff);
    assert.equal(result.status, 302);
    assert.equal(result.headers.location, expected);
    assert.equal((await broker.machine(handoff)).status, 400);
  }
});

test("cookies, handoffs and replacement sessions stay bound to their machine name", async (t) => {
  const broker = await brokerFixture(t);
  broker.place(BETA);
  const first = await broker.signIn();
  assert.equal((await broker.machine("/", { machineName: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", cookie: first.paired })).status, 302);
  const handoff = await broker.handoff(await broker.begin());
  const path = handoff.pathname + handoff.search;
  assert.equal((await broker.machine(path, { machineName: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" })).status, 400);
  assert.equal((await broker.machine(path)).status, 302);
  assert.equal((await broker.machine(path)).status, 400);
  assert.equal((await broker.machine("/", { cookie: first.paired })).status, 302);
  const late = await broker.handoff(await broker.begin());
  broker.advance(30);
  assert.equal((await broker.machine(late.pathname + late.search)).status, 400);
  assert.equal(broker.adeConnections(), 0);
});

test("OAuth state is one-shot and expired, unknown and denied sign-ins use the fixed page", async (t) => {
  const broker = await brokerFixture(t);
  const authorization = await broker.begin();
  assert.equal((await broker.callback(authorization)).status, 302);
  const replay = await broker.callback(authorization);
  assert.equal(replay.status, 400);
  assert.equal(replay.body, "This sign-in link has expired. Return to your machine and try again.");
  const expired = await broker.begin();
  broker.advance(600);
  assert.equal((await broker.callback(expired)).body, replay.body);
  assert.equal((await broker.apex("/_broker/callback?state=unknown&code=approved")).body, replay.body);
  const denied = await broker.begin();
  const state = denied.searchParams.get("state");
  assert.equal((await broker.apex(`/_broker/callback?state=${state}&error=access_denied`)).body, replay.body);
  assert.equal((await broker.callback(denied)).status, 400);
  assert.equal((await broker.apex("/anything-else")).status, 404);
  assert.equal(broker.platform.forms.length, 1);
});

test("revoking the platform grant ends admission on renewal and closes its active upgrade", { timeout: 5000 }, async (t) => {
  const broker = await brokerFixture(t);
  const session = await broker.signIn();
  const upgraded = await openUpgrade(t, broker.port, { cookie: session.paired });
  await upgraded.readUntil("101 Switching Protocols");
  const closed = once(upgraded.socket, "close");
  broker.platform.behavior.refreshStatus = 400;
  broker.advance(120);
  const result = await broker.machine("/", { cookie: session.paired });
  assert.equal(result.status, 302);
  assert.equal(new URL(result.headers.location!).pathname, "/oauth/authorize");
  await closed;
  assert.equal(broker.adeRequests.length, 0);
  assert.equal((await broker.machine("/", { cookie: session.paired })).status, 302);
  assert.equal(broker.platform.forms.filter((form) => form.get("grant_type") === "refresh_token").length, 1);
});

test("a platform outage permits the session until access expires or renewal succeeds", async (t) => {
  const broker = await brokerFixture(t);
  const session = await broker.signIn();
  broker.platform.behavior.refreshStatus = 503;
  broker.advance(120);
  assert.equal((await broker.machine("/", { cookie: session.paired })).status, 200);
  assert.equal(broker.adeRequests.length, 1);
  broker.advance(60);
  const expired = await broker.machine("/", { cookie: session.paired });
  assert.equal(expired.status, 302);
  assert.equal(new URL(expired.headers.location!).pathname, "/oauth/authorize");
  assert.equal(broker.adeRequests.length, 1);
});

test("concurrent requests share one renewal and use the rotated refresh credential", async (t) => {
  const broker = await brokerFixture(t);
  const session = await broker.signIn();
  broker.advance(120);
  broker.platform.behavior.refreshDelay = delay(50);
  const results = await Promise.all([
    broker.machine("/first", { cookie: session.paired }),
    broker.machine("/second", { cookie: session.paired }),
  ]);
  assert.deepEqual(results.map(({ status }) => status), [200, 200]);
  assert.equal(broker.platform.forms.length, 2);
  broker.advance(120);
  assert.equal((await broker.machine("/third", { cookie: session.paired })).status, 200);
  assert.equal(broker.platform.forms[2].get("refresh_token"), REFRESH_TOKEN + "-renewed");
});

test("after admitted traffic, only public registration metadata exists in the state directory", async (t) => {
  const broker = await brokerFixture(t);
  const session = await broker.signIn();
  assert.equal((await broker.machine("/", { cookie: session.paired })).status, 200);
  assert.deepEqual(await readdir(broker.config.stateDir), ["client.json"]);
  const record = await readFile(join(broker.config.stateDir, "client.json"), "utf8");
  for (const credential of [
    ACCESS_TOKEN, REFRESH_TOKEN, PAIRING, session.id, session.ticket, "never-store-this-registration-credential",
  ]) {
    assert.ok(!record.includes(credential));
  }
  assert.deepEqual(Object.keys(JSON.parse(record)).sort(), ["clientId", "redirectUri", "registeredAt"]);
});
