import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ServiceEnvSeeder, PROVIDER_ENVIRONMENT } from "./env-seeder.ts";
import type { SupervisorConfig } from "../config.ts";
import type { DevboxUser, Runner } from "../t3/service.ts";

const config = { binRunuser: "/fake/runuser" } as SupervisorConfig;

function harness(home: string, harnessPresent: boolean) {
  const restarts: string[][] = [];
  const run: Runner = async (file, args) => {
    if (args.includes("-e")) {
      const script = args[args.lastIndexOf("-e") + 1]!;
      const scriptArgs = args.slice(args.lastIndexOf("--") + 1);
      execFileSync(process.execPath, ["--input-type=commonjs", "-e", script, "--", ...scriptArgs]);
      return "";
    }
    if (args.join(" ").includes("command -v")) {
      if (!harnessPresent) throw new Error("absent");
      return "/usr/bin/found";
    }
    restarts.push(args);
    return "";
  };
  const user: DevboxUser = { name: "devbox", home, uid: 1001 };
  const seeder = new ServiceEnvSeeder(config, user, run, async () => {
    restarts.push(["restart"]);
  });
  return { seeder, restarts };
}

test("apply writes provider keys beside foreign lines and reports configured instances", async () => {
  const home = mkdtempSync(join(tmpdir(), "seeder-"));
  const envPath = join(home, ".t3/service.env");
  const { seeder, restarts } = harness(home, true);
  execFileSync(process.execPath, ["-e", `
    const fs=require("node:fs"); const {dirname}=require("node:path");
    fs.mkdirSync(dirname(${JSON.stringify(envPath)}),{recursive:true});
    fs.writeFileSync(${JSON.stringify(envPath)}, "T3CODE_HOST=10.0.0.1\\nOPENROUTER_API_KEY=old\\n");
  `]);
  const instances = await seeder.apply({ facets: [{ provider: "openrouter", api_key: "sk-fresh" }] });
  const written = readFileSync(envPath, "utf8");
  assert.match(written, /T3CODE_HOST=10\.0\.0\.1/);
  assert.match(written, /OPENROUTER_API_KEY=sk-fresh/);
  assert.ok(!written.includes("old"));
  assert.deepEqual(instances, [{ providerKey: "openrouter", instanceId: "provided-openrouter", status: "configured", detail: null }]);
  assert.deepEqual(restarts, [["restart"]]);
  const settings = JSON.parse(readFileSync(join(home, ".t3/userdata/settings.json"), "utf8"));
  assert.deepEqual(settings.providerInstances, {
    "provided-openrouter": { driver: "opencode", displayName: "SDLC-provided", enabled: true },
  });
  assert.ok(!JSON.stringify(settings).includes("sk-fresh"));
});

test("apply keeps the member's own settings and instances beside the provided instance", async () => {
  const home = mkdtempSync(join(tmpdir(), "seeder-"));
  const settingsPath = join(home, ".t3/userdata/settings.json");
  execFileSync(process.execPath, ["-e", `
    const fs=require("node:fs"); const {dirname}=require("node:path");
    fs.mkdirSync(dirname(${JSON.stringify(settingsPath)}),{recursive:true});
    fs.writeFileSync(${JSON.stringify(settingsPath)}, JSON.stringify({ theme: "dark", providerInstances: { mine: { driver: "claudeAgent" } } }));
  `]);
  const { seeder } = harness(home, true);
  await seeder.apply({ facets: [{ provider: "openrouter", api_key: "sk" }] });
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.equal(settings.theme, "dark");
  assert.deepEqual(Object.keys(settings.providerInstances).sort(), ["mine", "provided-openrouter"]);
});

test("apply reports a missing harness without failing the write", async () => {
  const home = mkdtempSync(join(tmpdir(), "seeder-"));
  const { seeder } = harness(home, false);
  const instances = await seeder.apply({ facets: [{ provider: "openrouter", api_key: "xk" }] });
  assert.equal(instances[0]!.status, "failed");
  assert.match(instances[0]!.detail ?? "", /harness-missing:opencode/);
  const written = readFileSync(join(home, ".t3/service.env"), "utf8");
  assert.match(written, new RegExp(PROVIDER_ENVIRONMENT.openrouter + "=xk"));
});

test("retire removes the provider line and restarts", async () => {
  const home = mkdtempSync(join(tmpdir(), "seeder-"));
  const { seeder, restarts } = harness(home, true);
  await seeder.apply({ facets: [{ provider: "openrouter", api_key: "xk" }] });
  const outcome = await seeder.retire("openrouter");
  assert.deepEqual(outcome, { instanceId: "provided-openrouter", retired: true });
  const written = readFileSync(join(home, ".t3/service.env"), "utf8");
  assert.ok(!written.includes("OPENROUTER_API_KEY"));
  const settings = JSON.parse(readFileSync(join(home, ".t3/userdata/settings.json"), "utf8"));
  assert.deepEqual(settings.providerInstances, {});
  assert.equal(restarts.length, 2);
});
