import { expect, test } from "bun:test";
import { loadE2b, loadKubernetes } from "./load-aws-ec2";

const { default: e2b } = await loadE2b();
const { default: kubernetes } = await loadKubernetes();

test("no realization but aws-ec2 keeps stock or stewards images", () => {
  for (const provider of [e2b, kubernetes])
    for (const act of ["stock-fill", "stock-reap", "stock-posture", "stock-observe", "image-prepare", "image-retire"] as const)
      expect(provider.getPortableMetadata().supportedActs).not.toContain(act);
});
