import { describe, expect, test } from "bun:test";
import { resolveCapacity } from "../../organization-integrations/starter-agent-runtime/catalogue";
import {
  clampCapacity,
  judgeAllocation,
  ScopeProvisionAnswer,
} from "../../organization-integrations/starter-agent-runtime/conductor/allocation";

const answer = (overrides: Record<string, unknown> = {}) =>
  ScopeProvisionAnswer.parse({ integration: "starter", revision_witness: "rw", admitted_meaning_witness: "amw", inert: false, branches: {}, members: {}, ...overrides });
const agent = { projectId: "P", systemBranchId: "B", principalId: "u1" };
const capacity = (() => {
  const resolved = resolveCapacity({ effort: "high", max_output_tokens: 16000 });
  if (!resolved.ok) throw new Error("capacity");
  return resolved.capacity;
})();

describe("judgeAllocation", () => {
  test("silent entry allocates with no place", () => {
    expect(judgeAllocation(answer(), agent)).toEqual({ verdict: "allocated", revisionWitness: "rw", place: null, ceiling: {} });
  });

  test("positional key allocates the project place", () => {
    const verdict = judgeAllocation(answer({ branches: { P: { project_id: "P", declaration: { effort_ceiling: "low" } } } }), agent);
    expect(verdict).toEqual({ verdict: "allocated", revisionWitness: "rw", place: { projectId: "P" }, ceiling: { effort_ceiling: "low" } });
  });

  test("branch-specific key beats positional", () => {
    const verdict = judgeAllocation(answer({ branches: {
      P: { project_id: "P", declaration: { max_output_tokens_ceiling: 100 } },
      "P/B": { project_id: "P", system_branch_id: "B", declaration: { max_output_tokens_ceiling: 200 } },
    } }), agent);
    expect(verdict.place).toEqual({ projectId: "P", systemBranchId: "B" });
    expect(verdict.ceiling).toEqual({ max_output_tokens_ceiling: 200 });
  });

  test("another branch's specific key does not shadow positional", () => {
    const verdict = judgeAllocation(answer({ branches: {
      P: { project_id: "P", declaration: {} },
      "P/B2": { project_id: "P", system_branch_id: "B2", declaration: {} },
    } }), agent);
    expect(verdict.verdict).toBe("allocated");
    expect(verdict.place).toEqual({ projectId: "P" });
  });

  test("an inert specific key falls through to positional", () => {
    const verdict = judgeAllocation(answer({ branches: {
      P: { project_id: "P", declaration: {} },
      "P/B": { project_id: "P", system_branch_id: "B", declaration: {}, inert: true },
    } }), agent);
    expect(verdict.place).toEqual({ projectId: "P" });
  });

  test("organization only allocates with no place", () => {
    const verdict = judgeAllocation(answer({ organization: { effort_ceiling: "medium" } }), agent);
    expect(verdict).toEqual({ verdict: "allocated", revisionWitness: "rw", place: null, ceiling: { effort_ceiling: "medium" } });
  });

  test("branches declared but none covering is place-unprovisioned", () => {
    const verdict = judgeAllocation(answer({ branches: { Q: { project_id: "Q", declaration: {} } } }), agent);
    expect(verdict.verdict).toBe("place-unprovisioned");
    expect(verdict.place).toBeNull();
  });

  test("an inert entry is allocator-inert", () => {
    expect(judgeAllocation(answer({ inert: true, organization: {} }), agent).verdict).toBe("allocator-inert");
  });

  test("ceiling is the minimum across place and member", () => {
    const verdict = judgeAllocation(answer({
      branches: { P: { project_id: "P", declaration: { effort_ceiling: "high", max_output_tokens_ceiling: 500 } } },
      members: { u1: { effort_ceiling: "low", max_output_tokens_ceiling: 900 } },
    }), agent);
    expect(verdict.ceiling).toEqual({ effort_ceiling: "low", max_output_tokens_ceiling: 500 });
  });

  test("an absent member scope contributes no ceiling", () => {
    const verdict = judgeAllocation(answer({ members: { other: { effort_ceiling: "low" } } }), { projectId: "P" });
    expect(verdict).toEqual({ verdict: "allocated", revisionWitness: "rw", place: null, ceiling: {} });
  });

  test("an unknown effort ceiling is treated as no ceiling", () => {
    const verdict = judgeAllocation(answer({ organization: { effort_ceiling: "ultra", max_output_tokens_ceiling: 10 } }), agent);
    expect(verdict.ceiling).toEqual({ max_output_tokens_ceiling: 10 });
  });
});

describe("clampCapacity", () => {
  test("lowers effort and tokens to their ceilings", () => {
    expect(clampCapacity(capacity, { effort_ceiling: "low", max_output_tokens_ceiling: 1000 })).toEqual({ ...capacity, effort: "low", max_output_tokens: 1000 });
  });

  test("never raises effort or tokens", () => {
    expect(clampCapacity(capacity, { effort_ceiling: "max", max_output_tokens_ceiling: 64000 })).toEqual(capacity);
  });

  test("an empty ceiling leaves capacity unchanged", () => {
    expect(clampCapacity(capacity, {})).toEqual(capacity);
  });
});
