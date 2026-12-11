// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openEnvelope, PAIRING_BOX_CONTEXT, sealPairing } from "../../../ade-compositions/t3-code/supervisor/pairing/seal.ts";
import { FileStateStore } from "../src/adapters/file-state.ts";
import { PAIRING_INLINE_WAIT_MS, PAIRING_WAIT_SECONDS } from "../src/constants.ts";
import { converge } from "../src/converge.ts";
import { sha256hex } from "../src/names.ts";
import { act, at, fakes, key, now, pairingRecipient, span, testimony, world } from "./fakes.ts";

const sentinel = "https://member-machine.invalid/pairing-secret-sentinel";

test("relays the real supervisor envelope unchanged for the demanding member to open", async t => {
  const request = act("pairing", "pair-demand");
  const view = world({ acts: [request] }, { spans: [span("executing")], testimony: testimony(), testimonyAgeSeconds: 0 });
  const fixture = fakes(view);
  const directory = await mkdtemp(join(tmpdir(), "custodian-pairing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "state.json");
  fixture.ports.state = new FileStateStore(directory);
  const logs: string[] = [];
  const report = (line: string) => logs.push(line);
  await converge(fixture.ports, view, report);
  const demand = (await fixture.ports.state.read()).pairing[request.actId];
  assert.ok(demand);
  assert.equal(Object.hasOwn(demand, "privateKeyPkcs8B64"), false);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const command = fixture.commands[0];
  assert.equal(command.kind, "pairing-mint");
  assert.equal(command.recipientPublicKey, pairingRecipient.publicKey);
  assert.equal(command.commandId, sha256hex(request.sessionRef));
  const sealed = sealPairing(sentinel, command.recipientPublicKey, command.commandId);
  const envelope: unknown = JSON.parse(Buffer.from(sealed).toString("utf8"));
  fixture.pairing.set(command.commandId, sealed);
  const expiresAt = new Date(now + command.ttlSeconds * 1000).toISOString();
  await converge(fixture.ports, view, report);
  assert.equal(fixture.delivered.length, 0);
  assert.equal(fixture.pairing.size, 1);
  view.machines[key].testimony = testimony({ pairing: [{
    commandId: command.commandId, outcome: "minted", at, expiresAt, detail: null,
  }] });
  view.acts = [{ ...request, sessionRef: "replayed-session" }];
  await converge(fixture.ports, view, report);
  assert.equal(fixture.delivered.length, 0);
  assert.equal(fixture.pairing.size, 1);
  view.acts = [request];
  await converge(fixture.ports, view, report);
  await converge(fixture.ports, view, report);
  assert.equal(fixture.commands.length, 1);
  assert.equal(fixture.pairing.size, 0);
  const stored = await fixture.ports.state.read();
  assert.deepEqual(stored.pairing, {});
  assert.deepEqual(fixture.delivered, [{ sessionRef: request.sessionRef, conductionId: "task-1", envelope, expiresAt }]);
  const opened = openEnvelope(fixture.delivered[0].envelope, pairingRecipient.privateKey, command.commandId, PAIRING_BOX_CONTEXT);
  assert.equal(opened.toString("utf8"), sentinel);
  assert.ok(sealed.every(byte => byte === 0));
  assert.deepEqual(fixture.acknowledgements, [{ actId: request.actId, outcome: { kind: "served" } }]);
  assert.equal(JSON.stringify([await readFile(path, "utf8"), fixture.published, logs]).includes(sentinel), false);
});

test("timeout clears the demand, refuses the act, and deletes a later sealed result unread", async () => {
  const view = world({ acts: [act("pairing")] }, { spans: [span("executing")], testimony: testimony(), testimonyAgeSeconds: 0 });
  const fixture = fakes(view);
  await converge(fixture.ports, view);
  view.nowMs = now + PAIRING_WAIT_SECONDS * 1000;
  await converge(fixture.ports, view);
  assert.deepEqual((await fixture.ports.state.read()).pairing, {});
  assert.deepEqual(fixture.acknowledgements, [{ actId: "pairing", outcome: { kind: "refused", name: "pairing-timeout" } }]);
  fixture.pairing.set(fixture.commands[0].commandId, new Uint8Array([1, 2, 3]));
  await converge(fixture.ports, view);
  assert.equal(fixture.pairing.size, 0);
  assert.deepEqual(fixture.delivered, []);
});

test("a parked or unready machine refuses pairing without minting", async () => {
  for (const machine of [{ spans: [span("suspended")], testimony: testimony() }, { spans: [span("executing")] }]) {
    const view = world({ acts: [act("pairing")] }, machine);
    const fixture = fakes(view);
    await converge(fixture.ports, view);
    assert.deepEqual(fixture.acknowledgements, [{ actId: "pairing", outcome: { kind: "refused", name: "machine-not-running" } }]);
    assert.deepEqual(fixture.commands, []);
  }
});

test("delivers a pairing in the same tick once the supervisor mints it", async () => {
  const request = act("pairing", "pair-inline");
  const view = world({ acts: [request] }, { spans: [span("executing")], testimony: testimony(), testimonyAgeSeconds: 0 });
  const fixture = fakes(view);
  let sleeps = 0;
  fixture.ports.clock = {
    now: () => view.nowMs,
    sleep: async milliseconds => {
      sleeps += 1;
      view.nowMs += milliseconds;
      const command = fixture.commands[0];
      if (sleeps === 3) {
        fixture.pairing.set(command.commandId, sealPairing(sentinel, command.recipientPublicKey, command.commandId));
        view.machines[key].testimony = testimony({ pairing: [{
          commandId: command.commandId, outcome: "minted", at, expiresAt: new Date(now + 1_800_000).toISOString(), detail: null,
        }] });
      }
    },
  };
  await converge(fixture.ports, view, assert.fail);
  assert.equal(sleeps, 3);
  assert.equal(fixture.delivered.length, 1);
  assert.deepEqual(fixture.acknowledgements, [{ actId: request.actId, outcome: { kind: "served" } }]);
});

test("an unminted pairing waits a bounded time in the tick and resumes next tick", async () => {
  const request = act("pairing", "pair-slow");
  const view = world({ acts: [request] }, { spans: [span("executing")], testimony: testimony(), testimonyAgeSeconds: 0 });
  const fixture = fakes(view);
  let waited = 0;
  fixture.ports.clock = { now: () => view.nowMs, sleep: async milliseconds => { waited += milliseconds; view.nowMs += milliseconds; } };
  await converge(fixture.ports, view, assert.fail);
  assert.ok(waited >= PAIRING_INLINE_WAIT_MS && waited <= PAIRING_INLINE_WAIT_MS + 1000);
  assert.equal(fixture.commands.length, 1);
  assert.equal(fixture.delivered.length, 0);
  assert.deepEqual(fixture.acknowledgements, []);
});
