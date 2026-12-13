// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "./config.ts";

const env = {
  SDLC_TASK_INPUT_PATH: "/task/input.json",
  SUPERVISOR_T3_VERSION: "v1.2.3",
  SUPERVISOR_BIN_T3_ARCHIVE: "/nix/store/t3.tar.gz",
  SUPERVISOR_BIN_RUNUSER: "/bin/runuser",
  SUPERVISOR_BIN_SYSTEMCTL: "/bin/systemctl",
  SUPERVISOR_BIN_LOGINCTL: "/bin/loginctl",
  SUPERVISOR_BIN_TAR: "/bin/tar",
  SUPERVISOR_BIN_SYNC: "/bin/sync",
};
const input = { machine_key: "machine", rest_horizon_seconds: 1800 };

test("configuration reads ordinary task inputs and applies the composition defaults", () => {
  const config = loadConfig(env, path => {
    assert.equal(path, env.SDLC_TASK_INPUT_PATH);
    return JSON.stringify(input);
  });
  assert.equal(config.machineKey, "machine");
  assert.equal(config.restHorizonSeconds, 1800);
  assert.equal(config.adePort, 6768);
  assert.equal(config.relayPort, 6769);
  assert.equal(config.heartbeatSeconds, 30);
  assert.equal(config.activityPollSeconds, 15);
  assert.equal(config.deliveryPath, "/var/lib/sdlc-task/delivery.json");
  assert.equal(config.devboxUser, "devbox");
  assert.equal(Object.hasOwn(config, "foundingBrief"), false);
});

test("the machine domain defaults from the composition and accepts only a plain hostname", () => {
  assert.equal(loadConfig(env, () => JSON.stringify(input)).machineDomain, "m.qa.sdlc.works");
  assert.equal(loadConfig(env, () => JSON.stringify({ ...input, machine_domain: "m.sdlc.works" })).machineDomain, "m.sdlc.works");
  for (const bad of ["", "UPPER.example", "https://m.qa.sdlc.works", "name", "a..b", 7]) {
    assert.throws(() => loadConfig(env, () => JSON.stringify({ ...input, machine_domain: bad })), /config-invalid:machine_domain/);
  }
});

test("configuration preserves a founding brief as ordinary Markdown", () => {
  const brief = "# Founding brief\n\n- First step\n";
  const config = loadConfig(env, () => JSON.stringify({ ...input, founding_brief: brief }));
  assert.equal(config.foundingBrief, brief);
  assert.throws(() => loadConfig(env, () => JSON.stringify({ ...input, founding_brief: {} })), /config-invalid:founding_brief/);
});

test("configuration refuses invalid fields and cleartext facets before reaching the channel", () => {
  const load = (overrides: object) => loadConfig(env, () => JSON.stringify({ ...input, ...overrides }));
  assert.throws(() => load({ extra: true }), /config-unknown-field:extra/);
  assert.throws(() => load({ ade_port: 0 }));
  assert.throws(() => load({ relay_port: 6768 }));
  assert.throws(() => load({ rest_horizon_seconds: 1.5 }));
  assert.throws(() => load({ delivery_path: "../delivery.json" }));
  assert.throws(() => load({ PROVIDED_COGNITION_FACET: "sentinel-key" }), {
    message: "config-confidential-input-must-be-sealed",
  });
});
