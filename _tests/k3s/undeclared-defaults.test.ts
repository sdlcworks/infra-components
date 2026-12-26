// sdlc:claim node:k3s
import { beforeAll, beforeEach, expect, mock, test } from "bun:test";

type Created = { type: string; args: any };
const created: Created[] = [];

class Output {
  constructor(readonly value: any) {}
  apply(f: (value: any) => unknown) {
    return output(f(this.value));
  }
}

// Like the real Output: always truthy, and property reads lift.
function output(value: any): any {
  if (value instanceof Output) return value;
  return new Proxy(new Output(value), {
    get(target, key) {
      if (typeof key === "symbol" || key in target || key === "then") {
        return Reflect.get(target, key);
      }
      return output(target.value?.[key]);
    },
  });
}

const unwrap = (value: any): any => (value instanceof Output ? value.value : value);

function resources(type: string): any {
  return new Proxy(class {}, {
    get: (target, key) =>
      typeof key === "symbol" || key === "prototype" || key === "then"
        ? Reflect.get(target, key)
        : resources(`${type}.${key}`),
    apply: () => output({}),
    construct: (_target, [, args]) => {
      created.push({ type, args });
      return output({
        ...args,
        networkInterfaces: [{ networkIp: "10.0.0.2" }],
        publicKeyOpenssh: "public-key",
        privateKeyOpenssh: "private-key",
      });
    },
  });
}

mock.module("@pulumi/pulumi", () => ({
  output,
  Output: { create: output, isInstance: (value: unknown) => value instanceof Output },
  all: (values: any) =>
    output(
      Array.isArray(values)
        ? values.map(unwrap)
        : Object.fromEntries(Object.entries(values).map(([key, value]) => [key, unwrap(value)])),
    ),
  interpolate: (strings: TemplateStringsArray, ...values: unknown[]) =>
    output(String.raw({ raw: strings }, ...values.map(unwrap))),
  secret: output,
  runtime: { isDryRun: () => false },
  dynamic: { Resource: class {} },
}));
mock.module("@pulumi/kubernetes", () => ({
  Provider: resources("k8s.Provider"),
  core: resources("k8s.core"),
  apps: resources("k8s.apps"),
  apiextensions: resources("k8s.apiextensions"),
  autoscaling: resources("k8s.autoscaling"),
  batch: resources("k8s.batch"),
  helm: resources("k8s.helm"),
  networking: resources("k8s.networking"),
  policy: resources("k8s.policy"),
  rbac: resources("k8s.rbac"),
}));
mock.module("@pulumi/gcp", () => ({
  compute: resources("gcp.compute"),
  projects: resources("gcp.projects"),
  serviceaccount: resources("gcp.serviceaccount"),
  Provider: resources("gcp.Provider"),
}));
mock.module("@pulumi/tls", () => ({ PrivateKey: resources("tls.PrivateKey") }));
mock.module("@pulumi/command", () => ({ remote: resources("command.remote") }));
mock.module("@pulumi/aws", () => ({}));

let component: any;
beforeAll(async () => {
  component = (await import("../../k3s/index")).default;
});
beforeEach(() => {
  created.length = 0;
});

const $ = (strings: TemplateStringsArray, ...values: unknown[]) =>
  String.raw({ raw: strings }, ...values);
const quota = { maxCpu: "4", maxMemory: "8Gi", maxPods: 20 };
const quantity = { cpu: "250m", memory: "128Mi" };

async function provisionThenAllocate(declared: Record<string, unknown>) {
  const inputs = component.opts.configSchema.parse({
    machineGroups: {
      main: { role: "server", count: 1, zone: "us-central1-b", machineType: "c4a-standard-4" },
    },
    clusterToken: "unused",
    postgresClusterConfig: { orders: { dbName: "app", dbUser: "app", dbPassword: "unused" } },
    ...declared,
  });
  const state: Record<string, unknown> = {};
  const shared = { $, state, provider: { GCP_PROJECT_ID: "project" }, actor: {} };
  await component.providers.gcloud.pulumi({ ...shared, inputs });
  await component.providers.gcloud.allocateWithPulumiCtx({
    ...shared,
    name: "api",
    appComponentType: "http-service",
    deploymentConfig: { workloadType: "deployment", containerPort: 8080, servicePort: 8080 },
    envStore: {},
  });
}

const ofType = (suffix: string) =>
  created.filter(({ type }) => type.endsWith(suffix)).map(({ args }) => args);

test("undeclared defaults reach a workload as absent, not as empty quantities", async () => {
  await provisionThenAllocate({});
  expect(ofType(".ResourceQuota")).toEqual([]);
  const [workload] = ofType(".Deployment");
  expect(workload.spec.template.spec.containers[0].resources).toBeUndefined();
});

test("declared defaults reach a workload that states none of its own", async () => {
  await provisionThenAllocate({
    defaultNamespaceQuota: quota,
    defaultResourceLimits: quantity,
    defaultResourceRequests: quantity,
  });
  expect(ofType(".ResourceQuota").map(({ spec }) => spec.hard)).toEqual([
    {
      "requests.cpu": "4",
      "requests.memory": "8Gi",
      "limits.cpu": "4",
      "limits.memory": "8Gi",
      pods: "20",
    },
  ]);
  const [workload] = ofType(".Deployment");
  expect(workload.spec.template.spec.containers[0].resources).toEqual({
    limits: quantity,
    requests: quantity,
  });
});

test("the postgres operator release names an exact chart version", async () => {
  await provisionThenAllocate({});
  const [operator] = ofType(".Release").filter(({ chart }) => chart === "cloudnative-pg");
  expect(operator.version).toBe("0.29.1");
});

test("the monitoring agent release names an exact chart version", async () => {
  await provisionThenAllocate({
    monitoring: {
      enabled: true,
      mode: "hosted",
      grafanaCloud: {
        apiKey: "unused",
        prometheusEndpoint: "https://metrics.invalid",
        lokiEndpoint: "https://logs.invalid",
        instanceId: "1",
        lokiUserId: "2",
      },
    },
  });
  const [agent] = ofType(".Release").filter(({ chart }) => chart === "alloy");
  expect(agent.version).toBe("1.16.0");
});
