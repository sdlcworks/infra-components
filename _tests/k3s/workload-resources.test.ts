// sdlc:claim node:k3s
import { expect, test } from "bun:test";

import { buildResources, ResourceQuantitySchema } from "../../k3s/workload-resources";

test("states ephemeral storage only when declared", () => {
  const limits = ResourceQuantitySchema.parse({ cpu: "2", memory: "1536Mi", ephemeralStorage: "5Gi" });
  const requests = ResourceQuantitySchema.parse({ cpu: "600m", memory: "768Mi" });
  expect(buildResources(limits, requests)).toEqual({
    limits: { cpu: "2", memory: "1536Mi", "ephemeral-storage": "5Gi" },
    requests: { cpu: "600m", memory: "768Mi" },
  });
  expect(Object.keys(buildResources(undefined, requests)!.requests!)).toEqual(["cpu", "memory"]);
  expect(buildResources(undefined, undefined)).toBeUndefined();
});
