// sdlc:claim node:ade-compositions/t3-code
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { test } from "node:test";
import { privateAddress, t3Environment, T3Server } from "./service.ts";

test("T3 serves on every interface of the private port with telemetry off and the provider key in its environment", () => {
  assert.deepEqual(t3Environment("/holder", 6768, { OPENROUTER_API_KEY: "sk" }), {
    OPENROUTER_API_KEY: "sk", HOME: "/holder", PATH: "/holder/.local/bin:/usr/local/bin:/usr/bin:/bin",
    T3CODE_HOME: "/holder/.t3", T3CODE_HOST: "0.0.0.0", T3CODE_PORT: "6768", T3CODE_TELEMETRY_ENABLED: "false",
    OPENCODE_DB: "/holder/.local/share/opencode/opencode.db",
  });
});

test("T3 runs as a child serving in the foreground and is stopped by signal", async () => {
  const signals: string[] = [];
  const spawned: Array<[string, string[]]> = [];
  const server = new T3Server("/holder/t3", (file, args) => {
    spawned.push([file, args]);
    const child = new EventEmitter() as ChildProcess;
    child.kill = (signal?: NodeJS.Signals | number) => { signals.push(String(signal)); child.emit("exit", 0); return true; };
    return child;
  });
  server.start({});
  server.start({});
  assert.deepEqual(spawned, [["/holder/t3", ["serve"]]]);
  assert.equal(server.running(), true);
  await server.stop(1000);
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(server.running(), false);
});

test("the private address is read through IMDSv2 and refused when malformed", async () => {
  const request = (address: string): typeof fetch => (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/api/token")) {
      assert.equal(init?.method, "PUT");
      return new Response("token");
    }
    assert.equal((init?.headers as Record<string, string>)["X-aws-ec2-metadata-token"], "token");
    return new Response(address);
  }) as typeof fetch;
  assert.equal(await privateAddress(request("10.0.0.5")), "10.0.0.5");
  await assert.rejects(privateAddress(request("0.0.0.0")), /imds-address-malformed/);
  await assert.rejects(privateAddress((async () => { throw new Error("unreachable"); }) as typeof fetch), /unreachable/);
});
