// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { PREVIEW_APP_ENV, PREVIEW_BINDING_TTL_MS, PreviewBindings, readBindings, type Bindings } from "./bindings.ts";

const SERVE = `const server = require("node:http").createServer();
server.listen(0, process.env.TEST_LISTEN_HOST, () => console.log(server.address().port));`;
const WEB = { host: "127.0.0.1", port: 5173 } as const;

async function serve(t: TestContext, app: string | undefined, host = "0.0.0.0", throughShell = false) {
  const { [PREVIEW_APP_ENV]: _, ...inherited } = process.env;
  const env = { ...inherited, TEST_LISTEN_HOST: host, TEST_SERVE: SERVE, ...(app === undefined ? {} : { [PREVIEW_APP_ENV]: app }) };
  const [command, args] = throughShell
    ? ["sh", ["-c", `"${process.execPath}" -e "$TEST_SERVE"; true`]] as const
    : [process.execPath, ["-e", SERVE]] as const;
  const child = spawn(command, args, { env, detached: true, stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(child, "close");
  let running = true;
  const stop = async () => {
    if (!running) return;
    running = false;
    process.kill(-child.pid!, "SIGKILL");
    await closed;
  };
  t.after(stop);
  const [line] = await once(child.stdout, "data") as [Buffer];
  return { port: Number(line.toString()), stop };
}

test("a server started under an app name is found by it, through the shell that started it", async t => {
  const { port } = await serve(t, "web", "0.0.0.0", true);
  assert.deepEqual((await readBindings([])).get("web"), { host: "127.0.0.1", port });
});

test("a server listening on IPv6 is found", async t => {
  const { port } = await serve(t, "web", "::");
  assert.deepEqual((await readBindings([])).get("web"), { host: "::1", port });
});

test("a restarted server is found at its new port, and a stopped one is not found", async t => {
  const first = await serve(t, "web");
  assert.equal((await readBindings([])).get("web")?.port, first.port);
  await first.stop();
  const second = await serve(t, "web");
  assert.deepEqual((await readBindings([])).get("web"), { host: "127.0.0.1", port: second.port });
  await second.stop();
  assert.equal((await readBindings([])).has("web"), false);
});

test("a server reachable only from the machine is not a preview", async t => {
  await serve(t, "web", "127.0.0.1");
  assert.equal((await readBindings([])).has("web"), false);
});

test("a server without an app name binds nothing", async t => {
  await serve(t, undefined);
  await serve(t, "");
  assert.equal((await readBindings([])).size, 0);
});

test("two servers under one name leave it unbound", async t => {
  await serve(t, "web");
  await serve(t, "web");
  const api = await serve(t, "api");
  const bindings = await readBindings([]);
  assert.equal(bindings.has("web"), false);
  assert.deepEqual(bindings.get("api"), { host: "127.0.0.1", port: api.port });
});

test("excluded ports never answer to a name", async t => {
  const { port } = await serve(t, "web");
  assert.equal((await readBindings([port])).has("web"), false);
});

test("asks made together share one look, and a look is trusted for one second", async () => {
  let reads = 0;
  let now = 0;
  const bindings = new PreviewBindings(async () => { reads += 1; return new Map([["web", WEB]]); }, () => now);
  const [web, api] = await Promise.all([bindings.targetOf("web"), bindings.targetOf("api")]);
  assert.deepEqual(web, WEB);
  assert.equal(api, null);
  assert.equal(reads, 1);
  now += PREVIEW_BINDING_TTL_MS - 1;
  await bindings.targetOf("web");
  assert.equal(reads, 1);
  now += 1;
  await bindings.targetOf("web");
  assert.equal(reads, 2);
});

test("a look that fails is absence, and the next ask looks again", async () => {
  const looks: Array<() => Promise<Bindings>> = [
    async () => { throw new Error("proc-unreadable"); },
    async () => new Map([["web", WEB]]),
  ];
  const bindings = new PreviewBindings(() => looks.shift()!(), () => 0);
  assert.equal(await bindings.targetOf("web"), null);
  assert.deepEqual(await bindings.targetOf("web"), WEB);
});
