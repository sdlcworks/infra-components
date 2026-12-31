import { afterAll, expect, test } from "bun:test";
import { loadAwsCommon, loadE2b, loadIndex, loadKubernetes } from "./load-aws-ec2";
import { designation, keyedWorld, preparedImage, stockScope } from "./world";

const { awsConfigurationDigest } = await loadAwsCommon();
const { createAwsEc2Provider } = await loadIndex();
const { default: e2b } = await loadE2b();
const { default: kubernetes } = await loadKubernetes();

type World = ReturnType<typeof keyedWorld>;
const stockActs = ["stock-fill", "stock-reap", "stock-posture", "stock-observe"] as const;
const imageActs = ["image-prepare", "image-retire"] as const;
const memberId = "00000000-0000-4000-8000-000000000001";
const preparationId = "00000000-0000-4000-8000-0000000000aa";
const unattached = { attachedVolume: { mode: "none" } };
const accounts: unknown[] = [];
const accepted = async <A>(account: Promise<A>): Promise<A> => {
  accounts.push(await account);
  return account;
};

const keep = (world: World, act: (typeof stockActs)[number], demand: Record<string, unknown> = {}) => {
  const context = world.stockContext(act, { memberId: act === "stock-fill" ? memberId : null, ...demand });
  const allocationState = { ...context.allocationState, configurationDigest: awsConfigurationDigest(context.configuration) };
  return accepted(createAwsEc2Provider(world.dependencies).keepStock({ ...context, ...(demand.allocationState === undefined ? { allocationState } : {}) }));
};
const steward = (world: World, act: (typeof imageActs)[number], demand: Record<string, unknown> = {}) => {
  const { configuration, credentials } = world.stockContext("stock-reap");
  return accepted(createAwsEc2Provider(world.dependencies).stewardImage({
    actIdentity: `${act}-act`, act, preparationId, placement: "aws-ec2", configuration, credentials, preparationState: null,
    composition: act === "image-prepare"
      ? { identity: "c".repeat(64), files: ["bake.sh", "bootstrap.sh", "flake.lock", "flake.nix", "leased-credential.sh"].map((path) => ({ path, content: path })) }
      : null,
    image: act === "image-retire" ? { imageIdentity: "ami-prepared", witness: {} } : null,
    ...demand,
  } as any));
};
const slice = ({ memberId, shapeDigest, posture, memberState }: any) => ({ memberId, shapeDigest, posture, memberState, standing: "ready" });
const baseImage = (world: World) => world.images.set("ami-base", preparedImage("ami-base", { OwnerId: "099720109477", Name: "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-1" }));

test("aws-ec2 declares all fourteen acts", () => {
  expect(createAwsEc2Provider({} as any).getPortableMetadata().supportedActs).toEqual([
    "provision-allocations", "launch", "observe", "pause", "resume", "cancel", "retire", "retire-allocations", ...stockActs, ...imageActs,
  ]);
});

test("no realization but aws-ec2 keeps stock or stewards images", () => {
  for (const provider of [e2b, kubernetes])
    for (const act of [...stockActs, ...imageActs])
      expect(provider.getPortableMetadata().supportedActs).not.toContain(act);
});

test("a machine lives from fill to retirement through the grammar", async () => {
  const world = keyedWorld();
  const provider = createAwsEc2Provider(world.dependencies);
  world.images.set("ami-prepared", preparedImage("ami-prepared"));
  world.images.set("ami-test-invalid", preparedImage("ami-test-invalid", { ImageType: "machine", VirtualizationType: "hvm", RootDeviceType: "ebs" }));
  const filled = await keep(world, "stock-fill", { imageDesignation: designation("ami-prepared"), allocationState: null });
  world.testify(memberId);
  const roster = [slice(filled.members[0])];
  expect((await keep(world, "stock-observe", { roster })).members).toMatchObject([{ standing: "ready", posture: "running" }]);
  await keep(world, "stock-posture", { posture: "hibernated", roster });
  world.advance(17_000);
  expect((await keep(world, "stock-observe", { roster })).members).toMatchObject([{ standing: "ready", posture: "hibernated" }]);

  const context = {
    ...world.context(filled.allocationState, "launch-act", "run-1", "machine-1", { configuration: unattached }),
    provisionStanding: { scope: stockScope, posture: "hibernated", currentShapeDigest: filled.currentShapeDigest, unfillable: null, roster },
    imageDesignation: designation("ami-prepared"),
  };
  const launched = await accepted(provider.invoke("launch", context));
  expect(launched).toMatchObject({ outcome: { kind: "witnessed" }, provisionPath: { path: "claimed", memberId } });
  expect((await keep(world, "stock-observe", { roster })).members).toMatchObject([{ standing: "claimed", claim: { runId: "run-1" } }]);
  world.advance(6_000);
  const run = { ...context, runState: launched.runState, provisionStanding: null, imageDesignation: null };
  const observed = await accepted(provider.invoke("observe", { ...run, actIdentity: "observe-act" }));
  expect(observed.providerTestimony).toMatchObject({ standing: "live" });
  const retired = await accepted(provider.invoke("retire", { ...run, actIdentity: "retire-act" }));
  expect(retired.outcome).toEqual({ kind: "witnessed" });
  expect([...world.instances.values()].map(({ State }) => State.Name)).toEqual(["terminated"]);
});

test("a fresh launch from the designated image is accepted", async () => {
  const world = keyedWorld();
  world.images.set("ami-prepared", preparedImage("ami-prepared"));
  const { allocationState } = await keep(world, "stock-observe");
  const launched = await accepted(createAwsEc2Provider(world.dependencies).invoke("launch", {
    ...world.context(allocationState, "launch-act", "run-1", "machine-1", { configuration: unattached }),
    provisionStanding: { scope: stockScope, posture: "running", currentShapeDigest: null, unfillable: null, roster: [] },
    imageDesignation: designation("ami-prepared"),
  }));
  expect(launched.provisionPath).toEqual({ path: "fresh", reason: "stock-empty", imageElection: { elected: true } });
});

test("each stock and image answer satisfies the grammar", async () => {
  const troubled = (name: string) => {
    const world = keyedWorld({ fault: (command) => /^Describe(Instances|Images|Snapshots)Command$/.test(command) ? name : null });
    baseImage(world);
    return world;
  };
  const sound = keyedWorld();
  baseImage(sound);
  for (const [world, kind] of [[sound, "witnessed"], [troubled("UnauthorizedOperation"), "refusal"], [troubled("RequestLimitExceeded"), "lost-answer"]] as const) {
    for (const act of stockActs) expect([act, (await keep(world, act)).outcome.kind]).toEqual([act, kind]);
    for (const act of imageActs) expect([act, (await steward(world, act)).outcome.kind]).toEqual([act, kind]);
  }
});

test("an attested image satisfies the grammar", async () => {
  const world = keyedWorld();
  baseImage(world);
  await steward(world, "image-prepare");
  world.objects.set(`task-runs/images/${preparationId}/manifest.json`, { body: new TextEncoder().encode("{}"), metadata: {} });
  [...world.instances.values()][0].State = { Name: "stopped" };
  await steward(world, "image-prepare");
  for (const image of world.images.values()) image.State = "available";
  const { standing, image } = await steward(world, "image-prepare");
  expect(standing).toBe("attested");
  expect((await steward(world, "image-retire", { image: { imageIdentity: image!.imageIdentity, witness: image!.witness } })).standing).toBe("retired");
});

afterAll(() => {
  const { credentials } = keyedWorld().stockContext("stock-reap");
  expect(accounts.length).toBeGreaterThan(24);
  const stated = JSON.stringify(accounts);
  for (const value of [credentials.accessKeyId, credentials.secretAccessKey]) expect(stated).not.toContain(value);
});
