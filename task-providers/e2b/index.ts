import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  TaskProvider,
  taskProviderRefusal,
  type TaskProviderLifecycleHandler,
} from "@sdlcworks/components/task";
import { createE2bPort } from "./client";
import {
  createCancel,
  createLaunch,
  createObserve,
  createPause,
  createProvisionAllocations,
  createResume,
  createRetire,
  retireAllocations,
  type E2bDependencies,
} from "./lifecycle";
import {
  E2bAllocationStateSchema,
  E2bComputeConstraintsSchema,
  E2bConfigurationSchema,
  E2bCredentialsSchema,
  E2bRunStateSchema,
  type E2bAllocationState,
  type E2bConfiguration,
  type E2bCredentials,
  type E2bRunState,
} from "./schemas";

type Handler = TaskProviderLifecycleHandler<E2bConfiguration, E2bCredentials, E2bAllocationState, E2bRunState>;
type Factory = (dependencies: E2bDependencies) => Handler;
const acts = { provisionAllocations: createProvisionAllocations, launch: createLaunch, observe: createObserve, pause: createPause, resume: createResume, cancel: createCancel, retire: createRetire } satisfies Record<string, Factory>;

export function createE2bProvider(handlers: Record<keyof typeof acts, Handler> & { retireAllocations: typeof retireAllocations }) {
  return new TaskProvider<E2bConfiguration, E2bCredentials, E2bAllocationState, E2bRunState>({
    configurationSchema: E2bConfigurationSchema,
    credentialSchema: E2bCredentialsSchema,
    allocationStateSchema: E2bAllocationStateSchema,
    runStateSchema: E2bRunStateSchema,
    computeConstraintsSchema: E2bComputeConstraintsSchema,
    capabilities: { "provision-allocations": true, launch: true, observe: true, pause: true, resume: true, cancel: true, retire: true, "retire-allocations": true, "stock-fill": false, "stock-reap": false, "stock-posture": false, "stock-observe": false, "image-prepare": false, "image-retire": false },
    runtimeEnvelope: { maximumRuntimeSeconds: null, admitsTimeoutAbsent: true },
    admitTask: ({ computeDemand, relationshipConfig, allocationState }) => {
      const demand = E2bComputeConstraintsSchema.parse(computeDemand);
      const qualified = allocationState.qualifiedConstraints;
      const refused =
        allocationState.template.name !== relationshipConfig.template.name ||
        demand.arch !== "x86-64" ||
        demand.cpu_cores > qualified.vcpus ||
        demand.memory_mib > qualified.memoryMiB ||
        demand.disk_gib > qualified.workspaceGiB ||
        demand.egress !== "open" ||
        demand.ingress !== "none";
      return refused
        ? taskProviderRefusal("e2b-compute-demand-not-admitted", null)
        : { kind: "admitted", nativeRuntimeCeiling: { mode: "unbounded" } };
    },
    handlers,
  });
}

export function e2bHandlers(dependencies: (configuration: E2bConfiguration, credentials: E2bCredentials) => E2bDependencies): Record<keyof typeof acts, Handler> {
  return Object.fromEntries(Object.entries(acts).map(([name, factory]) => [name, (async (context) =>
    factory(dependencies(E2bConfigurationSchema.parse(context.configuration), E2bCredentialsSchema.parse(context.credentials)))(context)) satisfies Handler])) as Record<keyof typeof acts, Handler>;
}

const fetchContent = async (uri: string) =>
  uri.startsWith("file:")
    ? new Uint8Array(await readFile(fileURLToPath(uri)))
    : uri.startsWith("/")
      ? new Uint8Array(await readFile(uri))
      : new Uint8Array(await (await fetch(uri)).arrayBuffer());

export default createE2bProvider({
  ...e2bHandlers((configuration, credentials) => ({
    port: createE2bPort(configuration, credentials),
    now: () => new Date(),
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    fetchContent,
  })),
  retireAllocations,
});
