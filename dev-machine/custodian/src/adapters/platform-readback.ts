import { createHash } from "node:crypto";
import { createCompositionSource } from "../../../../organization-integrations/dev-machine/conduction-open.ts";
import { createEntitlementReader } from "../../../../organization-integrations/dev-machine/entitlement-reader.ts";
import { offeringConfigurationSchema, memberAllocationSchema } from "../../../../organization-integrations/dev-machine/schemas.ts";
import { PortRefusal, PortTransportFault } from "../ports.ts";
import { PlatformHttp, textField, z } from "./platform-http.ts";

export type OfferingScope = {
  organizationId: string;
  componentName: string;
  witnessHorizonSeconds: number;
};

const entitlementSchema = z.object({
  organization_id: textField,
  component_name: textField,
  revision_witness: z.string(),
  policy: offeringConfigurationSchema.nullish(),
  dev_environments: z.array(z.object({
    dev_environment: z.string(),
    project_id: textField,
    project_name: textField,
    branch_name: z.string(),
    holder_principal_id: textField,
    machine_reservation: z.string(),
    standing: z.enum(["preparing", "refused", "allocated", "awaiting-offering", "offering-withdrawn", "dissolved"]),
    configuration: memberAllocationSchema.nullish(),
  })),
});

export function platformEntitlement(http: PlatformHttp, scope: OfferingScope) {
  const path = "/organizations/" + encodeURIComponent(scope.organizationId) + "/dev-environment/entitlement?" +
    new URLSearchParams({ component_name: scope.componentName });

  async function read() {
    const result = await http.intent(path, entitlementSchema);
    const allocated = result.dev_environments.some(environment => environment.standing === "allocated");
    if (result.organization_id !== scope.organizationId || result.component_name !== scope.componentName ||
        (allocated && (!result.policy || !result.revision_witness))) {
      throw new PortRefusal("entitlement-scope-invalid");
    }
    return result;
  }

  type Entitlement = Awaited<ReturnType<typeof read>>;
  const seat = (result: Entitlement) => [{
    organizationId: scope.organizationId,
    revisionWitness: result.revision_witness,
    environments: result.dev_environments.filter(environment => environment.standing === "allocated").map(environment => {
      if (!result.policy || !environment.configuration || !environment.dev_environment || !environment.branch_name) {
        throw new PortRefusal("entitlement-allocation-incomplete");
      }
      if (environment.machine_reservation !==
          ["machine", scope.organizationId, environment.dev_environment].join(":")) {
        throw new PortRefusal("entitlement-reservation-invalid");
      }
      return {
        devEnvironment: environment.dev_environment,
        holder: environment.holder_principal_id,
        projectId: environment.project_id,
        machineReservation: environment.machine_reservation,
        anchor: { project: environment.project_name, branch: environment.branch_name },
        configuration: environment.configuration,
        offering: { name: scope.componentName, configuration: result.policy },
      };
    }),
  }];

  const reader = (result?: Entitlement) => createEntitlementReader({
    async readEntitlements(organizationId = scope.organizationId) {
      if (organizationId !== scope.organizationId) throw new PortRefusal("entitlement-scope-invalid");
      return seat(result ?? await read());
    },
    witnessHorizonSeconds: scope.witnessHorizonSeconds,
  });
  return {
    reader: {
      async approvedAllocations() {
        const result = await read();
        return (await reader(result).approvedAllocations()).map(allocation => ({
          ...allocation, machineReservation: allocation.allocationId,
        }));
      },
      withdrawnPrincipals: reader().withdrawnPrincipals,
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
