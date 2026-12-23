// sdlc:claim rel:env:task-environment=resident-launch-grounding=ade-compositions/t3-code
import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, DEFAULT_ADE_PORT, loadGrounding } from "./config.ts";

const env = {
  SDLC_TASK_RUN_ID: "00000000-0000-4000-8000-000000000001",
  ADE_EDGE_ORIGIN: "https://edge.dev0.sdlc.works",
  ADE_CLI_PATH: "/opt/sdlc/bin/sdlc",
  ADE_CLI_HOME: "/holder",
  ADE_CLI_LOCK: "/holder/.sdlc/cli.lock",
  ADE_TESTIMONY_FILE: "/holder/.sdlc/resident-testimony.json",
  ADE_FACET_FILE: "/holder/state/cognition-facet.json",
};

test("the launch grounding is read from the task program's environment", () => {
  assert.deepEqual(loadGrounding(env), {
    runId: env.SDLC_TASK_RUN_ID, edgeOrigin: env.ADE_EDGE_ORIGIN, cliPath: env.ADE_CLI_PATH, cliHome: env.ADE_CLI_HOME,
    lockFile: env.ADE_CLI_LOCK, testimonyFile: env.ADE_TESTIMONY_FILE, facetFile: env.ADE_FACET_FILE, adePort: DEFAULT_ADE_PORT,
    serving: null, workspaceRoot: null,
  });
  assert.equal(loadGrounding({ ...env, ADE_PORT: "7000" }).adePort, 7000);
  assert.equal(loadGrounding({ ...env, ADE_WORKSPACE_ROOT: "/workspace" }).workspaceRoot, "/workspace");
});

test("a missing or invalid grounding value names its key", () => {
  for (const [key, value, reason] of [
    ["SDLC_TASK_RUN_ID", undefined, "SDLC_TASK_RUN_ID-required"],
    ["ADE_CLI_PATH", "relative/sdlc", "ADE_CLI_PATH-required"],
    ["ADE_FACET_FILE", undefined, "ADE_FACET_FILE-required"],
    ["ADE_WORKSPACE_ROOT", "relative/workspace", "ADE_WORKSPACE_ROOT-required"],
    ["ADE_PORT", "70000", "ADE_PORT-required"],
    ["ADE_EDGE_ORIGIN", "http://edge.dev0.sdlc.works", "ADE_EDGE_ORIGIN-required"],
    ["ADE_EDGE_ORIGIN", "https://edge.dev0.sdlc.works/path", "ADE_EDGE_ORIGIN-required"],
    ["ADE_EDGE_ORIGIN", "https://edge.dev0.sdlc.works/", "ADE_EDGE_ORIGIN-required"],
  ] as const) {
    assert.throws(() => loadGrounding({ ...env, [key]: value }), (error: unknown) => error instanceof ConfigError && error.message === reason);
  }
});

test("a delivery-grounded serving coordinate is read whole from the environment", () => {
  const grounded = { SDLC_MACHINE_SERVING_SCHEME: "https", SDLC_MACHINE_SERVING_HOST: "6768-sbx1.e2b.app", SDLC_MACHINE_SERVING_PORT: "443" };
  assert.deepEqual(loadGrounding({ ...env, ...grounded }).serving, { scheme: "https", host: "6768-sbx1.e2b.app", port: 443 });
  assert.equal(loadGrounding(env).serving, null);
  for (const [patch, reason] of [
    [{ ...grounded, SDLC_MACHINE_SERVING_SCHEME: "ftp" }, "SDLC_MACHINE_SERVING_SCHEME-required"],
    [{ ...grounded, SDLC_MACHINE_SERVING_SCHEME: undefined }, "SDLC_MACHINE_SERVING_SCHEME-required"],
    [{ ...grounded, SDLC_MACHINE_SERVING_PORT: "0" }, "SDLC_MACHINE_SERVING_PORT-required"],
    [{ ...grounded, SDLC_MACHINE_SERVING_PORT: undefined }, "SDLC_MACHINE_SERVING_PORT-required"],
    [{ ...grounded, SDLC_MACHINE_SERVING_HOST: "bad host" }, "SDLC_MACHINE_SERVING_HOST-required"],
    [{ ...grounded, SDLC_MACHINE_SERVING_HOST: "6768-SBX1.e2b.app" }, "SDLC_MACHINE_SERVING_HOST-required"],
    [{ SDLC_MACHINE_SERVING_SCHEME: "https", SDLC_MACHINE_SERVING_PORT: "443" }, "SDLC_MACHINE_SERVING_HOST-required"],
  ] as const) {
    assert.throws(() => loadGrounding({ ...env, ...patch }), (error: unknown) => error instanceof ConfigError && error.message === reason);
  }
});
