import { z } from "zod";

const nonempty = z.string().min(1);
const positive = z.number().int().positive();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const absolutePath = z.string().regex(/^(?:\/[A-Za-z0-9._+-]+)+$/).refine((value) => !value.split("/").includes(".."), "e2b-guest-path-invalid");

export const E2bMachineClassSchema = z.strictObject({ cpuCount: positive.nullable(), memoryMB: positive.nullable() });

export const E2bConfigurationSchema = z.strictObject({
  api: z.strictObject({
    domain: z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/),
    requestTimeoutMilliseconds: positive,
  }),
  template: z.strictObject({ name: nonempty }),
  sandbox: z.strictObject({
    liveTimeoutSeconds: positive.max(86_400),
    onTimeout: z.literal("pause"),
    allowInternetAccess: z.literal(true),
  }),
  lifecycle: z.strictObject({
    pausedRetentionSeconds: positive,
    cancelGraceMilliseconds: positive,
    providerPollMilliseconds: positive,
    commandPollMilliseconds: positive,
  }),
  carriage: z.strictObject({
    root: absolutePath,
    workingMaterialsRoot: absolutePath,
    maximumDeliveryBytes: positive,
  }),
  guest: z.strictObject({
    nodePath: absolutePath,
    tarPath: absolutePath,
    shellPath: absolutePath,
    pathDirectories: z.tuple([absolutePath], absolutePath),
  }),
  machineClasses: z.record(nonempty, E2bMachineClassSchema),
  defaultMachineClass: nonempty,
}).superRefine((value, context) => {
  const { root, workingMaterialsRoot } = value.carriage;
  if (root === workingMaterialsRoot || root.startsWith(workingMaterialsRoot + "/") || workingMaterialsRoot.startsWith(root + "/"))
    context.addIssue({ code: "custom", message: "e2b-carriage-roots-overlap" });
  if (!Object.hasOwn(value.machineClasses, value.defaultMachineClass))
    context.addIssue({ code: "custom", message: "e2b-default-machine-class-undeclared" });
});
export type E2bConfiguration = z.infer<typeof E2bConfigurationSchema>;

export const E2bCredentialsSchema = z.strictObject({ api_key: nonempty });
export type E2bCredentials = z.infer<typeof E2bCredentialsSchema>;

export const E2bComputeConstraintsSchema = z.strictObject({
  os: z.literal("linux"),
  arch: z.enum(["x86-64", "aarch64"]),
  cpu_cores: positive,
  memory_mib: positive,
  disk_gib: positive,
  egress: z.enum(["open", "none", "restricted-allowlist"]),
  ingress: z.enum(["none", "public-endpoint"]),
  confidential_inputs: z.boolean(),
  recovery: z.enum(["none", "restartable", "resumable"]),
  kind: nonempty.nullable(),
});
export type E2bComputeConstraints = z.infer<typeof E2bComputeConstraintsSchema>;

export const E2bAllocationStateSchema = z.strictObject({
  version: z.literal(1),
  configurationDigest: digest,
  template: z.strictObject({
    templateId: nonempty,
    name: nonempty,
    buildId: nonempty,
    envdVersion: nonempty,
  }),
  qualifiedConstraints: z.strictObject({
    os: z.literal("linux"),
    architecture: z.literal("x86_64"),
    vcpus: positive,
    memoryMiB: positive,
    workspaceGiB: z.number().int().nonnegative(),
    gpu: z.literal(false),
  }),
});
export type E2bAllocationState = z.infer<typeof E2bAllocationStateSchema>;

export const E2bRunStateSchema = z.strictObject({
  version: z.literal(1),
  configurationDigest: digest,
  runDigest: digest,
  sandboxId: nonempty,
  templateId: nonempty,
  deliveryDigest: digest,
  lastProviderState: z.enum(["running", "paused", "missing", "killed"]),
  pauseWitnessedAt: z.string().datetime().nullable(),
  commandSequence: z.number().int().nonnegative(),
  materialsActDigest: digest,
});
export type E2bRunState = z.infer<typeof E2bRunStateSchema>;
