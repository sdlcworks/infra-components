import {
  TaskProvider,
  taskProviderRefusal,
  type TaskAllocationRetirementHandler,
  type TaskImageStewardshipHandler,
  type TaskProviderLifecycleHandler,
  type TaskStockKeepingHandler,
} from "@sdlcworks/components/task";
import type { AwsCommonDependencies } from "./aws-common";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createAwsEc2Clients } from "./client";
import { createStewardImage } from "./image";
import { createLaunch } from "./launch";
import {
  createCancel,
  createObserve,
  createPause,
  createResume,
  createRetire,
} from "./lifecycle";
import { createProvisionAllocations } from "./provision";
import { createRetireAllocations } from "./retire-allocations";
import {
  AwsEc2AllocationStateSchema,
  AwsEc2ComputeConstraintsSchema,
  AwsEc2ConfigurationSchema,
  AwsEc2CredentialsSchema,
  AwsEc2RunStateSchema,
  type AwsEc2AllocationState,
  type AwsEc2Configuration,
  type AwsEc2Credentials,
  type AwsEc2RunState,
} from "./schemas";
import { createKeepStock } from "./stock";

export type AwsEc2Dependencies = AwsCommonDependencies & {
  ec2: { send(command: unknown): Promise<any> };
  iam: { send(command: unknown): Promise<any> };
};

type Handler = TaskProviderLifecycleHandler<
  AwsEc2Configuration,
  AwsEc2Credentials,
  AwsEc2AllocationState,
  AwsEc2RunState
>;

type Handlers = Partial<Record<"provisionAllocations" | "launch" | "observe" | "pause" | "resume" | "cancel" | "retire", Handler>> & {
  retireAllocations?: TaskAllocationRetirementHandler<AwsEc2Configuration, AwsEc2Credentials, AwsEc2AllocationState>;
  keepStock?: TaskStockKeepingHandler<AwsEc2Configuration, AwsEc2Credentials, AwsEc2AllocationState>;
  stewardImage?: TaskImageStewardshipHandler<AwsEc2Configuration, AwsEc2Credentials>;
};

export function createAwsEc2Provider(
  dependencies: AwsEc2Dependencies,
  handlers: Handlers = {},
) {
  const provisionAllocations = handlers.provisionAllocations ?? createProvisionAllocations(dependencies);
  const launch = handlers.launch ?? createLaunch(dependencies);
  return new TaskProvider<
    AwsEc2Configuration,
    AwsEc2Credentials,
    AwsEc2AllocationState,
    AwsEc2RunState
  >({
    configurationSchema: AwsEc2ConfigurationSchema,
    credentialSchema: AwsEc2CredentialsSchema,
    allocationStateSchema: AwsEc2AllocationStateSchema,
    runStateSchema: AwsEc2RunStateSchema,
    computeConstraintsSchema: AwsEc2ComputeConstraintsSchema,
    capabilities: {
      "provision-allocations": true,
      launch: true,
      observe: true,
      pause: true,
      resume: true,
      cancel: true,
      retire: true,
      "retire-allocations": true,
      "stock-fill": true,
      "stock-reap": true,
      "stock-posture": true,
      "stock-observe": true,
      "image-prepare": true,
      "image-retire": true,
    },
    runtimeEnvelope: { maximumRuntimeSeconds: null, admitsTimeoutAbsent: true },
    admitTask: ({ computeDemand, relationshipConfig, allocationState }) => {
      const demand = AwsEc2ComputeConstraintsSchema.parse(computeDemand);
      const qualified = allocationState.qualifiedConstraints;
      const architecture = demand.arch === "x86-64" ? "x86_64" : "arm64";
      const refused =
        architecture !== qualified.architecture ||
        demand.cpu_cores > qualified.vcpus ||
        demand.memory_mib > qualified.memoryMiB ||
        demand.disk_gib > qualified.workspaceGiB ||
        demand.egress !== "open" ||
        demand.ingress !== "none" ||
        (demand.recovery === "resumable" && relationshipConfig.lifecycle.pauseMode !== "hibernate");
      return refused
        ? taskProviderRefusal("ec2-compute-demand-not-admitted", null)
        : { kind: "admitted", nativeRuntimeCeiling: { mode: "unbounded" } };
    },
    handlers: {
      provisionAllocations,
      launch,
      observe: handlers.observe ?? createObserve(dependencies),
      pause: handlers.pause ?? createPause(dependencies),
      resume: handlers.resume ?? createResume(dependencies),
      cancel: handlers.cancel ?? createCancel(dependencies),
      retire: handlers.retire ?? createRetire(dependencies),
      retireAllocations: handlers.retireAllocations ?? createRetireAllocations(() => dependencies),
      keepStock: handlers.keepStock ?? createKeepStock(() => dependencies),
      stewardImage: handlers.stewardImage ?? createStewardImage(() => dependencies),
    },
  });
}

const invocationDependencies = (
  configuration: AwsEc2Configuration,
  credentials: AwsEc2Credentials,
): AwsEc2Dependencies => ({
  ...createAwsEc2Clients(configuration, credentials),
  now: () => new Date(),
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  fetchContent: async (uri) =>
    uri.startsWith("file:")
      ? new Uint8Array(await readFile(fileURLToPath(uri)))
      : uri.startsWith("/")
        ? new Uint8Array(await readFile(uri))
        : new Uint8Array(await (await fetch(uri)).arrayBuffer()),
});

const invocationHandler = (factory: (dependencies: AwsEc2Dependencies) => Handler): Handler =>
  async (context) =>
    factory(
      invocationDependencies(
        AwsEc2ConfigurationSchema.parse(context.configuration),
        AwsEc2CredentialsSchema.parse(context.credentials),
      ),
    )(context);

const provider = createAwsEc2Provider({} as AwsEc2Dependencies, {
  provisionAllocations: invocationHandler(createProvisionAllocations),
  launch: invocationHandler(createLaunch),
  observe: invocationHandler(createObserve),
  pause: invocationHandler(createPause),
  resume: invocationHandler(createResume),
  cancel: invocationHandler(createCancel),
  retire: invocationHandler(createRetire),
  retireAllocations: createRetireAllocations(invocationDependencies),
  keepStock: createKeepStock(invocationDependencies),
  stewardImage: createStewardImage(invocationDependencies),
});

export default provider;
