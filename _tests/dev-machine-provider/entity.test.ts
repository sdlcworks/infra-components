import { describe, expect, test } from "bun:test";
import { judgeOffering } from "../../organization-integrations/dev-machine-provider/offering";
import { loadEntity, resolveOutput } from "./load-dev-machine-provider";

const offering = {
  kinds: [
    { name: "standard", label: "Standard", description: "Everyday development." },
    { name: "large", label: "Large", description: "Heavy builds." },
  ],
  default_kind: "standard",
  region: "ap-south-1",
};

describe("dev-machine-provider entity", () => {
  test("binds the worldless starter declaration and demands nothing", async () => {
    const e = (await loadEntity()).default;
    expect(Object.keys(e.realizations)).toEqual(["starter"]);
    expect(e.realizations.starter!.demandedCapabilities).toEqual([]);
    expect(typeof e.realizations.starter!.provisionBranch).toBe("function");
  });

  test("admits the offering at organization and branch scopes", async () => {
    const e = (await loadEntity()).default;
    expect(e.opts.organizationScopeSchema!.safeParse(offering).success).toBe(true);
    expect(e.opts.branchScopeSchema!.safeParse(offering).success).toBe(true);
    expect(e.opts.organizationScopeSchema!.safeParse({ kinds: offering.kinds, default_kind: "standard" }).success).toBe(true);
    expect(e.validationOrganizationScopeSchema!.safeParse(offering).success).toBe(true);
    expect(e.validationBranchScopeSchema!.safeParse(offering).success).toBe(true);
  });

  test("refuses qa-shaped and brief-bearing offerings", async () => {
    const e = (await loadEntity()).default;
    for (const bad of [
      { ...offering, founding_brief: "x" },
      { machine_classes: [], default_kind: "standard" },
      { ...offering, kinds: [{ ...offering.kinds[0], realization_config: {} }] },
      { ...offering, kinds: [{ name: "Big", label: "B", description: "d" }] },
    ]) {
      expect(e.opts.organizationScopeSchema!.safeParse(bad).success).toBe(false);
      expect(e.opts.branchScopeSchema!.safeParse(bad).success).toBe(false);
    }
  });

  test("member scope admits an optional kind list only", async () => {
    const e = (await loadEntity()).default;
    expect(e.opts.memberScopeSchema.safeParse({}).success).toBe(true);
    expect(e.opts.memberScopeSchema.safeParse({ kinds: ["large"] }).success).toBe(true);
    expect(e.opts.memberScopeSchema.safeParse({ machine_class: "large" }).success).toBe(false);
  });

  test("judgeOffering answers coherence by name", () => {
    expect(judgeOffering(offering)).toEqual({ convergenceStanding: "converged", convergenceReason: "offering-declared" });
    expect(judgeOffering(undefined)).toEqual({ convergenceStanding: "converged", convergenceReason: "declared-presence-realizes-no-world-resources" });
    expect(judgeOffering({ ...offering, kinds: [] })).toEqual({ convergenceStanding: "refused", convergenceReason: "offering-kinds-empty" });
    expect(judgeOffering({ ...offering, kinds: [offering.kinds[0]!, offering.kinds[0]!] })).toEqual({ convergenceStanding: "refused", convergenceReason: "offering-kind-duplicated" });
    expect(judgeOffering({ ...offering, default_kind: "huge" })).toEqual({ convergenceStanding: "refused", convergenceReason: "offering-default-kind-undeclared" });
  });

  test("provision and provisionBranch testify the judgment and carry no kind standing", async () => {
    const r = (await loadEntity()).default.realizations.starter!;
    const org = resolveOutput(
      await r.provision({
        organizationId: "o",
        integrationName: "dev-machines",
        $: (n: string) => n,
        configuration: {},
        state: {},
        provider: {},
        organization: { ...offering, default_kind: "huge" },
        memberScopes: {},
      } as never),
    );
    expect(org).toEqual({ convergenceStanding: "refused", convergenceReason: "offering-default-kind-undeclared" });
    const br = resolveOutput(
      await r.provisionBranch!({
        organizationId: "o",
        integrationName: "dev-machines",
        $: (n: string) => n,
        configuration: {},
        place: { projectId: "p", systemBranchId: "b" },
        branch: offering,
        state: {},
        provider: {},
      } as never),
    );
    expect(br).toEqual({ convergenceStanding: "converged", convergenceReason: "offering-declared" });
    const member = resolveOutput(
      await r.provisionMember({
        organizationId: "o",
        integrationName: "dev-machines",
        memberId: "m",
        $: (n: string) => n,
        memberScope: { kinds: ["large"] },
        state: {},
        provider: {},
      } as never),
    );
    expect(member).toEqual({ convergenceStanding: "converged", convergenceReason: "declared-presence-realizes-no-world-resources" });
  });

  test("testimony schema admits the per-kind standing slot", async () => {
    const s = (await loadEntity()).default.opts.outputSchema;
    expect(
      s.safeParse({
        convergenceStanding: "converged",
        convergenceReason: "offering-declared",
        kindStanding: { large: { standing: "ineligible", basis: "quota", witnessedAt: "2026-12-16T00:00:00Z" } },
      }).success,
    ).toBe(true);
    expect(
      s.safeParse({
        convergenceStanding: "converged",
        convergenceReason: "x",
        kindStanding: { large: { standing: "maybe", basis: "b", witnessedAt: "t" } },
      }).success,
    ).toBe(false);
  });

  test("portable projection carries strict organization, branch and member scope schemas", async () => {
    const bundle = (await loadEntity()).default.getPortableSchemas() as Record<string, any>;
    expect(bundle.metadata.category).toBe("dev-machine-provider");
    for (const key of ["organization_scope", "branch_scope"]) {
      const schema = bundle.schemas[key] as Record<string, any>;
      expect(schema).toBeDefined();
      expect(schema.additionalProperties).toBe(false);
      expect(schema.properties.kinds.items.additionalProperties).toBe(false);
      expect([...schema.required].sort()).toEqual(["default_kind", "kinds"]);
    }
    expect(bundle.schemas.member_allocation.additionalProperties).toBe(false);
    expect(bundle.allocation_unit).toBeUndefined();
  });
});
