// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { decide } from "../src/decide.ts";
import { at, span, testimony, world } from "./fakes.ts";

const retireSignals = [{ specification: "provided_cognition", provider: "xai", withdrawnRevision: "rev-3" }];
const instance = { providerKey: "xai", instanceId: "provided-xai", status: "configured" as const, detail: null, consumption: null };

test("withdrawal sends only the deterministic material-free command for a matching executing instance", () => {
  const view = world({ retireSignals }, {
    spans: [span("executing")], testimonyAgeSeconds: 0,
    testimony: testimony({ cognition: { observability: "per-instance", instances: [instance] } }),
  });
  const commands = decide(view).filter(action => action.kind === "SendCommand").map(action => action.command);
  assert.deepEqual(commands, [{
    version: 1, commandId: createHash("sha256").update("retire\0xai\0rev-3").digest("hex"),
    kind: "retire-provider-instance", providerKey: "xai",
  }]);
});

test("absent, already retired and parked instances do not receive a command", () => {
  for (const [state, instances] of [
    ["executing", []], ["executing", [{ ...instance, status: "retired" }]], ["suspended", [instance]],
  ] as const) {
    const view = world({ retireSignals }, {
      spans: [span(state, { executingSince: at })], testimonyAgeSeconds: 0,
      testimony: testimony({ cognition: { observability: "per-instance", instances: [...instances] } }),
    });
    assert.equal(decide(view).some(action => action.kind === "SendCommand"), false);
  }
});
