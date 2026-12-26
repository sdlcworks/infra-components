import { expect, test } from "bun:test";

import {
  DeploymentVolumeSchema,
  VolumeMountSchema,
  VolumeSchema,
  buildVolumeMounts,
  buildVolumes,
} from "../../k3s/workload-volumes";

const AUDIENCE = "sts.amazonaws.com";
const TOKEN_MOUNT = "/var/run/sdlc/organization-observation-identity";

const tokenEntry = {
  type: "serviceAccountToken" as const,
  name: "observation-identity",
  audience: AUDIENCE,
  mountPath: TOKEN_MOUNT,
};

const existingVolumes = [
  { type: "configMap", name: "settings", configMapName: "app-settings" },
  {
    type: "configMap",
    name: "observation-scope",
    configMapName: "organization-observation",
    items: [{ key: "scope.json", path: "scope.json" }],
  },
  { type: "secret", name: "creds", secretName: "app-creds" },
  { type: "emptyDir", name: "scratch" },
  { type: "emptyDir", name: "shm", medium: "Memory" },
];

const existingMounts = [
  { name: "settings", mountPath: "/etc/app" },
  {
    name: "observation-scope",
    mountPath: "/etc/sdlc/organization-observation",
    readOnly: true,
  },
  { name: "creds", mountPath: "/var/run/creds", readOnly: true },
  { name: "scratch", mountPath: "/tmp/scratch" },
  { name: "shm", mountPath: "/dev/shm" },
];

const existingRenderedVolumes = [
  { name: "settings", configMap: { name: "app-settings" } },
  {
    name: "observation-scope",
    configMap: {
      name: "organization-observation",
      items: [{ key: "scope.json", path: "scope.json" }],
    },
  },
  { name: "creds", secret: { secretName: "app-creds" } },
  { name: "scratch", emptyDir: { medium: undefined } },
  { name: "shm", emptyDir: { medium: "Memory" as const } },
];

const existingRenderedMounts = [
  { name: "settings", mountPath: "/etc/app", readOnly: false },
  {
    name: "observation-scope",
    mountPath: "/etc/sdlc/organization-observation",
    readOnly: true,
  },
  { name: "creds", mountPath: "/var/run/creds", readOnly: true },
  { name: "scratch", mountPath: "/tmp/scratch", readOnly: false },
  { name: "shm", mountPath: "/dev/shm", readOnly: false },
];

const parseVolumes = (volumes: unknown[]) =>
  volumes.map((v) => DeploymentVolumeSchema.parse(v));
const parseMounts = (mounts: unknown[]) =>
  mounts.map((m) => VolumeMountSchema.parse(m));

test("a deployment declaration accepts a service-account token projection with a bounded default expiration", () => {
  expect(DeploymentVolumeSchema.parse(tokenEntry)).toEqual({
    ...tokenEntry,
    expirationSeconds: 3600,
  });
});

test("a service-account token projection without an audience is refused", () => {
  expect(() =>
    DeploymentVolumeSchema.parse({ ...tokenEntry, audience: undefined }),
  ).toThrow();
  expect(() =>
    DeploymentVolumeSchema.parse({ ...tokenEntry, audience: "" }),
  ).toThrow();
});

test("a token expiration below the projected-token minimum is refused", () => {
  expect(() =>
    DeploymentVolumeSchema.parse({ ...tokenEntry, expirationSeconds: 599 }),
  ).toThrow();
});

test("non-deployment workload volumes refuse a service-account token projection", () => {
  expect(() => VolumeSchema.parse(tokenEntry)).toThrow();
});

test("the token projection renders the exact audience, relative path, bounded expiration and a read-only mount without subPath", () => {
  const volumes = parseVolumes([tokenEntry]);

  expect(buildVolumes(volumes)).toEqual([
    {
      name: "observation-identity",
      projected: {
        sources: [
          {
            serviceAccountToken: {
              audience: AUDIENCE,
              expirationSeconds: 3600,
              path: "token",
            },
          },
        ],
      },
    },
  ]);

  const mounts = buildVolumeMounts(volumes, []);
  expect(mounts).toEqual([
    { name: "observation-identity", mountPath: TOKEN_MOUNT, readOnly: true },
  ]);
  expect(mounts[0]).not.toHaveProperty("subPath");
});

test("a workload without the projection renders no token volume and unchanged mounts", () => {
  const volumes = parseVolumes(existingVolumes);
  const mounts = parseMounts(existingMounts);

  const renderedVolumes = buildVolumes(volumes);
  expect(renderedVolumes).toEqual(existingRenderedVolumes);
  expect(renderedVolumes.some((v) => "projected" in v)).toBe(false);
  expect(buildVolumeMounts(volumes, mounts)).toEqual(existingRenderedMounts);
  expect(buildVolumes([])).toEqual([]);
  expect(buildVolumeMounts([], [])).toEqual([]);
});

test("existing volume kinds render as before alongside the projection", () => {
  const volumes = parseVolumes([...existingVolumes, tokenEntry]);
  const mounts = parseMounts(existingMounts);

  expect(buildVolumes(volumes)).toEqual([
    ...existingRenderedVolumes,
    {
      name: "observation-identity",
      projected: {
        sources: [
          {
            serviceAccountToken: {
              audience: AUDIENCE,
              expirationSeconds: 3600,
              path: "token",
            },
          },
        ],
      },
    },
  ]);
  expect(buildVolumeMounts(volumes, mounts)).toEqual([
    ...existingRenderedMounts,
    { name: "observation-identity", mountPath: TOKEN_MOUNT, readOnly: true },
  ]);
});

test("existing volume kinds parse identically for every workload kind", () => {
  for (const v of existingVolumes) {
    expect(DeploymentVolumeSchema.parse(v)).toEqual(VolumeSchema.parse(v));
  }
});

test("a configMap volume without items renders only the configMap name", () => {
  const [rendered] = buildVolumes(
    parseVolumes([
      { type: "configMap", name: "settings", configMapName: "app-settings" },
    ]),
  );
  expect(rendered).toEqual({ name: "settings", configMap: { name: "app-settings" } });
  expect((rendered as { configMap: object }).configMap).not.toHaveProperty("items");
});
