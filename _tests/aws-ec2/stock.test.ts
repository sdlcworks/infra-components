import { expect, test } from "bun:test";
import { loadAwsCommon, loadLaunchDecision, loadStock, loadStockMarks, loadStockMember } from "./load-aws-ec2";
import { designation, keyedWorld, preparedImage, stockScope } from "./world";

const { awsConfigurationDigest } = await loadAwsCommon();
const { recordDecision } = await loadLaunchDecision();
const { createKeepStock } = await loadStock();
const { waitingTags } = await loadStockMarks();
const { endMember, holdMember } = await loadStockMember();

type World = ReturnType<typeof keyedWorld>;
const member = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const one = member(1);
const claimedAt = "2026-12-20T00:00:00.000Z";
const run = { version: 1 as const, kind: "run" as const, runId: "run-1", runPrefix: "runs/run-1", claimedAt };
const keep = (world: World, act: string, demand: Record<string, unknown> = {}) => {
  const context = world.stockContext(act, demand);
  const allocationState = context.allocationState && { ...context.allocationState, configurationDigest: awsConfigurationDigest(context.configuration) };
  return createKeepStock(() => world.dependencies)({ ...context, allocationState });
};
const fill = (world: World, memberId = one, demand: Record<string, unknown> = {}) => keep(world, "stock-fill", { memberId, ...demand });
const slice = ({ memberId, shapeDigest, posture, memberState }: any) => ({ memberId, shapeDigest, posture, memberState, standing: "ready" });
const stock = (world: World) => ({ dependencies: world.dependencies, configuration: world.stockContext("stock-reap").configuration, scope: stockScope });
const instanceOf = (world: World, account: any, index = 0) => world.instances.get(account.members[index].memberState.instanceId);
const ready = async (world: World, memberId = one) => {
  const filled = await fill(world, memberId);
  world.testify(memberId);
  return { filled, roster: [slice(filled.members[0])], instance: instanceOf(world, filled) };
};
const count = (world: World, command: string) => world.calls.filter((name) => name === command).length;

test("a fill creates one marked machine and answers at once", async () => {
  const world = keyedWorld();
  const account = await fill(world);
  expect(account.outcome).toEqual({ kind: "witnessed" });
  expect(account.members).toMatchObject([{ memberId: one, standing: "filling", shapeDigest: account.currentShapeDigest!, imageElection: null }]);
  const instance = instanceOf(world, account);
  expect(world.instances.size).toBe(1);
  expect(instance.HibernationOptions).toEqual({ Configured: true });
  expect(Object.fromEntries(instance.Tags.map((tag: any) => [tag.Key, tag.Value]))).toEqual({
    "sdlc:stock-scope": stockScope, "sdlc:stock-member": one, "sdlc:stock-shape": account.currentShapeDigest,
    "sdlc:stock-image": "undesignated", "sdlc:stock-standing": "waiting",
  });
  expect(world.elapsed()).toBeLessThan(5000);
});

test("a repeated fill returns the same machine and election", async () => {
  const world = keyedWorld();
  world.images.set("ami-prepared", preparedImage("ami-prepared"));
  const first = await fill(world, one, { imageDesignation: designation("ami-prepared") });
  const second = await fill(world, one, { imageDesignation: designation("ami-later") });
  expect(world.instances.size).toBe(1);
  expect(second.members).toEqual(first.members);
});

test("a fill whose repeat differs before it is described is a lost answer", async () => {
  const world = keyedWorld({ fault: (command) => command === "RunInstancesCommand" ? "IdempotentParameterMismatch" : null });
  expect((await fill(world)).outcome.kind).toBe("lost-answer");
});

test("a fill boots the designated image", async () => {
  const world = keyedWorld();
  world.images.set("ami-prepared", preparedImage("ami-prepared"));
  const account = await fill(world, one, { imageDesignation: designation("ami-prepared") });
  expect(instanceOf(world, account).ImageId).toBe("ami-prepared");
  expect(account.members[0]!.imageElection).toEqual({ elected: true });
});

test("a shape that cannot be filled is named", async () => {
  const world = keyedWorld();
  const { definition } = world.stockContext("stock-fill");
  const unknown = { ...definition, meta: { ...definition.meta, computeConstraints: { ...definition.meta.computeConstraints, kind: "colossal" } } };
  for (const [reason, demand] of [
    ["ec2-machine-class-unknown", { definition: unknown }],
    ["attached-volume-created-per-run", { configuration: { attachedVolume: { mode: "create-per-run" } } }],
  ] as const) {
    for (const act of [() => fill(world, one, demand), () => keep(world, "stock-observe", demand)]) {
      const account = await act();
      expect(account.outcome).toMatchObject({ kind: "refusal", name: "provision-unfillable-for-shape", detail: { reason } });
      expect(account.currentShapeDigest).toMatch(/^[0-9a-f]{64}$/);
    }
  }
  expect(count(world, "RunInstancesCommand")).toBe(0);
});

test("a fill establishes missing allocations and leaves standing ones alone", async () => {
  const world = keyedWorld();
  world.images.set("ami-test-invalid", { ...preparedImage("ami-test-invalid", { ImageType: "machine", VirtualizationType: "hvm", RootDeviceType: "ebs" }) });
  const established = await fill(world, one, { allocationState: null });
  expect(established.outcome).toEqual({ kind: "witnessed" });
  expect(established.allocationState).toMatchObject({ version: 1, image: { id: "ami-test-invalid" } });
  const before = count(world, "DescribeInstanceTypesCommand") + count(world, "DescribeSubnetsCommand") + count(world, "DescribeImagesCommand");
  const repeated = await fill(world, member(2), { allocationState: established.allocationState });
  expect(repeated.allocationState).toEqual(established.allocationState);
  expect(count(world, "DescribeInstanceTypesCommand") + count(world, "DescribeSubnetsCommand") + count(world, "DescribeImagesCommand")).toBe(before);
});

test("a member becomes ready only on its own testimony", async () => {
  const world = keyedWorld();
  await fill(world);
  expect((await keep(world, "stock-observe")).members).toMatchObject([{ standing: "filling" }]);
  world.testify(one);
  expect((await keep(world, "stock-observe")).members).toMatchObject([{ standing: "ready", posture: "running", imageElection: null }]);
});

test("a ready machine is hibernated, an unready one is not", async () => {
  const stops: any[] = [];
  const world = keyedWorld({ before: (command, input) => { if (command === "StopInstancesCommand") stops.push(input); } });
  const { roster, instance } = await ready(world);
  const silent = await fill(world, member(2));
  const all = [...roster, slice(silent.members[0])];
  const account = await keep(world, "stock-posture", { posture: "hibernated", roster: all });
  expect(stops).toEqual([{ InstanceIds: [instance.InstanceId], Hibernate: true }]);
  expect(account.members).toMatchObject([{ standing: "ready", posture: null }, { standing: "filling" }]);
  world.advance(17_000);
  expect((await keep(world, "stock-observe", { roster: all })).members[0]).toMatchObject({ standing: "ready", posture: "hibernated" });
  await keep(world, "stock-posture", { posture: "running", roster });
  expect(world.instances.get(instance.InstanceId).State.Name).toBe("pending");
});

test("a refused stop finishes the others and is returned", async () => {
  const refused = new Set<string>();
  const world = keyedWorld({ fault: (command, input) => command === "StopInstancesCommand" && refused.has(input.InstanceIds[0]) ? "UnauthorizedOperation" : null });
  const first = await ready(world);
  const second = await ready(world, member(2));
  refused.add(first.instance.InstanceId);
  const account = await keep(world, "stock-posture", { posture: "hibernated", roster: [...first.roster, ...second.roster] });
  expect(account.outcome).toMatchObject({ kind: "refusal", name: "aws-access-denied" });
  expect(second.instance.State.Name).toBe("stopping");
});

test("a machine claimed while it is being hibernated is woken", async () => {
  let world: World;
  world = keyedWorld({ before: async (command) => { if (command === "StopInstancesCommand") await holdMember(stock(world), one, run); } });
  const { roster, instance } = await ready(world);
  const account = await keep(world, "stock-posture", { posture: "hibernated", roster });
  expect(account.members).toMatchObject([{ standing: "claimed", claim: { runId: "run-1", claimedAt } }]);
  world.advance(6000);
  expect((await keep(world, "stock-observe")).members).toHaveLength(1);
  expect(world.instances.get(instance.InstanceId).State.Name).toBe("running");
  expect(world.elapsed()).toBeLessThan(180_000);
});

test("a reap ends a waiting machine", async () => {
  const world = keyedWorld();
  const { roster, instance } = await ready(world);
  const account = await keep(world, "stock-reap", { roster });
  expect(account.members).toMatchObject([{ memberId: one, standing: "gone", posture: null }]);
  expect(instance.State.Name).toBe("terminated");
  expect((await keep(world, "stock-reap", { roster })).members).toMatchObject([{ standing: "gone" }]);
});

test("a reap loses to a claim", async () => {
  const world = keyedWorld();
  const { roster } = await ready(world);
  await holdMember(stock(world), one, run);
  const account = await keep(world, "stock-reap", { roster });
  expect(account.members).toMatchObject([{ standing: "claimed", claim: { runId: "run-1", claimedAt } }]);
  expect(count(world, "TerminateInstancesCommand")).toBe(0);
});

test("a claim that lands while a reap contends is answered", async () => {
  const world = keyedWorld();
  const { roster } = await ready(world);
  const send = world.dependencies.s3.send;
  world.dependencies.s3.send = async (command: any) => {
    if (command.constructor.name === "PutObjectCommand" && command.input.Key.endsWith("claim.json")) {
      world.dependencies.s3.send = send;
      await holdMember(stock(world), one, run);
    }
    return send(command);
  };
  expect((await keep(world, "stock-reap", { roster })).members).toMatchObject([{ standing: "claimed" }]);
  expect(count(world, "TerminateInstancesCommand")).toBe(0);
});

test("a machine whose run decided on another is reaped", async () => {
  const world = keyedWorld();
  const { roster, instance } = await ready(world);
  await holdMember(stock(world), one, run);
  await recordDecision(world.dependencies, { bucket: "carriage.test.invalid", runPrefix: run.runPrefix, maximumObjectBytes: 1000 }, {
    version: 1, path: { path: "fresh", reason: "stock-empty", imageElection: null }, machine: { kind: "own", imageId: "ami", rootDeviceName: "/dev/sda1" },
  });
  expect((await keep(world, "stock-reap", { roster })).members).toMatchObject([{ standing: "gone" }]);
  expect(instance.State.Name).toBe("terminated");
});

test("a claim loses to a reap", async () => {
  const world = keyedWorld();
  const { roster } = await ready(world);
  await keep(world, "stock-reap", { roster });
  expect((await holdMember(stock(world), one, run)).won).toBe(false);
});

test("an unconfirmed termination still stands", async () => {
  const world = keyedWorld({ terminationHangs: true });
  const { roster } = await ready(world);
  expect((await keep(world, "stock-reap", { roster })).members).toMatchObject([{ standing: "unready" }]);
  expect(world.elapsed()).toBeLessThanOrEqual(31_000);
});

test("observation reports machines nobody recorded", async () => {
  const world = keyedWorld();
  await fill(world);
  world.instances.set("i-malformed", {
    InstanceId: "i-malformed", State: { Name: "running" },
    Tags: waitingTags({ scope: stockScope, memberId: "not a member", shapeDigest: "d".repeat(64), imageElection: null }),
  });
  const observed = await keep(world, "stock-observe");
  expect(observed.members.map(({ memberId }) => memberId).sort()).toEqual([one, "i-malformed"]);
  const adopted = observed.members.find(({ memberId }) => memberId === "i-malformed");
  expect((await keep(world, "stock-reap", { roster: [slice(adopted)] })).members).toMatchObject([{ memberId: "i-malformed", standing: "gone" }]);
  expect(world.instances.get("i-malformed").State.Name).toBe("terminated");
});

test("another scope's machine is never touched", async () => {
  const world = keyedWorld();
  const other = "e".repeat(64);
  const foreign = await fill(world, member(2), { scope: other });
  const roster = [slice(foreign.members[0])];
  const before = structuredClone(instanceOf(world, foreign));
  for (const act of ["stock-observe", "stock-reap", "stock-posture"])
    expect((await keep(world, act, { roster, posture: "hibernated" })).members).toMatchObject([{ memberId: member(2), standing: "gone" }]);
  expect((await keep(world, "stock-observe")).members).toEqual([]);
  expect(instanceOf(world, foreign)).toEqual(before);
});

test("a claim whose launch answer was lost is observed", async () => {
  const world = keyedWorld();
  const { roster } = await ready(world);
  await holdMember(stock(world), one, run);
  const claimed = [{ memberId: one, standing: "claimed", claim: { runId: "run-1", claimedAt } }];
  expect((await keep(world, "stock-observe", { roster })).members).toMatchObject(claimed);
  world.instances.clear();
  expect((await keep(world, "stock-observe", { roster })).members).toMatchObject(claimed);
});

test("a surplus machine whose termination was lost is reaped later", async () => {
  const world = keyedWorld();
  const { roster, instance } = await ready(world);
  await holdMember(stock(world), one, run);
  await endMember(stock(world), one, "i-unknown", "launch-act");
  expect((await keep(world, "stock-observe", { roster })).members).toMatchObject([{ standing: "unready" }]);
  await keep(world, "stock-reap", { roster });
  expect(instance.State.Name).toBe("terminated");
});

test("a superseded shape is still observed when it can no longer be filled", async () => {
  const world = keyedWorld();
  await ready(world);
  const account = await keep(world, "stock-observe", { configuration: { attachedVolume: { mode: "create-per-run" } } });
  expect(account.outcome).toEqual({ kind: "witnessed" });
  expect(account.members[0]!.shapeDigest).not.toBe(account.currentShapeDigest);
});

test("temporary trouble is a lost answer", async () => {
  for (const name of ["RequestLimitExceeded", "ThrottlingException"]) {
    const world = keyedWorld({ fault: (command) => command === "DescribeInstancesCommand" ? name : null });
    expect((await keep(world, "stock-observe")).outcome.kind).toBe("lost-answer");
  }
});

test("absent credentials are named", async () => {
  expect((await keep(keyedWorld(), "stock-observe", { credentials: null })).outcome).toMatchObject({ name: "ec2-credentials-required" });
});
