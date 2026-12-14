import {
  POWER_POLICY_DORMANCY_RETENTION, POWER_POLICY_REST_HORIZON, POWER_POLICY_SPAN_CEILING,
  POWER_POLICY_WITNESS_HORIZON,
} from "../../dev-machine/custodian/src/constants.ts";
import type { Allocation, MachineIdentity } from "../../dev-machine/custodian/src/model.ts";
import { machineReservation } from "../../dev-machine/custodian/src/names.ts";
import type { EntitlementReader } from "../../dev-machine/custodian/src/ports.ts";
import {
  anchorSchema, offeringConfigurationSchema, parseMemberAllocation,
  type Anchor, type MemberAllocation, type OfferingConfiguration,
} from "./schemas.ts";

export type EffectiveEnvironment = {
  devEnvironment: string;
  holder: string;
  projectId: string;
  machineReservation: string;
  anchor: Anchor;
  configuration: unknown;
  offering: { name: string; binding?: string; configuration: unknown };
};

export type EntitlementReadback = {
  organizationId: string;
  revisionWitness: string;
  environments: readonly EffectiveEnvironment[];
};

export type SeatedMachineAllocation = {
  organizationId: string;
  revisionWitness: string;
  devEnvironment: string;
  member: string;
  offeringName: string;
  providerBinding?: string;
  configuration: OfferingConfiguration;
  allocation: MemberAllocation;
  anchor: Anchor;
};

export type OfferingAllocation = Allocation & { offering: SeatedMachineAllocation };

interface OfferingEntitlementReader extends EntitlementReader {
  approvedAllocations(): Promise<OfferingAllocation[]>;
}

type ReaderDependencies = {
  readEntitlements(organizationId?: string): Promise<readonly EntitlementReadback[]>;
  witnessHorizonSeconds: number;
};

export function seatMachineAllocation(
  { organizationId, revisionWitness }: Pick<EntitlementReadback, "organizationId" | "revisionWitness">,
  environment: EffectiveEnvironment,
): SeatedMachineAllocation {
  const { devEnvironment, holder, offering } = environment;
  if (!devEnvironment || !holder || !offering.name || offering.binding === "") throw new Error("relationship-unresolvable");
  const configuration = offeringConfigurationSchema.parse(offering.configuration);
  const allocation = parseMemberAllocation(environment.configuration, configuration);
  const anchor = anchorSchema.parse(environment.anchor);
  return {
    organizationId, revisionWitness, devEnvironment, member: holder, offeringName: offering.name,
    providerBinding: offering.binding, configuration, allocation, anchor,
  };
}

export function reservationIdentity({ organizationId, devEnvironment }: SeatedMachineAllocation): string {
  return machineReservation(organizationId, devEnvironment);
}

export function createEntitlementReader({
  readEntitlements, witnessHorizonSeconds,
}: ReaderDependencies): OfferingEntitlementReader {
  if (!Number.isSafeInteger(witnessHorizonSeconds) || witnessHorizonSeconds <= 0) {
    throw new Error("policy-incomplete:" + POWER_POLICY_WITNESS_HORIZON);
  }
  return {
    async approvedAllocations(): Promise<OfferingAllocation[]> {
      const documents = await readEntitlements();
      return documents.flatMap(document => document.environments.map(environment => {
        const offering = seatMachineAllocation(document, environment);
        const { anchor, configuration, devEnvironment, member, organizationId } = offering;
        return {
          organizationId,
          devEnvironment,
          principalId: member,
          projectId: environment.projectId,
          projectName: anchor.project,
          branchName: anchor.branch,
          allocationId: environment.machineReservation,
          offering,
          configuration: {
            power_policy: {
              [POWER_POLICY_SPAN_CEILING]: configuration.span_ceiling_seconds,
              [POWER_POLICY_REST_HORIZON]: configuration.rest_horizon_seconds,
              [POWER_POLICY_DORMANCY_RETENTION]: configuration.dormancy_retention_seconds,
              [POWER_POLICY_WITNESS_HORIZON]: witnessHorizonSeconds,
            },
            ade_composition: {
              upgrade: configuration.composition_version_policy === "hold" ? "hold" : "on-wake",
            },
            ...(configuration.founding_brief === undefined ? {} : { founding_brief: configuration.founding_brief }),
          },
        };
      }));
    },
    async withdrawnPrincipals(_identity?: MachineIdentity): Promise<string[]> {
      return [];
    },
  };
}
