import { createRequire } from "node:module";
import {
  POWER_POLICY_DORMANCY_RETENTION, POWER_POLICY_REST_HORIZON, POWER_POLICY_SPAN_CEILING,
  POWER_POLICY_WITNESS_HORIZON,
} from "../../dev-machine/custodian/src/constants.ts";
import type { Allocation, MachineIdentity } from "../../dev-machine/custodian/src/model.ts";
import type { EntitlementReader } from "../../dev-machine/custodian/src/ports.ts";
import {
  anchorSchema, offeringConfigurationSchema, parseMemberAllocation,
  type Anchor, type MemberAllocation, type OfferingConfiguration,
} from "./schemas.ts";

const require = createRequire(new URL("../../.js/package.json", import.meta.url));
const { z }: typeof import("zod") = require("zod");

export type FoundingReceipt = {
  key: string;
  succeeded: boolean;
  foundedAt: string;
  project: string;
  mainBranch: string | null;
};

type ReadFoundingReceipts = (organizationId: string) => Promise<readonly FoundingReceipt[]>;

export type EffectiveAllocation = {
  member: string;
  configuration: unknown;
  offering: { name: string; binding?: string; configuration: unknown };
};

export type EntitlementReadback = {
  organizationId: string;
  revisionWitness: string;
  approved: readonly EffectiveAllocation[];
  revokedPrincipals: readonly string[];
};

export type SeatedMachineAllocation = {
  organizationId: string;
  revisionWitness: string;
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
  readFoundingReceipts: ReadFoundingReceipts;
  projectIdFor(organizationId: string, project: string): Promise<string>;
  witnessHorizonSeconds: number;
};

const receiptInstant = z.iso.datetime({ offset: true });

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export async function resolveAnchor(
  organizationId: string, explicit: Anchor | undefined, readFoundingReceipts: ReadFoundingReceipts,
): Promise<Anchor> {
  if (explicit) return explicit;

  const successful = (await readFoundingReceipts(organizationId))
    .filter(receipt => receipt.succeeded)
    .map(receipt => {
      if (!receiptInstant.safeParse(receipt.foundedAt).success || !receipt.key) throw new Error("anchor-underivable");
      const milliseconds = Date.parse(receipt.foundedAt);
      const submilliseconds = receipt.foundedAt.match(/\.(\d+)/)?.[1].slice(3).replace(/0+$/, "") ?? "";
      return { receipt, milliseconds, submilliseconds };
    })
    .sort((left, right) => left.milliseconds - right.milliseconds ||
      compareText(left.submilliseconds, right.submilliseconds) || compareText(left.receipt.key, right.receipt.key));
  const first = successful[0];
  if (!first || successful.some(candidate =>
    candidate.milliseconds === first.milliseconds && candidate.submilliseconds === first.submilliseconds &&
    candidate.receipt.key === first.receipt.key &&
    (candidate.receipt.project !== first.receipt.project || candidate.receipt.mainBranch !== first.receipt.mainBranch)
  )) {
    throw new Error("anchor-underivable");
  }
  const anchor = anchorSchema.safeParse({ project: first.receipt.project, branch: first.receipt.mainBranch });
  if (!anchor.success) throw new Error("anchor-underivable");
  return anchor.data;
}

export async function seatMachineAllocation(
  { organizationId, revisionWitness }: Pick<EntitlementReadback, "organizationId" | "revisionWitness">,
  { member, offering, configuration: memberConfiguration }: EffectiveAllocation,
  readFoundingReceipts: ReadFoundingReceipts,
): Promise<SeatedMachineAllocation> {
  if (!offering.name || offering.binding === "") throw new Error("relationship-unresolvable");
  const configuration = offeringConfigurationSchema.parse(offering.configuration);
  const allocation = parseMemberAllocation(memberConfiguration, configuration);
  const anchor = await resolveAnchor(organizationId, configuration.anchor, readFoundingReceipts);
  return {
    organizationId, revisionWitness, member, offeringName: offering.name, providerBinding: offering.binding,
    configuration, allocation, anchor,
  };
}

export function reservationIdentity({ organizationId, member, allocation }: SeatedMachineAllocation): string {
  const coordinates = ["machine", organizationId, member];
  if (allocation.worktopic_ref !== undefined) coordinates.push(allocation.worktopic_ref);
  return coordinates.join(":");
}

export function createEntitlementReader({
  readEntitlements, readFoundingReceipts, projectIdFor, witnessHorizonSeconds,
}: ReaderDependencies): OfferingEntitlementReader {
  if (!Number.isSafeInteger(witnessHorizonSeconds) || witnessHorizonSeconds <= 0) {
    throw new Error("policy-incomplete:" + POWER_POLICY_WITNESS_HORIZON);
  }
  return {
    async approvedAllocations(): Promise<OfferingAllocation[]> {
      const documents = await readEntitlements();
      return Promise.all(documents.flatMap(document => document.approved.map(async effective => {
        const offering = await seatMachineAllocation(document, effective, readFoundingReceipts);
        const { anchor, configuration, member, organizationId } = offering;
        return {
          organizationId,
          principalId: member,
          projectId: await projectIdFor(organizationId, anchor.project),
          projectName: anchor.project,
          branchName: anchor.branch,
          allocationId: reservationIdentity(offering),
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
      })));
    },
    async withdrawnPrincipals(identity?: MachineIdentity): Promise<string[]> {
      const documents = await readEntitlements(identity?.organizationId);
      const principals = new Set<string>();
      for (const document of documents) {
        if (identity && document.organizationId !== identity.organizationId) continue;
        const approved = new Set(document.approved.map(allocation => allocation.member));
        for (const principal of document.revokedPrincipals) {
          if ((!identity || principal === identity.principalId) && !approved.has(principal)) principals.add(principal);
        }
      }
      return [...principals];
    },
  };
}
