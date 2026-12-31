import { expect, test } from "bun:test";
import { loadLaunch, loadLaunchDecision } from "./load-aws-ec2";
import { allocationWith, bucket, designation, keyedWorld, preparedImage } from "./world";

const { createLaunch } = await loadLaunch();
const { accountedPath, readDecision, recordDecision } = await loadLaunchDecision();

const unattached = { attachedVolume: { mode: "none" } };
const launchable = (world: ReturnType<typeof keyedWorld>, composition: Record<string, unknown> = {}, configuration: Record<string, unknown> = {}) =>
  world.context(allocationWith(null, false), "launch-act", "run-1", "machine-1", { configuration: { ...unattached, ...configuration }, ...composition });
const only = (world: ReturnType<typeof keyedWorld>) => {
  expect(world.instances.size).toBe(1);
  return [...world.instances.values()][0];
};

test("a fresh launch boots the designated image", async () => {
  const world = keyedWorld();
  world.images.set("ami-prepared", preparedImage("ami-prepared"));
  const account = await createLaunch(world.dependencies)(launchable(world, { imageDesignation: designation("ami-prepared") }));
  expect(account.outcome).toEqual({ kind: "witnessed" });
  expect(only(world)).toMatchObject({ ImageId: "ami-prepared", RootDeviceName: "/dev/sda1" });
  expect(account.provisionPath).toEqual({ path: "fresh", reason: "no-provision-declared", imageElection: { elected: true } });
});

const unusable: Array<[string, any, any, Record<string, unknown>?]> = [
  ["image-witness-unreadable", preparedImage("ami-prepared"), { ...designation("ami-prepared"), witness: { version: 1 } }],
  ["image-unreachable-from-relationship", preparedImage("ami-prepared"), designation("ami-prepared", { region: "another-region-1" })],
  ["image-unreachable-from-relationship", null, designation("ami-prepared")],
  ["image-not-available", preparedImage("ami-prepared", { State: "pending" }), designation("ami-prepared")],
  ["image-architecture-mismatch", preparedImage("ami-prepared", { Architecture: "arm64" }), designation("ami-prepared")],
  ["image-root-exceeds-volume", preparedImage("ami-prepared"), designation("ami-prepared", { rootGiB: 65 })],
];
test("each unusable designation names its reason and boots the configured image", async () => {
  for (const [reason, image, imageDesignation] of unusable) {
    const world = keyedWorld();
    if (image) world.images.set("ami-prepared", image);
    const account = await createLaunch(world.dependencies)(launchable(world, { imageDesignation }));
    expect(account.outcome).toEqual({ kind: "witnessed" });
    expect(only(world).ImageId).toBe("ami-test-invalid");
    expect((account.provisionPath as any).imageElection).toEqual({ elected: false, reason });
  }
});

test("a designation whose description fails still launches", async () => {
  const world = keyedWorld({ fault: (command) => command === "DescribeImagesCommand" ? "UnauthorizedOperation" : null });
  const account = await createLaunch(world.dependencies)(launchable(world, { imageDesignation: designation("ami-prepared") }));
  expect(account.outcome).toEqual({ kind: "witnessed" });
  expect((account.provisionPath as any).imageElection).toEqual({ elected: false, reason: "image-unreachable-from-relationship" });
});

test("a repeated launch keeps the image it first chose", async () => {
  const world = keyedWorld();
  world.images.set("ami-prepared", preparedImage("ami-prepared"));
  world.images.set("ami-later", preparedImage("ami-later"));
  const first = await createLaunch(world.dependencies)(launchable(world, { imageDesignation: designation("ami-prepared") }));
  const { ClientToken } = only(world);
  world.images.get("ami-prepared").State = "deregistered";
  for (const identity of ["ami-prepared", "ami-later"]) {
    const repeated = await createLaunch(world.dependencies)(launchable(world, { imageDesignation: designation(identity) }));
    expect(only(world)).toMatchObject({ ClientToken, ImageId: "ami-prepared" });
    expect(repeated.provisionPath).toEqual(first.provisionPath!);
    expect(repeated.runState).toEqual(first.runState);
  }
});

test("a launch composed with neither key states no path", async () => {
  const world = keyedWorld();
  const account = await createLaunch(world.dependencies)(launchable(world));
  expect(account.runState).not.toBeNull();
  expect(Object.hasOwn(account, "provisionPath")).toBe(false);
});

test("accountedPath", () => {
  const standing = { scope: "s" } as any;
  const image = designation("ami-prepared") as any;
  const claimed = { path: "claimed" as const, memberId: "m", shapeDigest: "d".repeat(64), claimedAt: "2026-12-20T00:00:00.000Z" };
  const fresh = (imageElection: any) => ({ path: "fresh" as const, reason: "stock-empty" as const, imageElection });
  const decision = (path: any): any => ({ version: 1, path, machine: { kind: "own", imageId: "ami", rootDeviceName: "/dev/sda1" } });
  const account = (path: any, provisionStanding: any, imageDesignation: any) => accountedPath(decision(path), { provisionStanding, imageDesignation });
  expect(account(claimed, null, null)).toBeUndefined();
  expect(account(claimed, standing, image)).toEqual(claimed);
  expect(account(fresh({ elected: true }), standing, image)).toEqual(fresh({ elected: true }));
  expect(account(fresh({ elected: true }), null, image)).toEqual({ ...fresh({ elected: true }), reason: "no-provision-declared" });
  expect(account(fresh({ elected: true }), standing, null)).toEqual(fresh(null));
  expect(account(fresh(null), standing, image)).toEqual(fresh({ elected: false, reason: "launch-already-decided" }));
});

test("two launches of one run record one decision", async () => {
  const { s3 } = bucket();
  const location = { bucket: "carriage.test.invalid", runPrefix: "run", maximumObjectBytes: 1_000_000 };
  const decision = (imageId: string): any => ({
    version: 1, path: { path: "fresh", reason: "stock-empty", imageElection: null }, machine: { kind: "own", imageId, rootDeviceName: "/dev/sda1" },
  });
  const recorded = await Promise.all(["ami-first", "ami-second"].map((id) => recordDecision({ s3 } as any, location, decision(id))));
  expect(recorded).toEqual([decision("ami-first"), decision("ami-first")]);
  expect(await readDecision({ s3 } as any, location)).toEqual(decision("ami-first"));
});

test("run content is staged before a fresh machine exists", async () => {
  const world = keyedWorld();
  const stored: string[] = [];
  const send = world.dependencies.ec2.send;
  world.dependencies.ec2.send = async (command: any) => {
    if (command.constructor.name === "RunInstancesCommand") stored.push(...world.objects.keys());
    return send(command);
  };
  await createLaunch(world.dependencies)(launchable(world));
  for (const key of ["task/archive", "runner/task-runner"]) expect(stored.some((name) => name.endsWith(key))).toBe(true);
});
