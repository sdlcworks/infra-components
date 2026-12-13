import { createHash } from "node:crypto";
import { createCompositionSource } from "../../../../organization-integrations/dev-machine/conduction-open.ts";
import { createEntitlementReader } from "../../../../organization-integrations/dev-machine/entitlement-reader.ts";
import { offeringConfigurationSchema, memberAllocationSchema } from "../../../../organization-integrations/dev-machine/schemas.ts";
import { PortRefusal, PortTransportFault } from "../ports.ts";
import { PlatformHttp, textField, timestamp, z } from "./platform-http.ts";

export type OfferingScope = {
  organizationId: string;
  componentName: string;
  projectName: string;
  projectId: string;
  witnessHorizonSeconds: number;
};

const entitlementSchema = z.object({
  organization_id: textField,
  component_name: textField,
  revision_witness: z.string(),
  standing: z.enum(["offered", "absent"]),
  policy: offeringConfigurationSchema.optional(),
  members: z.array(z.object({
    principal_kind: z.literal("member"),
    principal_id: textField,
    standing: z.enum(["approved", "revoked", "requested", "refused", "withdrawn"]),
    configuration: memberAllocationSchema.optional(),
    admitted_principal_ids: z.array(textField).optional(),
    allocation_observation: z.object({
      revision_witness: textField,
      observed_at: timestamp,
    }).optional(),
  })),
});

export function platformEntitlement(http: PlatformHttp, scope: OfferingScope) {
  const path = "/organizations/" + encodeURIComponent(scope.organizationId) + "/dev-environment/entitlement?" +
    new URLSearchParams({ component_name: scope.componentName });

  async function read() {
    const result = await http.intent(path, entitlementSchema);
    if (result.organization_id !== scope.organizationId || result.component_name !== scope.componentName ||
        (result.standing === "offered" && (!result.policy || !result.revision_witness))) {
      throw new PortRefusal("entitlement-scope-invalid");
    }
    return result;
  }

  type Entitlement = Awaited<ReturnType<typeof read>>;
  const seat = (result: Entitlement) => [{
    organizationId: scope.organizationId,
    revisionWitness: result.revision_witness,
    approved: result.members.filter(member => member.standing === "approved").map(member => {
      if (!result.policy || !member.configuration) throw new PortRefusal("entitlement-allocation-incomplete");
      return {
        member: member.principal_id, configuration: member.configuration,
        offering: { name: scope.componentName, configuration: result.policy },
      };
    }),
    revokedPrincipals: result.members.filter(member => member.standing === "revoked").map(member => {
      if (!member.allocation_observation) throw new PortRefusal("entitlement-withdrawal-unwitnessed");
      return member.principal_id;
    }),
  }];

  const reader = (result?: Entitlement) => createEntitlementReader({
    async readEntitlements(organizationId = scope.organizationId) {
      if (organizationId !== scope.organizationId) throw new PortRefusal("entitlement-scope-invalid");
      return seat(result ?? await read());
    },
    async readFoundingReceipts() {
      throw new PortRefusal("anchor-underivable");
    },
    async projectIdFor(organizationId, projectName) {
      if (organizationId !== scope.organizationId || projectName !== scope.projectName) {
        throw new PortRefusal("anchor-project-coordinate-unconfigured");
      }
      return scope.projectId;
    },
    witnessHorizonSeconds: scope.witnessHorizonSeconds,
  });
  return {
    reader: {
      async approvedAllocations() {
        const result = await read();
        const admissions = new Map(result.members.map(member => [member.principal_id, member.admitted_principal_ids]));
        return (await reader(result).approvedAllocations()).map(allocation => ({
          ...allocation, machineReservation: allocation.allocationId,
          admittedPrincipalIds: admissions.get(allocation.principalId),
        }));
      },
      withdrawnPrincipals: reader().withdrawnPrincipals,
    },
    async withdrawalEvidence(principal: string): Promise<string> {
      const { members } = await read();
      const observation = members.find(member =>
        member.principal_id === principal && member.standing === "revoked",
      )?.allocation_observation;
      if (!observation) throw new PortRefusal("entitlement-withdrawal-unwitnessed");
      return JSON.stringify({
        organization_id: scope.organizationId,
        component_name: scope.componentName,
        principal_id: principal,
        revision_witness: observation.revision_witness,
        observed_at: observation.observed_at,
      });
    },
  };
}

const compositionPackagePrefix = "composition-package-";
const maximumArchiveBytes = 32 << 20;
const tarBlockSize = 512;
const meaningMember = ".sdlc-task-meaning.json";
const archiveSHA256 = z.string().regex(/^[0-9a-f]{64}$/);
const designationSchema = z.object({
  package: textField,
  version: textField,
  composition: z.object({ artifact_identity: textField, archive_sha256: archiveSHA256, uri: textField }),
});
const meaningSchema = z.object({
  name: textField.optional(),
  entry_locus: textField,
  closure_identity: textField,
  output_schema: z.union([z.record(z.string(), z.unknown()), z.boolean()]),
});

async function readArchive(uri: string): Promise<Buffer> {
  let url = URL.parse(uri);
  if (!url || url.protocol !== "https:" || url.username || url.password) {
    throw new PortRefusal("composition-unresolvable");
  }
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    const signal = AbortSignal.timeout(30_000);
    let response = await fetch(url, { redirect: "manual", signal });
    for (let redirects = 0; [301, 302, 303, 307, 308].includes(response.status); redirects++) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      url = location ? URL.parse(location, url) : null;
      if (redirects >= 9 || !url || url.protocol !== "https:" || url.username || url.password) {
        throw new PortRefusal("composition-unresolvable");
      }
      response = await fetch(url, { redirect: "manual", signal });
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (response.status >= 500 || response.status === 408 || response.status === 429) {
        throw new PortTransportFault(response.status);
      }
      throw new PortRefusal("composition-unresolvable");
    }
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > maximumArchiveBytes) throw new PortRefusal("composition-unresolvable");
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) {
    if (error instanceof PortRefusal || error instanceof PortTransportFault) throw error;
    throw new PortTransportFault();
  }
  return Buffer.concat(chunks, length);
}

function archiveMeaning(archive: Buffer) {
  const name = archive.toString("utf8", 0, 100).split("\0", 1)[0];
  const size = archive.toString("ascii", 124, 136).replace(/[\0 ]+$/g, "").trim();
  const length = /^[0-7]+$/.test(size) ? Number.parseInt(size, 8) : 0;
  if (name !== meaningMember || (archive[156] !== 0x30 && archive[156] !== 0) ||
      length === 0 || length > archive.length - tarBlockSize) {
    throw new PortRefusal("composition-unresolvable");
  }
  try {
    return meaningSchema.parse(JSON.parse(
      new TextDecoder("utf8", { fatal: true }).decode(archive.subarray(tarBlockSize, tarBlockSize + length)),
    ));
  } catch {
    throw new PortRefusal("definition-incomplete");
  }
}

export function platformComposition(http: PlatformHttp, packageName: string) {
  const publisher = packageName.slice(compositionPackagePrefix.length);
  if (!packageName.startsWith(compositionPackagePrefix) || !publisher || /[:/\\]/.test(publisher)) {
    throw new PortRefusal("composition-package-invalid");
  }

  let last: { version: string; digest: string; definitionPath: string; closureIdentity: string } | undefined;
  return createCompositionSource(packageName, async name => {
    const designation = await http.intent("/releases/" + encodeURIComponent(name) + "/designation", designationSchema);
    if (designation.package !== name) throw new PortRefusal("composition-unresolvable");
    const { version, composition: { archive_sha256, uri } } = designation;
    if (last?.version !== version || last.digest !== archive_sha256) {
      const archive = await readArchive(uri);
      if (createHash("sha256").update(archive).digest("hex") !== archive_sha256) {
        throw new PortRefusal("composition-unresolvable");
      }
      const meaning = archiveMeaning(archive);
      last = { version, digest: archive_sha256, definitionPath: meaning.name || publisher, closureIdentity: meaning.closure_identity };
    }
    return { version, archive_sha256, uri, definitionPath: last.definitionPath, closureIdentity: last.closureIdentity };
  });
}
