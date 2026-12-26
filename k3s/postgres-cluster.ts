import { z } from "zod";

const PostgresClusterResourcesSchema = z.strictObject({
  requests: z.strictObject({ cpu: z.string(), memory: z.string() }),
  limits: z.strictObject({ memory: z.string(), cpu: z.string().optional() }),
});

// Named postgres cluster config — defined in infra config, referenced by app components.
export const PostgresClusterConfigSchema = z.object({
  instances: z.number().int().min(1).default(1),
  dbName: z.string(),
  dbUser: z.string().default("postgres"),
  dbPassword: z.string(),
  storageSize: z.string().default("10Gi"),
  storageClass: z.string().default("local-path"),
  parameters: z.record(z.string(), z.string()).optional(),
  resources: PostgresClusterResourcesSchema.optional(),
});

export function buildPostgresClusterSpec(
  clusterName: string,
  config: z.infer<typeof PostgresClusterConfigSchema>,
) {
  return {
    instances: config.instances,
    primaryUpdateStrategy: "unsupervised",
    storage: {
      size: config.storageSize,
      storageClass: config.storageClass,
    },
    bootstrap: {
      initdb: {
        database: config.dbName,
        owner: config.dbUser,
        secret: { name: `${clusterName}-credentials` },
      },
    },
    postgresql: {
      parameters: config.parameters ?? {
        shared_buffers: "128MB",
        max_connections: "100",
      },
    },
    ...(config.resources && { resources: config.resources }),
  };
}
