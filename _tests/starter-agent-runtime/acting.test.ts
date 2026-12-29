import { describe, expect, test } from "bun:test";
import { actTools } from "../../organization-integrations/starter-agent-runtime/conductor/acting";
import { ALL_ACTS } from "./fake-platform";

const PROJECT_LIST_SCHEMA = { type: "object", properties: { limit: { type: "integer" } }, additionalProperties: false };
const PROJECT_DECLARE_SCHEMA = { type: "object", properties: { name: { type: "string" } }, required: ["name"] };

const acts = [
  ...ALL_ACTS.map((name) => ({ name, description: name, kind: "write", admission: "whole" })),
  { name: "project.list", description: "Lists projects.", kind: "read", admission: "whole", input_schema: PROJECT_LIST_SCHEMA },
  { name: "project.declare", description: "Declares a project.", kind: "write", admission: "whole", input_schema: PROJECT_DECLARE_SCHEMA },
];

describe("act tools", () => {
  test("the act list becomes the model's tools, the conductor's own wakefulness excepted", () => {
    const { tools, acts: named } = actTools(acts);
    expect(tools.map((tool) => tool.name)).toEqual([
      "conversation_append",
      "conversation_history",
      "conversation_read",
      "notification_attach",
      "notification_filter_declare",
      "project_declare",
      "project_list",
    ]);
    expect(tools.find((tool) => tool.name === "project_list")!.input_schema).toEqual(PROJECT_LIST_SCHEMA);
    expect(named.get("project_list")).toBe("project.list");
  });
});

describe("tool-use loop", () => {
  test.skip("a call is embodied under the agent's credential and its answer returned", () => undefined);
  test.skip("a named refusal returns to the reasoning, not a fault", () => undefined);
});
