// sdlc:claim node:k3s
import { expect, test } from "bun:test";

import {
  PostgresClusterConfigSchema,
  buildPostgresClusterSpec,
} from "../../k3s/postgres-cluster";

const declared = { dbName: "app", dbUser: "app", dbPassword: "unused" };
const resources = {
  requests: { cpu: "400m", memory: "1Gi" },
  limits: { memory: "2Gi" },
};
const undeclaredSpec = {
  instances: 1,
  primaryUpdateStrategy: "unsupervised",
  storage: { size: "10Gi", storageClass: "local-path" },
  bootstrap: {
    initdb: {
      database: "app",
      owner: "app",
      secret: { name: "orders-credentials" },
    },
  },
  postgresql: {
    parameters: { shared_buffers: "128MB", max_connections: "100" },
  },
};

test("a cluster that declares no resources keeps its existing spec", () => {
  const spec = buildPostgresClusterSpec(
    "orders",
    PostgresClusterConfigSchema.parse(declared),
  );
  expect(spec).toEqual(undeclaredSpec);
  expect("resources" in spec).toBe(false);
});

test("a declared reservation and connection ceiling reach the cluster", () => {
  const parameters = { shared_buffers: "128MB", max_connections: "200" };
  expect(
    buildPostgresClusterSpec(
      "orders",
      PostgresClusterConfigSchema.parse({ ...declared, parameters, resources }),
    ),
  ).toEqual({ ...undeclaredSpec, postgresql: { parameters }, resources });
});

test("an unknown or incomplete resource declaration is refused", () => {
  for (const wrong of [
    { ...resources, request: resources.requests },
    { ...resources, limits: { memory: "2Gi", mem: "2Gi" } },
    { limits: resources.limits },
    { requests: resources.requests },
  ]) {
    expect(
      PostgresClusterConfigSchema.safeParse({ ...declared, resources: wrong })
        .success,
    ).toBe(false);
  }
});
