import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { loadImage, loadImageElection } from "./load-aws-ec2";
import { keyedWorld, preparedImage, sha256 } from "./world";

const { createStewardImage } = await loadImage();
const { ImageWitnessSchema } = await loadImageElection();

type World = ReturnType<typeof keyedWorld>;
const preparationId = "00000000-0000-4000-8000-0000000000aa";
const prefix = `task-runs/images/${preparationId}`;
const composition = {
  identity: "c".repeat(64),
  files: ["bake.sh", "bootstrap.sh", "flake.lock", "flake.nix", "leased-credential.sh"].map((path) => ({ path, content: path.endsWith(".sh") ? `#!/bin/bash\n# ${path}\n` : path })),
};
const manifest = { version: 1, node: "22.0.0" };

const bakery = (options?: Parameters<typeof keyedWorld>[0]) => {
  const world = keyedWorld(options);
  for (const [id, CreationDate] of [["ami-base-old", "2026-11-01T00:00:00.000Z"], ["ami-base-new", "2026-12-01T00:00:00.000Z"]] as const)
    world.images.set(id, preparedImage(id, { Name: `ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-${id}`, OwnerId: "099720109477", CreationDate }));
  return world;
};
const steward = async (world: World, act: "image-prepare" | "image-retire", demand: Record<string, unknown> = {}) => {
  const { configuration, credentials } = world.stockContext("stock-reap");
  const { machine, ...rest } = demand;
  const began = world.elapsed();
  const account = await createStewardImage(() => world.dependencies)({
    actIdentity: `${act}-act`, act, preparationId, placement: "aws-ec2", credentials,
    configuration: { ...configuration, machine: { ...configuration.machine, ...(machine as object ?? {}) } },
    composition: act === "image-prepare" ? composition : null, preparationState: null, image: null, ...rest,
  } as any);
  expect(world.elapsed() - began).toBeLessThan(5000);
  return account;
};
const prepare = (world: World, preparationState: unknown = null, demand: Record<string, unknown> = {}) =>
  steward(world, "image-prepare", { preparationState, ...demand });
const builderOf = (world: World) => [...world.instances.values()].at(-1);
const store = (world: World, name: string, body: string) =>
  world.objects.set(`${prefix}/${name}`, { body: new TextEncoder().encode(body), metadata: {} });
const own = (world: World) => [...world.images.values()].filter(({ OwnerId }) => OwnerId !== "099720109477");
const powerOff = (world: World) => { builderOf(world).State = { Name: "stopped" }; };
const baked = async (options?: Parameters<typeof keyedWorld>[0]) => {
  const world = bakery(options);
  const { preparationState } = await prepare(world);
  store(world, "manifest.json", JSON.stringify(manifest));
  powerOff(world);
  return { world, preparationState };
};
const attested = async () => {
  const { world, preparationState } = await baked();
  await prepare(world, preparationState);
  own(world)[0].State = "available";
  const account = await prepare(world, preparationState);
  return { world, preparationState, account, image: { imageIdentity: account.image!.imageIdentity, witness: account.image!.witness } };
};
const nothingLeft = (world: World) => {
  expect(own(world)).toEqual([]);
  expect(world.snapshots.size).toBe(0);
  for (const { State } of world.instances.values()) expect(["shutting-down", "terminated"]).toContain(State.Name);
};

test("a bake proceeds over acts that never wait", async () => {
  const world = bakery();
  const first = await prepare(world);
  expect(first).toMatchObject({ outcome: { kind: "witnessed" }, standing: "preparing", image: null });
  expect(builderOf(world)).toMatchObject({ ImageId: "ami-base-new", InstanceType: "c6a.xlarge", HibernationOptions: { Configured: false } });
  world.advance(600_000);
  expect((await prepare(world, first.preparationState)).standing).toBe("preparing");
  expect(own(world)).toEqual([]);
  store(world, "manifest.json", JSON.stringify(manifest));
  powerOff(world);
  expect((await prepare(world, first.preparationState)).standing).toBe("preparing");
  expect(own(world)).toMatchObject([{ Name: `sdlc-dev-machine-${preparationId}`, State: "pending" }]);
  expect((await prepare(world, first.preparationState)).standing).toBe("preparing");
  own(world)[0].State = "available";
  expect((await prepare(world, first.preparationState)).standing).toBe("attested");
  expect(builderOf(world).State.Name).toBe("shutting-down");
});

test("each step repeats without a second builder or image", async () => {
  const world = bakery();
  const twice = async (earlier: unknown) => {
    const account = await prepare(world, earlier);
    const repeated = await prepare(world, earlier);
    expect(repeated).toMatchObject({ outcome: account.outcome, standing: account.standing, image: account.image });
    expect(world.instances.size).toBe(1);
    expect(own(world).length).toBeLessThanOrEqual(1);
    return account;
  };
  const { preparationState } = await twice(null);
  store(world, "manifest.json", JSON.stringify(manifest));
  powerOff(world);
  await twice(null);
  own(world)[0].State = "available";
  expect((await twice(preparationState)).standing).toBe("attested");
  world.advance(10_000);
  expect((await twice(preparationState)).standing).toBe("attested");
});

test("an attestation states what was realized", async () => {
  const { account } = await attested();
  expect(account.image!.compositionIdentity).toBe(composition.identity);
  expect(account.image!.attestation).toEqual({
    version: 1, compositionIdentity: composition.identity, manifest, bakedAt: "2026-12-20T00:00:00.000Z",
    files: composition.files.map(({ path, content }) => ({ path, sha256: sha256(content) })),
    baseImage: { id: "ami-base-new", name: "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-ami-base-new", ownerId: "099720109477" },
  });
  expect(ImageWitnessSchema.parse(account.image!.witness)).toMatchObject({ region: "test-region-1", rootGiB: 40 });
});

test("every failure is named and leaves nothing", async () => {
  const cases: Array<[string, () => Promise<{ world: World; account: any }>]> = [
    ["architecture-unsupported", async () => { const world = bakery(); return { world, account: await prepare(world, null, { machine: { architecture: "arm64" } }) }; }],
    ["bake-payload-too-large", async () => {
      const world = bakery();
      const noise = Array.from({ length: 900 }, (_, index) => sha256(String(index))).join("");
      const files = [...composition.files.slice(1), { path: "bake.sh", content: noise }];
      return { world, account: await prepare(world, null, { composition: { ...composition, files } }) };
    }],
    ["bake-failed", async () => {
      const world = bakery();
      const { preparationState } = await prepare(world);
      store(world, "bake.log", `${"x".repeat(3000)}the end`);
      const account = await prepare(world, preparationState);
      expect((account.outcome as any).detail.log).toHaveLength(2000);
      expect((account.outcome as any).detail.log).toEndWith("the end");
      return { world, account };
    }],
    ["bake-failed", async () => {
      const world = bakery();
      const { preparationState } = await prepare(world);
      powerOff(world);
      return { world, account: await prepare(world, preparationState) };
    }],
    ["bake-horizon-exceeded", async () => {
      const world = bakery();
      const { preparationState } = await prepare(world);
      world.advance(3_600_001);
      return { world, account: await prepare(world, preparationState) };
    }],
    ["image-creation-failed", async () => {
      const { world, preparationState } = await baked();
      await prepare(world, preparationState);
      own(world)[0].State = "failed";
      return { world, account: await prepare(world, preparationState) };
    }],
    ["image-creation-failed", async () => {
      const { world, preparationState } = await baked({ fault: (command) => command === "CreateImageCommand" ? "UnauthorizedOperation" : null });
      return { world, account: await prepare(world, preparationState) };
    }],
  ];
  for (const [reason, arrange] of cases) {
    const { world, account } = await arrange();
    expect(account).toMatchObject({ outcome: { kind: "refusal", name: "image-bake-failed", detail: { reason } }, standing: null, image: null });
    nothingLeft(world);
  }
});

test("the builder carries only the composition", async () => {
  let launched: any;
  const world = bakery({ before: (command, input) => { if (command === "RunInstancesCommand") launched = input; } });
  await prepare(world);
  const program = Buffer.from(launched.UserData, "base64").toString();
  expect(spawnSync("bash", ["-n"], { input: program }).status).toBe(0);
  const archive = Buffer.from(program.split("<<'ARCHIVE'")[1]!.split("\n")[1]!, "base64");
  const root = mkdtempSync(join(tmpdir(), "image-test-"));
  try {
    expect(spawnSync("tar", ["-xz", "-C", root], { input: archive }).status).toBe(0);
    expect(readdirSync(root).sort()).toEqual(composition.files.map(({ path }) => path));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const { configuration, credentials } = world.stockContext("stock-reap");
  for (const value of [configuration.machine.subnetId, configuration.machine.instanceProfileArn, configuration.region, credentials.accessKeyId, credentials.secretAccessKey])
    expect(program).not.toContain(value);
  expect(program).toContain(`s3://carriage.test.invalid/${prefix}/manifest.json`);
  expect(launched.InstanceInitiatedShutdownBehavior).toBe("stop");
  expect(launched.TagSpecifications.flatMap(({ Tags }: any) => Tags).some(({ Key }: any) => Key.startsWith("sdlc:stock-"))).toBe(false);
});

test("a preparation already lost is refused", async () => {
  const account = await prepare(bakery(), { version: 1, builderInstanceId: "i-gone", baseImage: { id: "ami", name: "n", ownerId: "o" } });
  expect(account.outcome).toMatchObject({ kind: "refusal", name: "image-bake-failed", detail: { reason: "builder-vanished" } });
});

test("retirement removes the image and every snapshot", async () => {
  const { world, image } = await attested();
  world.snapshots.set("snap-second", { SnapshotId: "snap-second", Tags: [{ Key: "sdlc:prepared-image", Value: preparationId }] });
  world.busySnapshots.add("snap-second");
  expect(await steward(world, "image-retire", { image })).toMatchObject({ outcome: { kind: "witnessed" }, standing: "retiring" });
  expect(world.snapshots.size).toBe(1);
  world.busySnapshots.clear();
  for (let act = 0; act < 2; act += 1)
    expect((await steward(world, "image-retire", { image })).standing).toBe("retired");
  nothingLeft(world);
});

test("an image this preparation did not make is never retired", async () => {
  const world = bakery();
  world.images.set("ami-foreign", preparedImage("ami-foreign"));
  const account = await steward(world, "image-retire", { image: { imageIdentity: "ami-foreign", witness: {} } });
  expect(account.outcome).toMatchObject({ kind: "refusal", name: "image-ownership-unproven" });
  expect(world.images.has("ami-foreign")).toBe(true);
  expect(world.calls.filter((name) => /Delete|Deregister|Terminate/.test(name))).toEqual([]);
});
