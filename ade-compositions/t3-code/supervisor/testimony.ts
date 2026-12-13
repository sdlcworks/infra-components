import type { ProviderInstance } from "./cognition/seed.ts";
import type { ConsumptionReader } from "./cognition/consumption.ts";
import {
  MAX_SEAT_WITNESSES, newestAcknowledgements, parseTestimony, type Acknowledgement, type CodeHostWitness, type SeatWitness,
  type Signal, type SupervisorTestimony, type ToolingWitness,
} from "./protocol.ts";

type Status = Pick<SupervisorTestimony, "readiness" | "activity" | "restElection" | "pairing" | "cognition" | "acknowledgements" | "codeHost" | "seats" | "tooling">;

function unavailable(reason: string): Signal {
  return { state: "unknown", reason, lastActivityAt: null };
}

export class TestimonyState {
  readonly #bootId: string;
  readonly #environmentPublicKey: string;
  #sequence = 0;
  readiness: Status["readiness"];
  activity: Status["activity"] = {
    orchestration: unavailable("t3-unavailable"), terminal: unavailable("terminal-unavailable"),
    harness: unavailable("harness-unavailable"), whole: "unknown", idleSince: null,
  };
  restElection: Status["restElection"] = null;
  pairing: Status["pairing"] = [];
  cognition: Status["cognition"] = { observability: "unavailable", instances: [] };
  acknowledgements: Status["acknowledgements"] = [];
  tooling: ToolingWitness = { sdlcCli: "absent", session: "absent", mcp: "absent", gitIdentity: "absent" };
  readonly #codeHost = new Map<string, CodeHostWitness>();
  readonly #seats = new Map<string, SeatWitness>();

  constructor(bootId: string, t3Version: string, environmentPublicKey: string) {
    this.#bootId = bootId;
    this.#environmentPublicKey = environmentPublicKey;
    this.readiness = { state: "starting", ade: { kind: "t3-code", version: t3Version }, listen: null };
  }

  clearActivity(): void {
    this.activity = {
      orchestration: unavailable("t3-unavailable"), terminal: unavailable("terminal-unavailable"),
      harness: unavailable("harness-unavailable"), whole: "unknown", idleSince: null,
    };
    this.restElection = null;
  }

  acknowledge(ack: Acknowledgement): void {
    this.acknowledgements = newestAcknowledgements([...this.acknowledgements, ack]);
  }

  witnessCodeHost(witness: CodeHostWitness): void {
    this.#codeHost.set(witness.principalId, witness);
  }

  witnessSeat(witness: SeatWitness): void {
    this.#seats.delete(witness.seatId);
    this.#seats.set(witness.seatId, structuredClone(witness));
    for (const seatId of this.#seats.keys()) {
      if (this.#seats.size <= MAX_SEAT_WITNESSES) break;
      this.#seats.delete(seatId);
    }
  }

  expireCodeHost(nowMs: number): void {
    for (const witness of this.#codeHost.values()) {
      if (witness.status === "configured" && witness.expiresAt !== null && Date.parse(witness.expiresAt) <= nowMs) {
        witness.status = "expired";
      }
    }
  }

  recordInstances(instances: readonly ProviderInstance[]): void {
    for (const { providerKey, instanceId, status, detail } of instances) {
      const previous = this.cognition.instances.find(instance => instance.providerKey === providerKey);
      const consumption = status === "configured" && previous?.instanceId === instanceId ? previous.consumption : null;
      this.cognition.instances = [
        ...this.cognition.instances.filter(instance => instance.providerKey !== providerKey),
        { providerKey, instanceId, status, detail, consumption },
      ];
    }
  }

  retireInstance(providerKey: string, instanceId: string): void {
    const previous = this.cognition.instances.find(instance => instance.providerKey === providerKey);
    this.cognition.instances = [
      ...this.cognition.instances.filter(instance => instance.providerKey !== providerKey),
      { providerKey, instanceId, status: "retired", detail: null, consumption: previous?.consumption ?? null },
    ];
  }

  recordConsumption(result: Awaited<ReturnType<ConsumptionReader["read"]>>, nowMs: number): void {
    this.cognition.observability = result.observability;
    for (const instance of this.cognition.instances) {
      if (instance.status !== "configured") continue;
      const usage = Object.hasOwn(result.byInstance, instance.instanceId) ? result.byInstance[instance.instanceId] : undefined;
      instance.consumption = usage && result.observability !== "unavailable" ? {
        requests: usage.requests,
        tokens: usage.tokens,
        since: instance.consumption?.since ?? new Date(nowMs).toISOString(),
      } : null;
    }
  }

  #status(): Status {
    return {
      readiness: this.readiness,
      activity: this.activity,
      restElection: this.restElection,
      pairing: this.pairing,
      cognition: this.cognition,
      acknowledgements: this.acknowledgements,
      tooling: this.tooling,
      ...(this.#codeHost.size && { codeHost: [...this.#codeHost.values()] }),
      ...(this.#seats.size && { seats: [...this.#seats.values()].reverse() }),
    };
  }

  signature(): string {
    return JSON.stringify(this.#status());
  }

  snapshot(nowMs: number): SupervisorTestimony {
    const sequence = this.#sequence + 1;
    const testimony = parseTestimony({
      version: 1, sequence, reportedAt: new Date(nowMs).toISOString(), bootId: this.#bootId,
      environmentPublicKey: this.#environmentPublicKey, ...structuredClone(this.#status()),
    }, this.#sequence);
    this.#sequence = sequence;
    return testimony;
  }
}
