import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ActBridge } from "../../organization-integrations/starter-agent-runtime/bridge/bridge";
import { Conductor } from "../../organization-integrations/starter-agent-runtime/conductor/conductor";
import type { Pacing } from "../../organization-integrations/starter-agent-runtime/conductor/pacing";
import { InteriorStore } from "../../organization-integrations/starter-agent-runtime/conductor/interior";
import { PlatformClient } from "../../organization-integrations/starter-agent-runtime/conductor/platform";
import { FakeHarness } from "./fake-harness";
import { RUNTIME, startFakePlatform, type FakeWorld, type RecordedRequest } from "./fake-platform";

export async function interiorFile(): Promise<string> {
  return path.join(await mkdtemp(path.join(tmpdir(), "starter-conductor-")), "interior.json");
}

export async function until(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await Bun.sleep(20);
  }
}

export type Running = {
  store: InteriorStore;
  logs: string[];
  harness: FakeHarness;
  stop(): Promise<void>;
  done: Promise<void>;
};

export async function runConductor(
  address: string,
  world: FakeWorld & { standingSeed: { refresh_token: string; client_id: string } },
  file: string,
  opts: { harness?: FakeHarness; store?: InteriorStore; pacing?: Partial<Pacing> } = {},
): Promise<Running> {
  const store = opts.store ?? await InteriorStore.open(file, world.standingSeed);
  const logs: string[] = [];
  const harness = opts.harness ?? new FakeHarness();
  const controller = new AbortController();
  const bridge = await ActBridge.start({ port: 0, log: (line) => logs.push(line) });
  const conductor = new Conductor({
    charge: { address, runtime: RUNTIME, standingCredentialFile: "", interiorFile: file, pollSeconds: 0.1 },
    client: new PlatformClient({ address }),
    store,
    harness,
    bridge,
    ...(opts.pacing ? { pacing: opts.pacing } : {}),
    log: (line) => logs.push(line),
  });
  const done = conductor.run(controller.signal);
  return {
    store,
    logs,
    harness,
    done,
    stop: async () => {
      controller.abort();
      await done;
      await bridge.stop();
    },
  };
}

export function fakeWith(world: FakeWorld) {
  return startFakePlatform(world);
}

export const of = (requests: RecordedRequest[], intent: RecordedRequest["intent"]) =>
  requests.filter((request) => request.intent === intent);

export const attests = (requests: RecordedRequest[], witness?: string) =>
  of(requests, "agent.conduction.attest").filter((request) =>
    witness === undefined || (request.body as { witness: string }).witness === witness
  );
