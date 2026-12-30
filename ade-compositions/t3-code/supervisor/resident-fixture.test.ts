// sdlc:claim node:ade-compositions/t3-code
import { createHash, generateKeyPairSync, type KeyObject } from "node:crypto";
import type { Consumption } from "./cognition/consumption.ts";
import { CognitionLease } from "./cognition/lease.ts";
import type { CanonicalFacet } from "./cognition/seed.ts";
import type { LaunchGrounding, ServingAddress } from "./config.ts";
import { Resident, type ResidentDependencies } from "./main.ts";
import type { SealedPairing } from "./pairing/seal.ts";
import { PlatformRefused, type PendingDemand, type UsageAttestation } from "./platform/cli.ts";
import type { Testimony } from "./testimony.ts";

export const RUN = "00000000-0000-4000-8000-000000000001";
export const COORDINATE = "https://b51446d84a88427844e4d568a9f1b7c6.edge.dev0.sdlc.works/";
export const LINK = "http://10.0.0.5:6768/pair#token=2345ABCDEFGH";

export const grounding: LaunchGrounding = {
  runId: RUN, edgeOrigin: "https://edge.dev0.sdlc.works", cliPath: "/opt/sdlc/bin/sdlc", cliHome: "/holder",
  lockFile: "/holder/.sdlc/cli.lock", testimonyFile: "/holder/.sdlc/resident-testimony.json",
  facetFile: "/holder/state/cognition-facet.json", adePort: 6768, serving: null, workspaceRoot: null,
};

export const HTTP_ADDRESS: ServingAddress = { scheme: "http", host: "10.0.0.5", port: 6768 };

export function demandFor(sessionRef: string): { demand: PendingDemand; privateKey: KeyObject } {
  const pair = generateKeyPairSync("x25519");
  return {
    privateKey: pair.privateKey,
    demand: {
      sessionRef,
      commandId: createHash("sha256").update(sessionRef).digest("hex"),
      recipientKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      requestedUntil: "2026-12-22T00:02:00Z",
    },
  };
}

export class World {
  now = Date.parse("2026-12-22T00:00:00Z");
  healthy = true;
  address: ServingAddress | Error = HTTP_ADDRESS;
  facet = "";
  demands: PendingDemand[] = [];
  consumption: Consumption = {};
  ledger: Consumption = {};
  testimonies: Testimony[] = [];
  reports: string[] = [];
  registrations: Array<[ServingAddress, string]> = [];
  position = 0;
  standing: { position: number; address: ServingAddress } | null = null;
  withdrawals: number[] = [];
  events: string[] = [];
  deliveries: Array<{ sessionRef: string; envelope: SealedPairing; expiresAt: Date }> = [];
  attestations: UsageAttestation[] = [];
  mints = 0;
  starts: Array<Record<string, string>> = [];
  running = false;
  added: string[] = [];
  refuse: Partial<Record<"pending" | "deliver" | "register" | "withdraw" | "attest" | "renew", string>> = {};
  removed = false;
  renewal: CanonicalFacet | null = null;
  renewals = 0;
  readonly lease = new CognitionLease({
    renew: async () => {
      this.renewals += 1;
      this.#refuse("renew");
      if (this.renewal === null) throw new PlatformRefused("platform-unavailable");
      return this.renewal;
    },
    now: () => this.now, report: reason => { this.reports.push(reason); },
  });

  #refuse(act: keyof World["refuse"]): void {
    const kind = this.refuse[act];
    if (kind) throw new PlatformRefused(kind);
  }

  resident(overrides: Partial<ResidentDependencies> = {}): Resident {
    return new Resident({
      grounding, bootId: "boot",
      lane: {
        pending: async () => { this.#refuse("pending"); return this.demands; },
        deliver: async (sessionRef, envelope, expiresAt) => {
          this.#refuse("deliver");
          if (this.deliveries.some(delivery => delivery.sessionRef === sessionRef)) return "already";
          this.deliveries.push({ sessionRef, envelope, expiresAt });
          this.demands = this.demands.filter(demand => demand.sessionRef !== sessionRef);
          return "delivered";
        },
        register: async (address, coordinate) => {
          this.events.push("register");
          this.#refuse("register");
          this.registrations.push([address, coordinate]);
          this.position += 1;
          this.standing = { position: this.position, address };
          return this.position;
        },
        withdraw: async position => {
          this.events.push("withdraw");
          this.withdrawals.push(position);
          this.#refuse("withdraw");
          if (this.standing?.position !== position) return false;
          this.standing = null;
          this.position += 1;
          return true;
        },
        attest: async attestation => { this.#refuse("attest"); this.attestations.push(attestation); },
      },
      prepare: async () => {},
      prepareBrowser: async () => {},
      t3: {
        running: () => this.running,
        start: env => { this.events.push("start"); this.starts.push(env); this.running = true; },
        stop: async () => { this.events.push("stop"); this.running = false; },
      },
      healthy: async () => this.healthy,
      t3Environment: provider => ({ ...provider, T3CODE_PORT: "6768" }),
      mint: async () => { this.mints += 1; return Buffer.from(LINK); },
      address: async () => { if (this.address instanceof Error) throw this.address; return this.address; },
      checkouts: async () => [],
      addProject: async directory => { this.added.push(directory); },
      readFacet: async () => this.facet,
      lease: this.lease,
      seeder: { apply: async () => true, environment: () => ({}) },
      consumption: { read: async () => this.consumption },
      ledger: { load: async () => this.ledger, save: async value => { this.ledger = value; } },
      writeTestimony: async testimony => { this.testimonies.push(testimony); },
      removeTestimony: async () => { this.removed = true; },
      now: () => this.now,
      report: reason => { this.reports.push(reason); },
      ...overrides,
    });
  }

  latest(): Testimony | undefined {
    return this.testimonies.at(-1);
  }
}
