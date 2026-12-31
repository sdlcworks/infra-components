import { expect, test } from "bun:test";
import { loadClaim, loadLaunch, loadLifecycle, loadStockMarks, loadStockMember, loadStockShape } from "./load-aws-ec2";
import { addWaitingMachine, allocationWith, keyDigestOf, keyedVolume, keyedWorld, stockScope } from "./world";

const { awaitRunning } = await loadClaim();
const { createLaunch } = await loadLaunch();
const { createObserve } = await loadLifecycle();
const { stockMarks, waitingTags } = await loadStockMarks();
const { readHolder } = await loadStockMember();
const { stockShape } = await loadStockShape();

type World = ReturnType<typeof keyedWorld>;
type Options = NonNullable<Parameters<typeof keyedWorld>[0]>;
const member = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const one = member(1);
const unattached = { attachedVolume: { mode: "none" } };
const claimedAt = "2026-12-20T00:00:00.000Z";

const contextOf = (world: World, run = "run-1", standing: Record<string, unknown> = {}, configuration: Record<string, unknown> = unattached) => {
  const context = world.context(allocationWith(null, false), `${run}-act`, run, "machine-1", { configuration });
  const { digest } = stockShape(context.configuration, context.definition, context.runners);
  return { ...context, provisionStanding: { scope: stockScope, currentShapeDigest: digest, unfillable: null, roster: [], ...standing } };
};
const shapeOf = (world: World, configuration?: Record<string, unknown>) => contextOf(world, "run-1", {}, configuration).provisionStanding.currentShapeDigest as string;
const launch = (world: World, run = "run-1", standing: Record<string, unknown> = {}) =>
  createLaunch(world.dependencies)(contextOf(world, run, standing));
const spare = (world: World, memberId = one, fields: { shapeDigest?: string; testified?: boolean; instance?: Record<string, unknown> } = {}) =>
  addWaitingMachine(world, waitingTags({ scope: stockScope, memberId, shapeDigest: fields.shapeDigest ?? shapeOf(world), imageElection: null }), memberId, fields);
const hibernated = { State: { Name: "stopped" }, StateReason: { Code: "Client.UserInitiatedHibernate" } };
const claimed = (memberId: string, shapeDigest: string) => ({ path: "claimed" as const, memberId, shapeDigest, claimedAt });
const fresh = (reason: string) => ({ path: "fresh", reason, imageElection: null });
const count = (world: World, command: string) => world.calls.filter((name) => name === command).length;

test("an ask takes the machine that waits", async () => {
  const world = keyedWorld();
  const instance = spare(world);
  const account = await launch(world);
  expect(account.outcome).toEqual({ kind: "witnessed" });
  expect(account.provisionPath).toEqual(claimed(one, shapeOf(world)));
  expect(account.runState).toMatchObject({ instanceId: instance.InstanceId, clientToken: instance.ClientToken, rootVolumeId: instance.BlockDeviceMappings[0].Ebs.VolumeId });
  expect(count(world, "RunInstancesCommand")).toBe(0);
  expect([...world.objects.keys()].filter((key) => key.endsWith("task/archive"))).toEqual([]);
  expect(stockMarks(instance)).toMatchObject({ standing: "claimed", claim: { runId: "run-1", claimedAt } });
  const observed = await createObserve(world.dependencies)({ ...contextOf(world), runState: account.runState });
  expect(observed.providerTestimony).toMatchObject({ kind: "witnessed", standing: "live" });
});

test("two asks and one spare", async () => {
  const world = keyedWorld();
  spare(world);
  const accounts = await Promise.all([launch(world, "run-1"), launch(world, "run-2")]);
  expect(accounts.map(({ outcome }) => outcome.kind)).toEqual(["witnessed", "witnessed"]);
  expect(accounts.map(({ provisionPath }) => provisionPath?.path).sort()).toEqual(["claimed", "fresh"]);
  expect(accounts.find(({ provisionPath }) => provisionPath?.path === "fresh")!.provisionPath).toEqual(fresh("stock-empty") as any);
  expect(new Set(accounts.map(({ runState }) => runState!.instanceId)).size).toBe(2);
});

test("a hibernated machine is woken by the claim", async () => {
  const world = keyedWorld();
  spare(world, one, { instance: hibernated });
  const account = await launch(world);
  expect(account).toMatchObject({ outcome: { kind: "witnessed" }, provisionPath: { path: "claimed" } });
  expect(count(world, "StartInstancesCommand")).toBe(1);
});

test("a running machine is preferred to a hibernated one, and an older to a newer", async () => {
  const world = keyedWorld();
  spare(world, member(1), { instance: { ...hibernated, LaunchTime: "2026-12-19T00:00:00Z" } });
  spare(world, member(2), { instance: { LaunchTime: "2026-12-19T03:00:00Z" } });
  spare(world, member(3), { instance: { LaunchTime: "2026-12-19T02:00:00Z" } });
  const paths = [];
  for (const run of ["run-1", "run-2", "run-3"]) paths.push(((await launch(world, run)).provisionPath as any).memberId);
  expect(paths).toEqual([member(3), member(2), member(1)]);
});

test("a claim outlasts a stop already in flight", async () => {
  const world: World = keyedWorld({ before: async (command) => {
    if (command !== "CreateTagsCommand") return;
    const { StopInstancesCommand } = await import("@aws-sdk/client-ec2");
    await world.dependencies.ec2.send(new StopInstancesCommand({ InstanceIds: [instance.InstanceId], Hibernate: true }));
  } });
  const instance = spare(world);
  const account = await launch(world);
  expect(account).toMatchObject({ outcome: { kind: "witnessed" }, provisionPath: { path: "claimed" } });
  await awaitRunning({ dependencies: world.dependencies, configuration: contextOf(world).configuration, scope: stockScope }, instance.InstanceId, ["running"]);
  expect(instance.State.Name).toBe("running");
});

test("a claim repeated returns the same machine and instant", async () => {
  for (const point of ["claim.json", "CreateTagsCommand", "provision-path.json", "launch-ready.json"]) {
    const world = keyedWorld();
    spare(world, one);
    spare(world, member(2));
    let lost = false;
    for (const client of [world.dependencies.s3, world.dependencies.ec2]) {
      const send = client.send;
      client.send = async (command: any) => {
        const answer = await send(command);
        const name = command.constructor.name;
        if (!lost && (name === point || (name === "PutObjectCommand" && command.input.Key.endsWith(point)))) {
          lost = true;
          throw Object.assign(new Error("lost"), { name: "TimeoutError" });
        }
        return answer;
      };
    }
    const first = await launch(world);
    expect(lost).toBe(true);
    world.advance(5000);
    world.testify(one);
    world.testify(member(2));
    const repeated = await launch(world);
    const { memberId } = repeated.provisionPath as any;
    expect(repeated).toMatchObject({ outcome: { kind: "witnessed" }, provisionPath: claimed(memberId, shapeOf(world)) });
    if (first.provisionPath) expect(first.provisionPath).toEqual(repeated.provisionPath!);
    expect([...world.objects.keys()].filter((key) => key.endsWith("claim.json"))).toHaveLength(1);
    expect(count(world, "RunInstancesCommand")).toBe(0);
  }
});

test("a fresh launch repeated never claims", async () => {
  const world = keyedWorld();
  const first = await launch(world);
  expect(first.provisionPath).toEqual(fresh("stock-empty") as any);
  spare(world);
  const repeated = await launch(world);
  expect(repeated.provisionPath).toEqual(first.provisionPath!);
  expect(repeated.runState).toEqual(first.runState);
});

test("each reason holds in its order", async () => {
  const unfillable = { name: "provision-unfillable-for-shape", detail: null };
  const other = "d".repeat(64);
  const cases: Array<[string, (world: World) => void, any]> = [
    ["no-provision-declared", (world) => spare(world), null],
    ["stock-unfillable", () => {}, { currentShapeDigest: other }],
    ["stock-unfillable", () => {}, { unfillable }],
    ["stock-unfillable", (world) => spare(world, one, { shapeDigest: other }), { unfillable }],
    ["stock-stale", (world) => spare(world, one, { shapeDigest: other }), {}],
    ["stock-stale", (world) => { spare(world); world.advance(121_000); }, {}],
    ["stock-empty", (world) => { spare(world, one, { shapeDigest: other }); spare(world, member(2), { testified: false }); }, {}],
    ["stock-empty", () => {}, { currentShapeDigest: null }],
  ];
  for (const [reason, arrange, standing] of cases) {
    const world = keyedWorld();
    arrange(world);
    const context = contextOf(world, "run-1", standing ?? {});
    if (standing === null) Object.assign(context, { provisionStanding: null, imageDesignation: { placement: "aws-ec2", compositionIdentity: "c", imageIdentity: "ami", witness: {} } });
    const account = await createLaunch(world.dependencies)(context);
    expect(account.outcome).toEqual({ kind: "witnessed" });
    expect((account.provisionPath as any).reason).toBe(reason);
  }
});

test("a parked provision's ready machine is still claimed", async () => {
  const world = keyedWorld();
  spare(world);
  const account = await launch(world, "run-1", { unfillable: { name: "provision-unfillable-for-shape", detail: null } });
  expect(account.provisionPath).toEqual(claimed(one, shapeOf(world)));
});

test("a machine the roster omits may be claimed", async () => {
  const world = keyedWorld();
  spare(world, member(7));
  expect((await launch(world, "run-1", { roster: [] })).provisionPath).toEqual(claimed(member(7), shapeOf(world)));
});

test("a claim that cannot be completed launches fresh and ends the spare", async () => {
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ["CreateTagsCommand", "UnauthorizedOperation", {}],
    ["StartInstancesCommand", "InsufficientInstanceCapacity", hibernated],
  ];
  for (const [refusing, name, instance] of cases) {
    const world = keyedWorld({ fault: (command) => command === refusing ? name : null });
    const machine = spare(world, one, { instance });
    const account = await launch(world);
    expect(account).toMatchObject({ outcome: { kind: "witnessed" }, provisionPath: fresh("stock-empty") });
    expect(account.runState!.instanceId).not.toBe(machine.InstanceId);
    expect(machine.State.Name).toBe("shutting-down");
    const world2 = { dependencies: world.dependencies, configuration: contextOf(world).configuration, scope: stockScope };
    expect((await readHolder(world2, one))!.kind).toBe("reap");
  }
});

test("an unreadable stock never refuses the ask", async () => {
  const describing: Options["fault"] = (command, input) =>
    command === "DescribeInstancesCommand" && input.Filters?.some(({ Name }: any) => Name === "tag:sdlc:stock-scope") ? "UnauthorizedOperation" : null;
  const undescribed = keyedWorld({ fault: describing });
  spare(undescribed);
  const unlockable = keyedWorld();
  spare(unlockable);
  const send = unlockable.dependencies.s3.send;
  unlockable.dependencies.s3.send = async (command: any) => {
    if (command.constructor.name === "PutObjectCommand" && command.input.Key.endsWith("claim.json"))
      throw Object.assign(new Error("denied"), { name: "AccessDenied" });
    return send(command);
  };
  for (const world of [undescribed, unlockable])
    expect(await launch(world)).toMatchObject({ outcome: { kind: "witnessed" }, provisionPath: fresh("stock-empty") });
});

test("a claimed machine takes its keyed volume", async () => {
  const attached: string[] = [];
  const world: World = keyedWorld({ before: (command, input) => {
    if (command === "AttachVolumeCommand") attached.push(world.instances.get(input.InstanceId).State.Name);
  } });
  const configuration = { attachedVolume: keyedVolume };
  spare(world, one, { shapeDigest: shapeOf(world, configuration), instance: hibernated });
  let account: any;
  let allocationState: any = allocationWith(null);
  for (let act = 0; act < 8 && !account?.runState; act += 1) {
    account = await createLaunch(world.dependencies)({ ...contextOf(world, "run-1", {}, configuration), allocationState });
    allocationState = account.allocationState;
    world.testify(one);
  }
  expect(account).toMatchObject({ provisionPath: { path: "claimed", memberId: one }, runState: { attachedVolumeOwnership: "keyed" } });
  expect(attached).toEqual(["running"]);
  expect([...world.volumes.values()][0]!.Tags.some(({ Value }) => Value === keyDigestOf("machine-1"))).toBe(true);
});

test("two attempts of one launch keep one machine", async () => {
  const world = keyedWorld();
  const machines = [spare(world, member(1)), spare(world, member(2))];
  const seeing = (hidden: any) => ({
    ...world.dependencies,
    ec2: { send: async (command: any) => {
      const answer = await world.dependencies.ec2.send(command);
      if (command.constructor.name === "DescribeInstancesCommand" && command.input.Filters)
        answer.Reservations = answer.Reservations.filter(({ Instances }: any) => Instances[0].InstanceId !== hidden.InstanceId);
      return answer;
    } },
  });
  const accounts = await Promise.all(machines.map((hidden) => createLaunch(seeing(hidden))(contextOf(world))));
  expect(accounts.map(({ outcome }) => outcome.kind)).toEqual(["witnessed", "witnessed"]);
  expect(accounts[0]!.provisionPath).toEqual(accounts[1]!.provisionPath!);
  expect(accounts[0]!.runState).toEqual(accounts[1]!.runState);
  expect(machines.map(({ State }) => State.Name).sort()).toEqual(["running", "shutting-down"]);
});

test("a run that already stands is never given another machine", async () => {
  const world = keyedWorld();
  const first = await createLaunch(world.dependencies)({ ...contextOf(world), provisionStanding: null });
  for (const key of [...world.objects.keys()]) if (key.endsWith("provision-path.json")) world.objects.delete(key);
  spare(world);
  const repeated = await createLaunch(world.dependencies)({ ...contextOf(world), runState: first.runState });
  expect(repeated.runState).toEqual(first.runState);
  expect(repeated.provisionPath).toMatchObject({ path: "fresh" });
});
