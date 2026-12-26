import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { brokerFixture, ALPHA, APEX_HOST, GHOST } from "./broker-fixture.ts";
import { listen } from "./fixtures.ts";

test("anonymous reads redirect to consent and anonymous writes receive an empty refusal", async (t) => {
  const broker = await brokerFixture(t);
  for (const method of ["GET", "HEAD"]) {
    const response = await broker.machine("/.well-known/t3/environment", { method });
    assert.equal(response.status, 302);
    assert.equal(new URL(response.headers.location!).pathname, "/oauth/authorize");
  }
  const refused = await broker.machine("/private", { method: "POST", body: "never forward" });
  assert.equal(refused.status, 401);
  assert.equal(refused.body, "");
  assert.equal(broker.adeConnections(), 0);
});

test("the broker refuses the wrong principal and the machine judges its own pairing", async (t) => {
  const broker = await brokerFixture(t);
  broker.platform.behavior.principal = "member-other";
  const other = await broker.signIn();
  const unauthorized = await broker.machine("/private", { cookie: other.paired });
  assert.equal(unauthorized.status, 403);
  assert.equal(unauthorized.body, "This machine belongs to another member.");
  assert.equal(broker.adeConnections(), 0);

  broker.platform.behavior.principal = broker.run.holder_principal_id;
  const session = await broker.signIn();
  const unpaired = await broker.machine("/private", { cookie: session.cookie });
  assert.equal(unpaired.status, 401);
  assert.equal(unpaired.body, "ade-pairing-required");
  const admitted = await broker.machine("/.well-known/t3/environment?view=direct", { cookie: session.paired });
  assert.equal(admitted.status, 200);
  assert.equal(admitted.body, "ade");
  assert.equal(broker.adeRequests.at(-1)?.path, "/.well-known/t3/environment?view=direct");
});

test("an absent run and an unknown name are the same named refusal for everyone", async (t) => {
  const broker = await brokerFixture(t);
  broker.platform.behavior.principal = "member-other";
  const other = await broker.signIn();
  broker.vacate(ALPHA);
  const tokenRequests = broker.platform.forms.length;
  broker.advance(120);
  for (const cookie of [undefined, other.paired]) {
    const retired = await broker.machine("/", { cookie });
    assert.equal(retired.body, "run-address-absent");
    const unknown = await broker.machine("/", { cookie, machineName: GHOST });
    assert.equal(retired.status, 404);
    assert.equal(unknown.status, 404);
    assert.equal(retired.body, unknown.body);
    assert.equal(retired.headers.location, undefined);
  }
  assert.equal(broker.platform.forms.length, tokenRequests);
  assert.equal(broker.adeConnections(), 0);
});

test("unreachable private addresses convey the member to the console", async (t) => {
  const broker = await brokerFixture(t);
  const session = await broker.signIn();
  const unused = createServer();
  const port = await listen(t, unused);
  await new Promise<void>((resolve) => unused.close(() => resolve()));
  broker.place(ALPHA, { private_address: { host: "127.0.0.1", port } });
  const result = await broker.machine("/", { cookie: session.paired });
  assert.equal(result.status, 302);
  assert.equal(result.headers.location, "https://console.example.test/machines/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa#");
});

test("only the configured front can supply the forwarded host and protocol", async (t) => {
  const untrusted = await brokerFixture(t);
  const session = await untrusted.signIn();
  const injected = await untrusted.machine("/", {
    cookie: session.paired, headers: { "x-forwarded-host": APEX_HOST, "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.44" },
  });
  assert.equal(injected.status, 200);
  assert.equal(untrusted.adeRequests[0].headers["x-forwarded-host"], "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.machine.example.test");
  assert.equal(untrusted.adeRequests[0].headers["x-forwarded-proto"], "http");
  assert.equal(untrusted.adeRequests[0].headers["x-forwarded-for"], "127.0.0.1");

  const trusted = await brokerFixture(t, { BROKER_TRUSTED_FRONT_CIDRS: "127.0.0.1/32" });
  const admitted = await trusted.signIn();
  const throughFront = await trusted.machine("/", {
    cookie: admitted.paired,
    headers: { host: "private-edge", "x-forwarded-host": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.machine.example.test", "x-forwarded-proto": "https" },
  });
  assert.equal(throughFront.status, 200);
  assert.equal(trusted.adeRequests[0].headers["x-forwarded-host"], "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.machine.example.test");
  assert.equal(trusted.adeRequests[0].headers["x-forwarded-proto"], "https");
});

test("a holder change reaches the edge within one address lifetime", async (t) => {
  const broker = await brokerFixture(t);
  const holder = await broker.signIn();
  assert.equal((await broker.machine("/private", { cookie: holder.paired })).status, 200);
  broker.place(ALPHA, { holder_principal_id: "member-next" });
  assert.equal((await broker.machine("/private", { cookie: holder.paired })).status, 403);
  assert.equal(broker.adeRequests.length, 1);
});
