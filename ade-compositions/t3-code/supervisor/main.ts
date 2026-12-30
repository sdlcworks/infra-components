import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { OpenCodeConsumption, OPENCODE_DB_RELATIVE_PATH, type Consumption, type ConsumptionReader } from "./cognition/consumption.ts";
import { ProviderEnvironmentSeeder } from "./cognition/env-seeder.ts";
import { CognitionLease } from "./cognition/lease.ts";
import { createCognitionRelay, serveCognitionRelay } from "./cognition/relay.ts";
import { FacetError, parseCarriage, type ProviderInstanceSeeder } from "./cognition/seed.ts";
import { loadComposition, loadGrounding, type LaunchGrounding, type ServingAddress } from "./config.ts";
import { seedGuide } from "./guide/guide.ts";
import { mintPairing } from "./pairing/mint.ts";
import { sealPairing } from "./pairing/seal.ts";
import { coordinate, PLATFORM_UNAVAILABLE, PlatformLane, PlatformRefused, type PendingDemand } from "./platform/cli.ts";
import { PreviewBindings, readBindings } from "./preview/bindings.ts";
import { createPreviewServer, PREVIEW_DELIVERY_PORT, servePreviews } from "./preview/delivery.ts";
import { hasErrno, x25519Spki } from "./protocol.ts";
import { deployPolicy, policyServed, recordPolicyServed } from "./t3/policy.ts";
import { previewNote } from "./t3/preview.ts";
import { addProject, workspaceCheckouts } from "./t3/projects.ts";
import {
  ensureInstalled, healthy, prepareBrowserHost, runExecutable, seatToolPaths, servingAddress, t3Environment, t3Executable, t3Home, T3Server,
} from "./t3/service.ts";
import { judge, removeTestimony, writeTestimony, type Testimony } from "./testimony.ts";

export const PAIRING_POLL_INTERVAL = 3000;
export const STARTING_POLL_INTERVAL = 500;
export const PAIRING_MINT_TTL_SECONDS = 1800;
export const PAIRING_ENVELOPE_TTL_MS = 30 * 60 * 1000;
export const PAIRING_LABEL = "sdlc-console";
export const ATTEST_INTERVAL_MS = 60_000;
export const REGISTER_RETRY_MIN_MS = 3000;
export const REGISTER_RETRY_MS = 30_000;
export const EXIT_WITHDRAW_ATTEMPTS = 2;
export const PROJECT_RETRY_MS = 5000;
export const SIGTERM_GRACE_MILLISECONDS = 30_000;
export const T3_RESTART_BACKOFF_MS = 1000;
export const T3_RESTART_BACKOFF_MAX_MS = 60_000;
export const ATTESTED_PROVIDER = "openrouter";
const MACHINE_SESSION_ENDED = "machine-session-ended";
const EDGE_UNCONFIGURED = "edge-unconfigured";
const ATTESTATION_CONFLICT = "attestation-conflict";
const PAIRING_DEMAND_ABSENT = "pairing-demand-absent";

export type Lane = Pick<PlatformLane, "pending" | "deliver" | "register" | "withdraw" | "attest">;
export type Ledger = { load(): Promise<Consumption>; save(consumption: Consumption): Promise<void> };

export type ResidentDependencies = {
  grounding: LaunchGrounding;
  bootId: string;
  lane: Lane;
  prepare: () => Promise<void>;
  prepareBrowser: () => Promise<void>;
  t3: { running(): boolean; start(env: Record<string, string>): void; stop(graceMilliseconds: number): Promise<void> };
  healthy: () => Promise<boolean>;
  t3Environment: (provider: Record<string, string>) => Record<string, string>;
  mint: () => Promise<Buffer>;
  address: () => Promise<ServingAddress>;
  readFacet: () => Promise<string>;
  checkouts: (workspaceRoot: string) => Promise<string[]>;
  addProject: (directory: string) => Promise<void>;
  seeder: ProviderInstanceSeeder;
  lease: Pick<CognitionLease, "deliver" | "sustain" | "standing">;
  consumption: ConsumptionReader;
  ledger: Ledger;
  writeTestimony: (testimony: Testimony) => Promise<void>;
  removeTestimony: () => Promise<void>;
  now: () => number;
  report: (reason: string) => void;
};

function sha256hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export class Resident {
  readonly #deps: ResidentDependencies;
  readonly #coordinate: string;
  readonly #delivered = new Set<string>();
  readonly #refused = new Set<string>();
  readonly #projects = new Set<string>();
  #nextProjectAt = 0;
  #prepared = false;
  #browserBegun = false;
  #facetDigest: string | null = null;
  #t3Healthy = false;
  #starts = 0;
  #nextStartAt = 0;
  #registered: string | null = null;
  #position: number | null = null;
  #nextRegisterAt = 0;
  #registerRefusals = 0;
  #registrationRefusal: typeof EDGE_UNCONFIGURED | null = null;
  #sessionAwaited = false;
  #lastTestimony: string | null = null;
  #attested: Consumption | null = null;

  constructor(deps: ResidentDependencies) {
    this.#deps = deps;
    this.#coordinate = coordinate(deps.grounding.edgeOrigin, deps.grounding.runId);
  }

  async #platform<T>(act: () => Promise<T>): Promise<T> {
    try {
      const result = await act();
      this.#sessionAwaited = false;
      return result;
    } catch (error) {
      if (error instanceof PlatformRefused && error.kind === MACHINE_SESSION_ENDED) this.#sessionAwaited = true;
      throw error;
    }
  }

  async #seed(): Promise<boolean> {
    const text = await this.#deps.readFacet();
    const digest = sha256hex(text);
    if (digest === this.#facetDigest) return false;
    this.#facetDigest = digest;
    try {
      const facet = parseCarriage(text);
      if (facet === null) return false;
      this.#deps.lease.deliver(facet);
      return await this.#deps.seeder.apply(facet);
    } catch (error) {
      this.#deps.report(error instanceof FacetError ? error.message : "facet-unseeded");
      return false;
    }
  }

  async #supervise(reseeded: boolean): Promise<void> {
    const { t3 } = this.#deps;
    if (reseeded && t3.running()) {
      await this.#withdraw(1);
      await t3.stop(SIGTERM_GRACE_MILLISECONDS);
      this.#nextStartAt = 0;
    }
    if (!t3.running()) await this.#withdraw(1);
    if (!t3.running() && this.#deps.now() >= this.#nextStartAt) {
      const backoff = Math.min(T3_RESTART_BACKOFF_MS * 2 ** this.#starts, T3_RESTART_BACKOFF_MAX_MS);
      this.#starts += 1;
      this.#nextStartAt = this.#deps.now() + backoff;
      t3.start(this.#deps.t3Environment(this.#deps.seeder.environment()));
    }
    this.#t3Healthy = t3.running() && await this.#deps.healthy();
    if (this.#t3Healthy) this.#starts = 0;
  }

  async #withdraw(attempts: number): Promise<void> {
    this.#registered = null;
    if (this.#position === null) return;
    let refusal = PLATFORM_UNAVAILABLE;
    for (let attempt = 0; attempt < attempts && refusal === PLATFORM_UNAVAILABLE; attempt += 1) {
      try {
        await this.#deps.lane.withdraw(this.#position);
        this.#position = null;
        return;
      } catch (error) {
        refusal = error instanceof PlatformRefused ? error.kind : PLATFORM_UNAVAILABLE;
      }
    }
    this.#deps.report("withdrawal-unanswered:" + refusal);
  }

  async #register(): Promise<void> {
    let address: ServingAddress;
    try {
      address = await this.#deps.address();
    } catch {
      this.#registered = null;
      this.#deps.report("edge-unregistered");
      return;
    }
    const key = `${address.scheme}://${address.host}:${address.port}`;
    if (key === this.#registered || this.#deps.now() < this.#nextRegisterAt) {
      if (key !== this.#registered) this.#registered = null;
      return;
    }
    this.#registered = null;
    try {
      this.#position = await this.#platform(() => this.#deps.lane.register(address, this.#coordinate));
      this.#registered = key;
      this.#registerRefusals = 0;
      this.#registrationRefusal = null;
    } catch (error) {
      this.#nextRegisterAt = this.#deps.now() + Math.min(REGISTER_RETRY_MIN_MS * 2 ** this.#registerRefusals, REGISTER_RETRY_MS);
      this.#registerRefusals += 1;
      const kind = error instanceof PlatformRefused ? error.kind : "platform-unavailable";
      this.#registrationRefusal = kind === EDGE_UNCONFIGURED ? EDGE_UNCONFIGURED : null;
      this.#deps.report("registration-refused:" + kind);
    }
  }

  async #reconcileProjects(): Promise<void> {
    const root = this.#deps.grounding.workspaceRoot;
    if (root === null || this.#deps.now() < this.#nextProjectAt) return;
    try {
      for (const directory of await this.#deps.checkouts(root)) {
        if (this.#projects.has(directory)) continue;
        await this.#deps.addProject(directory);
        this.#projects.add(directory);
      }
    } catch {
      this.#nextProjectAt = this.#deps.now() + PROJECT_RETRY_MS;
      this.#deps.report("workspace-project-unregistered");
    }
  }

  async #testify(): Promise<void> {
    const testimony = judge({
      t3Healthy: this.#t3Healthy, registered: this.#registered !== null, sessionAwaited: this.#sessionAwaited,
      registrationRefusal: this.#registrationRefusal, coordinate: this.#coordinate,
      cognition: this.#deps.lease.standing(),
    });
    const text = JSON.stringify(testimony);
    if (text === this.#lastTestimony) return;
    await this.#deps.writeTestimony(testimony);
    this.#lastTestimony = text;
  }

  #wellFormed(demand: PendingDemand): boolean {
    if (demand.commandId !== sha256hex(demand.sessionRef)) return false;
    try {
      x25519Spki(demand.recipientKey);
      return true;
    } catch {
      return false;
    }
  }

  async #answer(demand: PendingDemand): Promise<void> {
    const link = await this.#deps.mint();
    let envelope;
    try {
      envelope = sealPairing(link, demand.recipientKey, demand.commandId);
    } finally {
      link.fill(0);
    }
    const expiresAt = new Date(this.#deps.now() + PAIRING_ENVELOPE_TTL_MS);
    try {
      await this.#platform(() => this.#deps.lane.deliver(demand.sessionRef, envelope, expiresAt));
    } catch (error) {
      if (!(error instanceof PlatformRefused && error.kind === PAIRING_DEMAND_ABSENT)) throw error;
    }
    this.#delivered.add(demand.sessionRef);
  }

  async #pair(): Promise<void> {
    let demands: PendingDemand[];
    try {
      demands = await this.#platform(() => this.#deps.lane.pending());
    } catch (error) {
      this.#deps.report("pairing-pending-refused:" + (error instanceof PlatformRefused ? error.kind : "platform-unavailable"));
      return;
    }
    for (const demand of demands) {
      if (this.#delivered.has(demand.sessionRef) || this.#refused.has(demand.sessionRef)) continue;
      if (!this.#wellFormed(demand)) {
        this.#refused.add(demand.sessionRef);
        this.#deps.report("pairing-demand-malformed");
        continue;
      }
      try {
        await this.#answer(demand);
      } catch (error) {
        this.#deps.report("pairing-unanswered:" + (error instanceof PlatformRefused ? error.kind : "mint-unavailable"));
      }
    }
  }

  async tick(): Promise<void> {
    if (!this.#prepared) {
      try {
        await this.#deps.prepare();
        this.#prepared = true;
      } catch {
        this.#deps.report("orchestrator-unprepared");
      }
    }
    const reseeded = await this.#seed();
    this.#deps.lease.sustain();
    if (this.#prepared) await this.#supervise(reseeded);
    if (this.#t3Healthy) await this.#register();
    await this.#testify().catch(() => this.#deps.report("testimony-unwritable"));
    if (this.#t3Healthy) await this.#pair();
    if (this.#t3Healthy) await this.#reconcileProjects();
    await this.#testify().catch(() => this.#deps.report("testimony-unwritable"));
    this.#beginBrowser();
  }

  #beginBrowser(): void {
    if (this.#registered === null || this.#browserBegun) return;
    this.#browserBegun = true;
    void this.#deps.prepareBrowser().catch(() => this.#deps.report("browser-host-unprepared"));
  }

  async attest(): Promise<void> {
    let current: Consumption;
    try {
      this.#attested ??= await this.#deps.ledger.load();
      current = await this.#deps.consumption.read();
    } catch {
      this.#deps.report("consumption-unreadable");
      return;
    }
    const observedAt = new Date(this.#deps.now()).toISOString();
    for (const [model, totals] of Object.entries(current)) {
      const base = this.#attested[model] ?? { requests: 0, input: 0, output: 0, cache: 0 };
      if (totals.requests <= base.requests) continue;
      const delta = (value: number, previous: number): number => Math.max(0, value - previous);
      try {
        await this.#platform(() => this.#deps.lane.attest({
          witness_id: this.#deps.bootId + ":" + model + ":" + totals.requests,
          observed_at: observedAt,
          provider: ATTESTED_PROVIDER,
          model,
          factors: {
            requests: totals.requests - base.requests,
            tokens: { input: delta(totals.input, base.input), output: delta(totals.output, base.output), cache: delta(totals.cache, base.cache) },
          },
        }));
      } catch (error) {
        if (!(error instanceof PlatformRefused && error.kind === ATTESTATION_CONFLICT)) {
          this.#deps.report("attestation-refused:" + (error instanceof PlatformRefused ? error.kind : "platform-unavailable"));
          continue;
        }
      }
      this.#attested = { ...this.#attested, [model]: totals };
      await this.#deps.ledger.save(this.#attested).catch(() => this.#deps.report("attestation-ledger-unwritable"));
    }
  }

  async run(signal: AbortSignal, wait: (milliseconds: number, signal: AbortSignal) => Promise<void>): Promise<void> {
    let nextAttest = this.#deps.now() + ATTEST_INTERVAL_MS;
    try {
      while (!signal.aborted) {
        await this.tick();
        if (this.#deps.now() >= nextAttest) {
          await this.attest();
          nextAttest = this.#deps.now() + ATTEST_INTERVAL_MS;
        }
        const starting = this.#deps.t3.running() && !this.#t3Healthy;
        await wait(starting ? STARTING_POLL_INTERVAL : PAIRING_POLL_INTERVAL, signal);
      }
    } finally {
      await Promise.all([
        this.#withdraw(EXIT_WITHDRAW_ATTEMPTS),
        this.#deps.t3.stop(SIGTERM_GRACE_MILLISECONDS),
        this.#deps.removeTestimony().catch(() => this.#deps.report("testimony-unremovable")),
      ]);
    }
  }
}

export function fileLedger(path: string): Ledger {
  return {
    async load() {
      try {
        return JSON.parse(await readFile(path, "utf8")) as Consumption;
      } catch (error) {
        if (hasErrno(error, "ENOENT")) return {};
        throw error;
      }
    },
    async save(consumption) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = path + "." + process.pid + ".tmp";
      await writeFile(temporary, JSON.stringify(consumption), { mode: 0o600 });
      await rename(temporary, path);
    },
  };
}

async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasErrno(error, "ENOENT")) return "";
    throw error;
  }
}

async function main(): Promise<void> {
  const grounding = loadGrounding(process.env);
  const composition = loadComposition(process.env);
  const home = grounding.cliHome;
  const stateDir = join(dirname(grounding.testimonyFile), "resident");
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const report = (reason: string): void => { process.stderr.write("ade-supervisor " + reason + "\n"); };
  const timed = async <T>(phase: string, act: () => Promise<T>): Promise<T> => {
    const begunAt = performance.now();
    try {
      return await act();
    } finally {
      report("timing:" + phase + "=" + Math.round(performance.now() - begunAt));
    }
  };
  const server = new T3Server(t3Executable(composition, home));
  const toolPaths = await seatToolPaths(grounding.cliPath, process.env.PATH);
  const serveEnvironment = (provider: Record<string, string>) =>
    t3Environment(home, grounding.adePort, provider, toolPaths);
  const lane = new PlatformLane(grounding);
  const lease = new CognitionLease({ renew: () => lane.renewLease(), now: Date.now, report });
  const termination = new AbortController();
  process.on("SIGTERM", () => termination.abort());
  const standIn = "sdlc-lease-" + randomBytes(24).toString("hex");
  const relay = await serveCognitionRelay(createCognitionRelay(standIn, lease), standIn, termination.signal);
  const seeder = new ProviderEnvironmentSeeder(t3Home(home), relay);
  const runT3 = (args: string[], timeout: number) =>
    runExecutable(t3Executable(composition, home), args, serveEnvironment(seeder.environment()), timeout);
  if (grounding.serving?.scheme !== "https") {
    const bindings = new PreviewBindings(() => readBindings([grounding.adePort, PREVIEW_DELIVERY_PORT]), Date.now);
    servePreviews(createPreviewServer(app => bindings.targetOf(app)), PREVIEW_DELIVERY_PORT, termination.signal, report);
  }
  const resident = new Resident({
    grounding, bootId, seeder, lease,
    lane: {
      pending: () => lane.pending(),
      deliver: (sessionRef, envelope, expiresAt) => lane.deliver(sessionRef, envelope, expiresAt),
      async register(address, coordinateValue) {
        const position = await lane.register(address, coordinateValue);
        report("timing:registered=" + Math.round(performance.now()));
        return position;
      },
      withdraw: position => lane.withdraw(position),
      attest: attestation => lane.attest(attestation),
    },
    async prepare() {
      await timed("guide", () => seedGuide(home, previewNote(grounding.edgeOrigin, grounding.adePort)))
        .catch(() => report("guide-unseeded"));
      await timed("install", () => ensureInstalled(composition, home, runExecutable));
      await timed("policy", async () => {
        const policy = await deployPolicy({ check: async staged => { await runT3(["policy", "check", staged], 30_000); } })
          .catch(() => { report("t3-policy-unavailable"); return null; });
        if (policy !== null && !await policyServed(stateDir, policy)) await recordPolicyServed(stateDir, policy);
      });
    },
    prepareBrowser: () => timed("browser", () => prepareBrowserHost(composition, home, runExecutable, termination.signal)),
    t3: server,
    healthy: () => healthy(grounding.adePort, fetch),
    t3Environment: serveEnvironment,
    mint: () => mintPairing(PAIRING_MINT_TTL_SECONDS, PAIRING_LABEL, args => runT3(args, 60_000)),
    address: () => servingAddress(grounding, fetch),
    checkouts: workspaceCheckouts,
    addProject: directory => addProject(t3Executable(composition, home), home, directory, serveEnvironment(seeder.environment())),
    readFacet: () => readOptional(grounding.facetFile),
    consumption: new OpenCodeConsumption(composition.binSqlite, join(home, OPENCODE_DB_RELATIVE_PATH), ATTESTED_PROVIDER),
    ledger: fileLedger(join(stateDir, "attested-consumption.json")),
    writeTestimony: testimony => writeTestimony(grounding.testimonyFile, testimony),
    removeTestimony: () => removeTestimony(grounding.testimonyFile),
    now: Date.now,
    report,
  });
  try {
    await resident.run(termination.signal, async (milliseconds, signal) => {
      await delay(milliseconds, undefined, { signal }).catch(() => {});
    });
  } finally {
    termination.abort();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    process.stderr.write("ade-supervisor " + (error instanceof Error ? error.message : "startup-failed") + "\n");
    process.exitCode = 1;
  });
}
