import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  resolveCapacity,
  starterBindConfigurationSchema,
} from "../../organization-integrations/starter-agent-runtime/catalogue";
import { captured, loadStarterEntity, namingTag, resetCaptured, resolveOutput } from "./load-starter-agent-runtime";

const MODEL_IDS = ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5", "claude-opus-5", "claude-haiku-5-5"];
const RELATIONS = [
  "conductor-charge",
  "agent-execution-envelope",
  "notification-delivery",
  "thread-truth",
  "custody-lease-disclosure",
  "provider-cognition-answer",
  "composition-self-description",
  "agent-conduction-act",
  "agent-embodied-act",
  "provider-cognition-demand",
];

describe("starter agent-runtime entity", () => {
  test("starter entity binds the starter declaration and demands nothing", async () => {
    const integration = (await loadStarterEntity()).default;
    expect(Object.keys(integration.realizations)).toEqual(["starter"]);
    expect(integration.realizations.starter!.demandedCapabilities).toEqual([]);
  });

  test("starter realization declares the bind-grain cognition requirement", async () => {
    const integration = (await loadStarterEntity()).default;
    expect(integration.getPortableSchemas().realizations.starter!.provider_requirements).toEqual({
      cognition: { grain: "bind", capabilities: ["reasoning"], labels: ["anthropic", "openrouter", "starter"] },
    });
  });

  test("projected bind schema admits {} and refuses unknown model", async () => {
    const integration = (await loadStarterEntity()).default;
    const s = integration.getPortableSchemas().schemas.bind_configuration as Record<string, any>;
    expect(s).toBeDefined();
    expect(s.required ?? []).toEqual([]);
    expect(s.additionalProperties).toBe(false);
    const anyOf = s.properties.model.anyOf as Record<string, any>[];
    expect(anyOf.map((entry) => entry.const)).toEqual(MODEL_IDS);
    for (const entry of anyOf) expect(entry["x-sdlc-model"].max_output_tokens).toBe(128000);
    expect(s.properties.model.default).toBe("claude-opus-5-5");
    expect(starterBindConfigurationSchema.safeParse({}).success).toBe(true);
    expect(starterBindConfigurationSchema.safeParse({ model: "gpt-x" }).success).toBe(false);
    expect(starterBindConfigurationSchema.safeParse({ max_output_tokens: "9" }).success).toBe(false);
    expect(starterBindConfigurationSchema.safeParse({ extra: 1 }).success).toBe(false);
  });

  test("resolveCapacity fills the schema-default instance", () => {
    expect(resolveCapacity({})).toEqual({
      ok: true,
      capacity: { model: "claude-opus-5-5", effort: "medium", max_output_tokens: 16000, history_window_messages: 200, refusal_fallback: false },
    });
    const haiku = resolveCapacity({ model: "claude-haiku-5-5", effort: "low" });
    expect(haiku.ok && haiku.capacity.refusal_fallback).toBe(false);
    expect(resolveCapacity({ model: 7 })).toEqual({ ok: false, fact: "bind-configuration-nonconforming" });
  });

  test("provision and allocation realize nothing and report converged", async () => {
    const { default: integration, CONVERGED } = await loadStarterEntity();
    resetCaptured();
    const realization = integration.realizations.starter!;
    const provisioned = await realization.provision({
      organizationId: "o",
      integrationName: "starter-agent-runtime",
      $: namingTag,
      configuration: {},
      state: {},
      provider: {},
      memberScopes: {},
    } as never);
    expect(resolveOutput(provisioned)).toEqual(CONVERGED);
    const allocated = await realization.provisionMember({
      organizationId: "o",
      integrationName: "starter-agent-runtime",
      memberId: "m",
      $: namingTag,
      memberScope: {},
      state: {},
      provider: {},
    } as never);
    expect(resolveOutput(allocated)).toEqual(CONVERGED);
    const branched = await realization.provisionBranch!({
      organizationId: "o",
      integrationName: "starter-agent-runtime",
      $: namingTag,
      configuration: {},
      place: { projectId: "p", systemBranchId: "b" },
      branch: {},
      state: {},
      provider: {},
    } as never);
    expect(resolveOutput(branched)).toEqual(CONVERGED);
    expect(Object.values(captured).every((resources) => resources.length === 0)).toBe(true);
  });

  test("configuration schema admits the seeded empty instance", async () => {
    const integration = (await loadStarterEntity()).default;
    expect(integration.opts.configurationSchema.safeParse({}).success).toBe(true);
    expect(integration.opts.memberScopeSchema.safeParse({}).success).toBe(true);
    expect((integration.getPortableSchemas().schemas.configuration as Record<string, unknown>).required).toBeUndefined();
  });

  test("portable bundle carries per-scope capacity ceilings and the agent allocation unit", async () => {
    const integration = (await loadStarterEntity()).default;
    const bundle = integration.getPortableSchemas() as Record<string, any>;
    expect(bundle.allocation_unit).toBe("agent");
    for (const key of ["organization_scope", "branch_scope", "member_allocation"]) {
      const schema = bundle.schemas[key] as Record<string, any>;
      expect(schema).toBeDefined();
      expect(schema.additionalProperties).toBe(false);
      expect(Object.keys(schema.properties).sort()).toEqual(["effort_ceiling", "max_output_tokens_ceiling"]);
      expect(schema.properties.effort_ceiling.enum).toEqual(["low", "medium", "high", "xhigh", "max"]);
    }
    expect(integration.opts.memberScopeSchema.safeParse({}).success).toBe(true);
    expect(integration.opts.organizationScopeSchema!.safeParse({ effort_ceiling: "high" }).success).toBe(true);
    expect(integration.opts.branchScopeSchema!.safeParse({ max_output_tokens_ceiling: 0 }).success).toBe(false);
    expect(integration.opts.memberScopeSchema.safeParse({ effort_ceiling: "ultra" }).success).toBe(false);
    expect(typeof integration.realizations.starter!.provisionBranch).toBe("function");
  });

  test("SUBSYSTEM.md is the designer declaration", async () => {
    const text = await readFile(
      path.join(import.meta.dir, "../../organization-integrations/starter-agent-runtime/SUBSYSTEM.md"),
      "utf8",
    );
    expect(text.startsWith("---\nname: starter-agent-runtime\n")).toBe(true);
    for (const relation of RELATIONS) expect(text).toContain(relation);
  });
});
