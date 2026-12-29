// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { CognitionLease } from "./lease.ts";
import { PlatformRefused } from "../platform/cli.ts";
import { createCognitionRelay, lapsedMessage, RENEWING_MESSAGE, serveCognitionRelay } from "./relay.ts";
import type { CanonicalFacet } from "./seed.ts";

const STAND_IN = "sdlc-lease-test";
const DEAD_KEY_BODY = JSON.stringify({ error: { message: "User not found.", code: 401 } });
const facet = (token: string): CanonicalFacet => ({ provider: "openrouter", access_token: token, expires_at_unix: Math.floor(Date.now() / 1000) + 3600 });
type Asked = { url: string; headers: IncomingHttpHeaders; body: string };

async function world(t: TestContext, live: string[], renew: () => Promise<CanonicalFacet>, answer?: (res: ServerResponse) => void) {
  const asked: Asked[] = [];
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; }).on("end", () => {
      asked.push({ url: req.url!, headers: req.headers, body });
      if (!live.includes(req.headers.authorization ?? "")) {
        res.writeHead(401, { "content-type": "application/json" }).end(DEAD_KEY_BODY);
        return;
      }
      if (answer) answer(res);
      else res.writeHead(200, { "content-type": "text/plain" }).end("answered");
    });
  });
  await new Promise<void>(resolve => { provider.listen(0, "127.0.0.1", resolve); });
  const lease = new CognitionLease({ renew, now: Date.now, report: () => {}, patience: 20 });
  lease.deliver(facet("sk-1"));
  const stop = new AbortController();
  t.after(() => { stop.abort(); provider.close(); provider.closeAllConnections(); });
  const origin = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  const { baseUrl } = await serveCognitionRelay(createCognitionRelay(STAND_IN, lease, origin), STAND_IN, stop.signal);
  const call = (key = STAND_IN) => fetch(baseUrl + "/chat/completions?x=1", { method: "POST", headers: { authorization: "Bearer " + key }, body: "{\"model\":\"m\"}" });
  return { asked, lease, call, baseUrl };
}

test("a call presenting the stand-in reaches the provider under the held lease, unchanged otherwise", async t => {
  const { asked, call } = await world(t, ["Bearer sk-1"], () => assert.fail("renewed"));
  const response = await call();
  assert.equal(await response.text(), "answered");
  assert.equal(response.headers.get("content-type"), "text/plain");
  assert.deepEqual([asked[0]!.url, asked[0]!.headers.authorization, asked[0]!.body], ["/api/v1/chat/completions?x=1", "Bearer sk-1", "{\"model\":\"m\"}"]);
});

test("a dead key is renewed and the same call is answered without the caller seeing it", async t => {
  const { asked, lease, call } = await world(t, ["Bearer sk-2"], async () => facet("sk-2"));
  const response = await call();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "answered");
  assert.deepEqual(asked.map(({ headers, body }) => [headers.authorization, body]), [["Bearer sk-1", "{\"model\":\"m\"}"], ["Bearer sk-2", "{\"model\":\"m\"}"]]);
  assert.equal(lease.standing()?.standing, "met");
});

test("an answer already streaming under the old key is finished after a renewal", async t => {
  let open: ServerResponse | undefined;
  const { lease, call } = await world(t, ["Bearer sk-1"], () => assert.fail("renewed"), res => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: first\n\n");
    open = res;
  });
  const response = await call();
  lease.deliver(facet("sk-2"));
  open!.end("data: last\n\n");
  assert.equal(await response.text(), "data: first\n\ndata: last\n\n");
});

test("while the renewal is unanswered the caller hears so as a retryable refusal", async t => {
  const { call } = await world(t, [], () => new Promise(() => {}));
  const response = await call();
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { message: RENEWING_MESSAGE, code: 503 } });
});

test("a refused renewal is named, never the provider's own words", async t => {
  const { call } = await world(t, [], async () => { throw new PlatformRefused("provided_cognition_exhausted"); });
  const response = await call();
  assert.equal(response.status, 401);
  const { error } = await response.json() as { error: { message: string } };
  assert.equal(error.message, "This machine's model access lapsed and could not be renewed: your organization has used all of its included model access.");
  assert.match(lapsedMessage("some-new-kind"), /some-new-kind/);
});

test("other provider refusals pass through verbatim and demand nothing", async t => {
  for (const status of [402, 403, 429, 500]) {
    const { call } = await world(t, ["Bearer sk-1"], () => assert.fail("renewed"), res => { res.writeHead(status).end("provider words"); });
    const response = await call();
    assert.deepEqual([response.status, await response.text()], [status, "provider words"]);
  }
});

test("a person's own key is carried as it is and never touches the lease", async t => {
  const { asked, lease, call } = await world(t, [], () => assert.fail("renewed"));
  const response = await call("sk-own");
  assert.deepEqual([response.status, await response.text()], [401, DEAD_KEY_BODY]);
  assert.equal(asked[0]!.headers.authorization, "Bearer sk-own");
  assert.equal(lease.standing()?.standing, "met");
});

test("only the provider's API is reachable through the relay", async t => {
  const { asked, baseUrl } = await world(t, ["Bearer sk-1"], () => assert.fail("renewed"));
  assert.equal((await fetch(new URL("/settings", baseUrl))).status, 404);
  assert.equal(asked.length, 0);
});
