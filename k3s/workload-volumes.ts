import { z } from "zod";

// The declared volume vocabulary for workload pods and its pure rendering.
//
// This lives beside `index.ts` rather than inside it so the vocabulary can be
// exercised without importing the component module, whose Pulumi imports run
// V8-intrinsic setup that the test runtime cannot host.

export const SERVICE_ACCOUNT_TOKEN_PATH = "token";

export const VolumeMountSchema = z.object({
  name: z.string().describe("Volume name (must match a volume defined below)"),
  mountPath: z.string(),
  readOnly: z.boolean().default(false),
});

const ConfigMapItemSchema = z.object({
  key: z.string(),
  path: z.string().describe("Relative file path within the mount"),
});

const ConfigMapVolumeSchema = z.object({
  type: z.literal("configMap"),
  name: z.string().describe("Volume name"),
  configMapName: z.string(),
  items: z.array(ConfigMapItemSchema).min(1).optional(),
});

const SecretVolumeSchema = z.object({
  type: z.literal("secret"),
  name: z.string().describe("Volume name"),
  secretName: z.string(),
});

const EmptyDirVolumeSchema = z.object({
  type: z.literal("emptyDir"),
  name: z.string().describe("Volume name"),
  medium: z.enum(["", "Memory"]).default(""),
});

const ServiceAccountTokenVolumeSchema = z.object({
  type: z.literal("serviceAccountToken"),
  name: z.string().describe("Volume name"),
  audience: z.string().min(1),
  expirationSeconds: z.number().int().min(600).default(3600),
  mountPath: z
    .string()
    .describe("Read-only directory holding the projected token file"),
});

export const VolumeSchema = z.discriminatedUnion("type", [
  ConfigMapVolumeSchema,
  SecretVolumeSchema,
  EmptyDirVolumeSchema,
]);

export const DeploymentVolumeSchema = z.discriminatedUnion("type", [
  ConfigMapVolumeSchema,
  SecretVolumeSchema,
  EmptyDirVolumeSchema,
  ServiceAccountTokenVolumeSchema,
]);

type DeploymentVolume = z.infer<typeof DeploymentVolumeSchema>;
type VolumeMount = z.infer<typeof VolumeMountSchema>;

export function buildVolumes(volumes: DeploymentVolume[]) {
  return volumes.map((v) => {
    if (v.type === "configMap") {
      return {
        name: v.name,
        configMap: v.items
          ? { name: v.configMapName, items: v.items }
          : { name: v.configMapName },
      };
    }
    if (v.type === "secret") {
      return { name: v.name, secret: { secretName: v.secretName } };
    }
    if (v.type === "serviceAccountToken") {
      return {
        name: v.name,
        projected: {
          sources: [
            {
              serviceAccountToken: {
                audience: v.audience,
                expirationSeconds: v.expirationSeconds,
                path: SERVICE_ACCOUNT_TOKEN_PATH,
              },
            },
          ],
        },
      };
    }
    return { name: v.name, emptyDir: { medium: v.medium || undefined } };
  });
}

export function buildVolumeMounts(
  volumes: DeploymentVolume[],
  volumeMounts: VolumeMount[],
): VolumeMount[] {
  return [
    ...volumeMounts,
    ...volumes.flatMap((v) =>
      v.type === "serviceAccountToken"
        ? [{ name: v.name, mountPath: v.mountPath, readOnly: true }]
        : [],
    ),
  ];
}
