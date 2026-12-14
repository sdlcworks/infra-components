// sdlc:claim node:dev-machine-custodian
import assert from "node:assert/strict";
import { test } from "node:test";
import { UnwiredPresencePublisher } from "../src/adapters/unwired.ts";
import { converge, readWorld } from "../src/converge.ts";
import { main } from "../src/main.ts";
import { PortUnwired } from "../src/ports.ts";
import { act, fakes, world } from "./fakes.ts";

test("startup names every unwired platform port, and unwired output refuses before any action", async () => {
  await assert.rejects(main({}), error => {
    assert.ok(error instanceof PortUnwired);
    assert.equal(error.message, "PortUnwired: EntitlementReader, MemberActSource, CompositionSource, TaskCustody, " +
      "RunAddressSource, CustodyWatcher, PresencePublisher, PairingConveyor, UsageAttestor, CodeHostFacetSource, " +
      "CognitionFacetSource, SeatConveyanceSource, SeatObserver");
    return true;
  });
  const view = world({ acts: [act("arrival")] });
  const fixture = fakes(view);
  fixture.ports.presence = new UnwiredPresencePublisher();
  await assert.rejects(converge(fixture.ports, view), { message: "PortUnwired: PresencePublisher" });
  assert.deepEqual(fixture.calls, []);
});

test("a tick concludes an expired dormancy after a previously opened machine rested", async () => {
  const view = world({ acts: [act("arrival")] });
  const fixture = fakes(view);
  await converge(fixture.ports, await readWorld(fixture.ports));
  view.acts = [];
  const opened = view.machines[Object.keys(view.machines)[0]].spans[0];
  opened.state = "suspended";
  opened.restingSince = new Date(view.nowMs).toISOString();
  view.nowMs += 2 * 86_400_000;
  await converge(fixture.ports, await readWorld(fixture.ports));
  assert.deepEqual(fixture.calls[1], ["retire", opened.taskId, "dormancy-expiry"]);
});
