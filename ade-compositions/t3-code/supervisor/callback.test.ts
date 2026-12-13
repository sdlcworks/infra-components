// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CALLBACK_PATH } from "./config.ts";
import { startCallbackRelay } from "./relay/callback.ts";

test("callback relay claims a target exactly once, confines forwarding to loopback, and keeps the query out of errors", async t => {
  const targetDir = await mkdtemp(join(tmpdir(), "callback-test-"));
  t.after(() => rm(targetDir, { recursive: true, force: true }));
  const state = "state-fixture-123456789";
  const code = "sensitive-code+test";
  const target = join(targetDir, state + ".json");
  const calls: string[] = [];
  const server = await startCallbackRelay({ host: "127.0.0.1", port: 0, targetDir, fetch: async (url, init) => {
    calls.push(String(url));
    assert.equal(init?.redirect, "manual");
    await assert.rejects(access(target), { code: "ENOENT" });
    if (calls.length === 2) throw new Error("loopback connection refused: " + String(url));
    return new Response("ignored", { status: 418 });
  }});
  t.after(async () => { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; });
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const callback = base + CALLBACK_PATH + "?" + new URLSearchParams({ code, state });
  await writeFile(target, JSON.stringify({ port: 31000, path: "/cli/callback" }));
  assert.equal((await fetch(base + "/different")).status, 404);
  assert.equal((await fetch(callback, { method: "POST" })).status, 405);
  assert.equal((await fetch(base + CALLBACK_PATH + "?code=some-code&state=short")).status, 400);
  assert.equal((await fetch(callback + "&extra=true")).status, 400);
  const results = await Promise.all([fetch(callback), fetch(callback)]);
  results.sort((a, b) => a.status - b.status);
  assert.deepEqual(results.map(result => result.status), [200, 404]);
  assert.equal(await results[0].text(), "You can close this tab.");
  assert.equal(await results[1].text(), "callback-target-absent");
  assert.deepEqual(calls, ["http://127.0.0.1:31000/cli/callback?code=sensitive-code%2Btest&state=" + state]);

  await writeFile(target, JSON.stringify({ port: 31000, path: "/cli/callback" }));
  const refused = await fetch(callback);
  assert.equal(refused.status, 502);
  assert.equal(await refused.text(), "callback-listener-unavailable");

  await writeFile(target, JSON.stringify({ port: 31000, path: "//other.example/" }));
  assert.equal((await fetch(callback)).status, 404);
  assert.equal(calls.length, 2);
});
