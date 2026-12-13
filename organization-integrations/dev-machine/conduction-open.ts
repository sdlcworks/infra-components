import { CONFIDENTIAL_INPUT_COGNITION } from "../../dev-machine/custodian/src/constants.ts";
import type { CompositionRelease, OpenAndDispatchInput } from "../../dev-machine/custodian/src/model.ts";
import { PortRefusal, type CompositionSource } from "../../dev-machine/custodian/src/ports.ts";
import { reservationIdentity, type SeatedMachineAllocation } from "./entitlement-reader.ts";

type LiveDesignation = {
  version: string;
  archive_sha256: string;
  uri: string;
  definitionPath: string;
  closureIdentity: string;
};

type ReadLiveDesignation = (packageName: string) => Promise<LiveDesignation | null>;

type Opening = {
  requestId: string;
  inputDocument: OpenAndDispatchInput["inputAssignment"];
  summoningAct: { actor_principal: string; kind: "arrival" | "start" | "upgrade" | "auto"; observed_instant: string };
  continuation?: { taskId: string; composition: CompositionRelease };
};

const archiveDigest = /^[0-9a-f]{64}$/;

export function createCompositionSource(packageName: string, readLiveDesignation: ReadLiveDesignation): CompositionSource {
  return {
    async current(): Promise<CompositionRelease> {
      const designation = await readLiveDesignation(packageName);
      if (!designation?.version || !archiveDigest.test(designation.archive_sha256) ||
          !designation.uri || !designation.definitionPath || !designation.closureIdentity) {
        throw new PortRefusal("composition-unresolvable");
      }
      return {
        releaseId: packageName + ":" + designation.version,
        snapshotDigest: designation.archive_sha256,
        snapshotLocator: designation.uri,
        definitionPath: designation.definitionPath,
        closureIdentity: designation.closureIdentity,
      };
    },
  };
}

export async function deriveConductionOpen(
  seat: SeatedMachineAllocation,
  { requestId, inputDocument, summoningAct, continuation }: Opening,
  composition: CompositionSource,
) {
  if (Object.hasOwn(inputDocument, CONFIDENTIAL_INPUT_COGNITION)) throw new PortRefusal("input-refused");
  const { organizationId, revisionWitness, member, offeringName, configuration, allocation, anchor } = seat;
  const packageName = configuration.composition_package;
  const release = configuration.composition_version_policy === "hold" && continuation
    ? continuation.composition
    : await composition.current();
  const prefix = packageName + ":";
  if (!release.releaseId.startsWith(prefix) || release.releaseId.length === prefix.length ||
      !archiveDigest.test(release.snapshotDigest)) {
    throw new PortRefusal("composition-unresolvable");
  }
  const worktopic = allocation.worktopic_ref;
  return {
    reservationIdentity: reservationIdentity(seat),
    payload: {
      request_id: requestId,
      organization_id: organizationId,
      machine: {
        offering_component: offeringName, holder_principal: member,
        ...(worktopic === undefined ? {} : { worktopic_ref: worktopic }),
      },
      anchor,
      composition: { reference: release.releaseId, digest: release.snapshotDigest },
      provider_relationship: offeringName,
      allocation_evidence: { revision_witness: revisionWitness },
      lifecycle: {
        span_ceiling_seconds: configuration.span_ceiling_seconds,
        recovery_grade: configuration.recovery_grade,
        ...(continuation ? { continuation_of: continuation.taskId } : {}),
      },
      input_document: inputDocument,
      summoning_act: summoningAct,
    },
  };
}
