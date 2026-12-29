import { describe, expect, test } from "bun:test";
import declaration from "../../apps/conduction-host/declaration.dev0.json";
import { ProbeSchema } from "../../k3s/workload-probes";
import { ResourceQuantitySchema } from "../../k3s/workload-resources";
import { VolumeMountSchema, VolumeSchema } from "../../k3s/workload-volumes";

const [target] = declaration.infra_targets;
const { deployment_config: workload } = target!;

describe("the declared workload", () => {
  test("speaks the hosting component's vocabulary", () => {
    for (const volume of workload.volumes) VolumeSchema.parse(volume);
    for (const mount of workload.volumeMounts) VolumeMountSchema.parse(mount);
    for (const quantity of [workload.resourceRequests, workload.resourceLimits]) ResourceQuantitySchema.parse(quantity);
    for (const probe of [workload.startupProbe, workload.livenessProbe, workload.readinessProbe]) {
      expect(ProbeSchema.parse(probe)).toMatchObject({ port: workload.containerPort });
    }
  });

  test("is one never-doubled seat that nothing outside reaches", () => {
    expect(declaration.infra_targets.length).toBe(1);
    expect(workload.workloadType).toBe("stateful-set");
    expect(workload.replicas).toBe(1);
    expect(JSON.stringify(declaration)).not.toContain("ingress");
  });

  test("names the elected wire model", () => {
    expect(declaration.env.STARTER_OPENROUTER_WIRE_MODEL).toBe("z-ai/glm-5.3");
  });

  test("carries no credential, only the name of one", () => {
    expect(declaration.env.STARTER_STANDING_CREDENTIAL).toMatch(/^\$\[\[global\.kvstore\.[a-z_]+\]\]$/);
    for (const value of Object.values(declaration.env)) {
      expect(value).not.toMatch(/refresh_token|eyJ|\bsk-|[A-Za-z0-9+/_-]{40,}/);
    }
  });
});
