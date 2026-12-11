import { deriveConductionOpen } from "../../../../organization-integrations/dev-machine/conduction-open.ts";
import type { OfferingAllocation } from "../../../../organization-integrations/dev-machine/entitlement-reader.ts";
import { CONFIDENTIAL_INPUT_COGNITION, DEMAND_KIND_MEMBER_ACT } from "../constants.ts";
import type {
  Demand, MachineIdentity, MemberAct, OpenAndDispatchInput, RetirementCause, SpanView, SuspensionBasis,
} from "../model.ts";
import { machineKey, reservationKey, sha256hex } from "../names.ts";
import { PortRefusal, type TaskCustody } from "../ports.ts";
import { PlatformHttp, textField, timestamp, z } from "./platform-http.ts";

const conductionOpen = "/tasks/conduction-open";
const conductionRead = "/tasks/conduction-read";
const conductionDemand = "/tasks/conduction-demand";

const openingSchema = z.object({
  conduction_id: textField,
  machine_reservation: textField,
  disposition: z.enum(["opened", "conduction-exists"]),
});

const demandSchema = z.object({
  id: textField,
  request_id: textField,
  kind: z.enum(["pause", "resume", "cancel", "pairing_mint", "retire_provider_instance"]),
  created_at: timestamp,
  settled_at: timestamp.optional(),
  settlement: textField.optional(),
});

const activeStates = {
  opened: "reserved",
  provisioning: "provisioning",
  launching: "provisioning",
  running: "executing",
  pausing: "dispatched",
  paused: "suspended",
  resuming: "dispatched",
  cancelling: "dispatched",
} as const;

const terminalClasses = {
  completed: "completed",
  failed: "environment_failed",
  dead: "lapsed",
  timed_out: "lapsed",
  cancelled: "cancelled",
  refused: "unplaced",
} as const;

const readSchema = z.object({
  conduction_id: textField,
  machine_reservation: textField,
  continuation_of: textField.optional(),
  composition: z.object({
    package: textField,
    version: textField,
    archive_sha256: textField,
  }).optional(),
  run_status: z.enum([
    "opened", "provisioning", "launching", "running", "pausing", "paused", "resuming", "cancelling",
    "completed", "failed", "dead", "timed_out", "cancelled", "refused",
  ]),
  environment_status: z.object({ started_at: timestamp.optional() }).optional(),
  allocation_state: z.object({ effective: z.boolean(), provisioned: z.boolean() }),
  demands: z.array(demandSchema),
});

type Conduction = ReturnType<typeof readSchema.parse>;
type Selector = { conduction_id: string } | { machine_reservation: string };

function summoningAct(act?: MemberAct) {
  if (!act || !act.actId || !act.principalId || !timestamp.safeParse(act.at).success ||
      act.kind === "pairing" || act.kind === "retire") {
    throw new PortRefusal("evidence-absent");
  }
  return { actor_principal: act.principalId, kind: act.kind, observed_instant: act.at };
}

function projectSpan(conduction: Conduction, key: string, index: number): SpanView {
  const status = conduction.run_status;
  const terminalClass = terminalClasses[status as keyof typeof terminalClasses] ?? null;
  const resume = conduction.demands.filter(demand => demand.kind === "resume" && demand.settlement === "running").at(-1);
  const resuming = status === "paused" && conduction.demands.some(demand => demand.kind === "resume" && !demand.settled_at);
  const pin = conduction.composition;
  return {
    reservationKey: reservationKey(key, index),
    taskId: conduction.conduction_id,
    spanIndex: index,
    state: terminalClass ? "terminal" : resuming ? "dispatched" : activeStates[status as keyof typeof activeStates],
    terminalClass,
    horizonRemainingSeconds: null,
    composition: pin ? {
      releaseId: pin.package + ":" + pin.version,
      definitionPath: "",
      snapshotDigest: pin.archive_sha256,
      snapshotLocator: "",
      closureIdentity: "",
    } : null,
    executingSince: resume?.settled_at ?? conduction.environment_status?.started_at ?? null,
  };
}

export class PlatformTaskCustody implements TaskCustody {
  private readonly http: PlatformHttp;
  private readonly organizationId: string;
  private readonly withdrawalEvidence: (principal: string) => Promise<string>;

  constructor(http: PlatformHttp, organizationId: string, withdrawalEvidence: (principal: string) => Promise<string>) {
    this.http = http;
    this.organizationId = organizationId;
    this.withdrawalEvidence = withdrawalEvidence;
  }

  private async read(selector: Selector): Promise<Conduction> {
    const result = await this.http.intent(conductionRead, readSchema, {
      organization_id: this.organizationId, ...selector,
    });
    if ("conduction_id" in selector ? result.conduction_id !== selector.conduction_id
      : result.machine_reservation !== selector.machine_reservation) {
      throw new PortRefusal("conduction-coordinate-mismatch");
    }
    return result;
  }

  private async lineage(head: Conduction, key: string): Promise<SpanView[]> {
    const runs = [head];
    const seen = new Set([head.conduction_id]);
    let parent = head.continuation_of;
    while (parent) {
      if (seen.has(parent)) throw new PortRefusal("conduction-lineage-invalid");
      seen.add(parent);
      const predecessor = await this.read({ conduction_id: parent });
      if (predecessor.machine_reservation !== head.machine_reservation) {
        throw new PortRefusal("conduction-coordinate-mismatch");
      }
      runs.push(predecessor);
      parent = predecessor.continuation_of;
    }
    return runs.reverse().map((run, position) => projectSpan(run, key, position + 1));
  }

  async listSpans(key: string, identity?: MachineIdentity): Promise<SpanView[]> {
    if (!identity || identity.organizationId !== this.organizationId ||
        key !== machineKey(identity.organizationId, identity.projectId, identity.principalId)) {
      throw new PortRefusal("conduction-machine-coordinate-absent");
    }
    const personalReservation = ["machine", identity.organizationId, identity.principalId].join(":");
    const reservation = identity.machineReservation ?? personalReservation;
    if (reservation !== personalReservation && !reservation.startsWith(personalReservation + ":")) {
      throw new PortRefusal("conduction-coordinate-mismatch");
    }
    const head = await this.read({ machine_reservation: reservation }).catch((error: unknown) => {
      if (error instanceof PortRefusal && error.kind === "conduction-absent") return null;
      throw error;
    });
    return head ? this.lineage(head, key) : [];
  }

  async openAndDispatch(
    input: OpenAndDispatchInput, context?: Parameters<TaskCustody["openAndDispatch"]>[1],
  ): Promise<SpanView> {
    if (!context) throw new PortRefusal("evidence-absent");
    const evidence = summoningAct(context.act);
    const allocation = context.allocation as Partial<OfferingAllocation>;
    const seat = allocation.offering;
    if (!seat || seat.organizationId !== this.organizationId || allocation.organizationId !== seat.organizationId ||
        allocation.principalId !== seat.member || context.act.organizationId !== seat.organizationId ||
        evidence.actor_principal !== seat.member || context.act.projectId !== allocation.projectId) {
      throw new PortRefusal("allocation-absent");
    }
    if (Object.hasOwn(input.inputAssignment, CONFIDENTIAL_INPUT_COGNITION)) throw new PortRefusal("input-refused");
    const { payload, reservationIdentity } = await deriveConductionOpen(seat, {
      requestId: context.act.actId,
      summoningAct: evidence,
      inputDocument: input.inputAssignment,
      continuation: input.continuationOf ? { taskId: input.continuationOf, composition: input.composition } : undefined,
    }, { async current() { return input.composition; } });
    const opening = await this.http.intent(conductionOpen, openingSchema, payload);
    if (opening.machine_reservation !== reservationIdentity) throw new PortRefusal("conduction-coordinate-mismatch");
    const current = await this.read({ conduction_id: opening.conduction_id });
    if (current.machine_reservation !== reservationIdentity) throw new PortRefusal("conduction-coordinate-mismatch");
    const { organizationId, projectId, principalId } = context.allocation;
    const spans = await this.lineage(current, machineKey(organizationId, projectId, principalId));
    const span = spans[spans.length - 1];
    return opening.disposition === "opened" ? { ...span, composition: input.composition } : span;
  }

  private holder(conduction: Conduction): string {
    const [kind, organizationId, principal] = conduction.machine_reservation.split(":");
    if (kind !== "machine" || organizationId !== this.organizationId || !principal) {
      throw new PortRefusal("conduction-coordinate-mismatch");
    }
    return principal;
  }

  private async demand(taskId: string, requestId: string, kind: "pause" | "resume" | "cancel", evidence?: object): Promise<void> {
    const result = await this.http.intent(conductionDemand, demandSchema, {
      organization_id: this.organizationId, conduction_id: taskId, request_id: requestId, kind, ...evidence,
    });
    if (result.request_id !== requestId || result.kind !== kind) throw new PortRefusal("conduction-demand-mismatch");
  }

  async suspend(taskId: string, basis: SuspensionBasis): Promise<void> {
    const current = await this.read({ conduction_id: taskId });
    if (current.run_status === "paused" || current.demands.some(demand => demand.kind === "pause" && !demand.settled_at)) return;
    const lastResume = current.demands.filter(demand => demand.kind === "resume" && demand.settlement === "running").at(-1);
    const requestId = sha256hex(JSON.stringify(["pause", taskId, basis, lastResume?.id ?? null]));
    await this.demand(taskId, requestId, "pause");
  }

  async resume(taskId: string, act?: MemberAct): Promise<void> {
    if (!act) throw new PortRefusal("evidence-absent");
    const evidence = summoningAct(act);
    if (act.organizationId !== this.organizationId ||
        this.holder(await this.read({ conduction_id: taskId })) !== act.principalId) {
      throw new PortRefusal("conduction-coordinate-mismatch");
    }
    await this.demand(taskId, act.actId, "resume", { summoning_act: evidence });
  }

  async renewAndResume(taskId: string, demand: Demand, grantSeconds: number, act?: MemberAct): Promise<void> {
    if (!act || demand.kind !== DEMAND_KIND_MEMBER_ACT || demand.coordinate !== act.actId ||
        !Number.isSafeInteger(grantSeconds) || grantSeconds <= 0) {
      throw new PortRefusal("evidence-invalid");
    }
    await this.resume(taskId, act);
  }

  async retire(taskId: string, cause: RetirementCause, act?: MemberAct): Promise<void> {
    if (cause === "entitlement-withdrawn") {
      const current = await this.read({ conduction_id: taskId });
      if (Object.hasOwn(terminalClasses, current.run_status)) return;
      const evidence = await this.withdrawalEvidence(this.holder(current));
      await this.demand(taskId, sha256hex(JSON.stringify(["cancel", taskId, evidence])), "cancel", {
        conclusion: { cause: "allocation-withdrawn", evidence_reference: evidence },
      });
      return;
    }
    if (!act?.actId || (cause === "member-act" && act.kind !== "retire")) throw new PortRefusal("cause-absent");
    if (act.organizationId !== this.organizationId ||
        this.holder(await this.read({ conduction_id: taskId })) !== act.principalId) {
      throw new PortRefusal("conduction-coordinate-mismatch");
    }
    await this.demand(taskId, act.actId, "cancel", {
      conclusion: { cause: cause === "member-act" ? "member-retire" : "span-upgrade", evidence_reference: act.actId },
    });
  }
}
