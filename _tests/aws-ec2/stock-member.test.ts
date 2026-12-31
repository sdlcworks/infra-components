import { expect, test } from "bun:test";
import { loadLaunchDecision, loadStockMarks, loadStockMember, loadStockShape } from "./load-aws-ec2";
import { allocationWith, keyedWorld, memberPrefix, stockScope } from "./world";

const { recordDecision } = await loadLaunchDecision();
const { stockMarks, waitingTags, claimTags, describeStock } = await loadStockMarks();
const { stockShape } = await loadStockShape();
const { holdMember, standingClaim, witnessAbsent, witnessMember } = await loadStockMember();

const memberId = "00000000-0000-4000-8000-000000000001";
const shapeDigest = "d".repeat(64);
const claimedAt = "2026-12-20T00:00:00.000Z";
const run = (runId: string, at = claimedAt) => ({ version: 1 as const, kind: "run" as const, runId, runPrefix: `runs/${runId}`, claimedAt: at });
const reap = { version: 1 as const, kind: "reap" as const, actIdentity: "reap-act", at: claimedAt };

function stocked() {
  const world = keyedWorld();
  const { configuration } = world.context(allocationWith(null, false), "act");
  const instance: any = {
    InstanceId: "i-spare", State: { Name: "running" }, BlockDeviceMappings: [],
    Tags: waitingTags({ scope: stockScope, memberId, shapeDigest, imageElection: null }),
  };
  world.instances.set("i-spare", instance);
  return { world, instance, stock: { dependencies: world.dependencies, configuration, scope: stockScope } };
}
const claimedDecision = (named: string): any => ({
  version: 1, path: { path: "claimed", memberId: named, shapeDigest, claimedAt }, machine: { kind: "waiting", instanceId: "i-spare" },
});
const decide = (stock: any, runId: string, named: string) => recordDecision(stock.dependencies, {
  bucket: stock.configuration.statusCarriage.bucket, runPrefix: `runs/${runId}`, maximumObjectBytes: 1_000_000,
}, claimedDecision(named));

test("every provider truth gives one standing", async () => {
  type Case = [string, (s: ReturnType<typeof stocked>) => unknown, { standing: string; posture: string | null }];
  const state = (s: ReturnType<typeof stocked>, Name: string, Code?: string) => {
    s.instance.State = { Name };
    if (Code) s.instance.StateReason = { Code };
  };
  const cases: Case[] = [
    ["claimed by its tags", (s) => { s.instance.Tags = [...s.instance.Tags.filter((tag: any) => tag.Key !== "sdlc:stock-standing"), ...claimTags({ runId: "run-1", claimedAt })]; }, { standing: "claimed", posture: null }],
    ["claimed by its lock", (s) => holdMember(s.stock, memberId, run("run-1")), { standing: "claimed", posture: null }],
    ["ending", (s) => state(s, "shutting-down"), { standing: "gone", posture: null }],
    ["ended", (s) => state(s, "terminated"), { standing: "gone", posture: null }],
    ["held by a reap", async (s) => { s.world.testify(memberId); await holdMember(s.stock, memberId, reap); }, { standing: "unready", posture: null }],
    ["held by a run that decided on another", async (s) => { s.world.testify(memberId); await holdMember(s.stock, memberId, run("run-1")); await decide(s.stock, "run-1", "another"); }, { standing: "unready", posture: null }],
    ["pending", (s) => { s.world.testify(memberId); state(s, "pending"); }, { standing: "filling", posture: null }],
    ["silent", () => {}, { standing: "filling", posture: null }],
    ["faulted", (s) => s.world.testify(memberId, "faulted"), { standing: "filling", posture: null }],
    ["prepared 120 s ago", (s) => { s.world.testify(memberId); s.world.advance(120_000); }, { standing: "ready", posture: "running" }],
    ["prepared 121 s ago", (s) => { s.world.testify(memberId); s.world.advance(121_000); }, { standing: "unready", posture: "running" }],
    ["hibernating", (s) => { s.world.testify(memberId); state(s, "stopping", "Client.UserInitiatedHibernate"); }, { standing: "ready", posture: null }],
    ["hibernated", (s) => { s.world.testify(memberId); s.world.advance(9_000_000); state(s, "stopped", "Client.UserInitiatedHibernate"); }, { standing: "ready", posture: "hibernated" }],
    ["stopped otherwise", (s) => { s.world.testify(memberId); state(s, "stopped", "Client.UserInitiatedShutdown"); }, { standing: "unready", posture: null }],
  ];
  for (const [name, arrange, expected] of cases) {
    const s = stocked();
    await arrange(s);
    const witness = await witnessMember(s.stock, s.instance);
    expect({ name, standing: witness.standing, posture: witness.posture }).toEqual({ name, ...expected } as any);
    expect(witness.claim).toEqual(expected.standing === "claimed" ? { runId: "run-1", claimedAt } : null);
    expect(witness.imageElection).toBeNull();
  }
});

test("claimed tags never outlive a lock its run gave up", async () => {
  const s = stocked();
  s.instance.Tags.push(...claimTags({ runId: "run-1", claimedAt }));
  await holdMember(s.stock, memberId, reap);
  expect((await witnessMember(s.stock, s.instance)).standing).toBe("unready");
});

test("the lock has one winner", async () => {
  const { stock } = stocked();
  const held = await Promise.all(["run-1", "run-2"].map((runId) => holdMember(stock, memberId, run(runId))));
  expect(held.filter(({ won }) => won)).toHaveLength(1);
  expect(held[0]!.holder).toEqual(held[1]!.holder);
});

test("a repeated hold keeps its first instant", async () => {
  const { stock } = stocked();
  await holdMember(stock, memberId, run("run-1"));
  expect(await holdMember(stock, memberId, run("run-1", "2026-12-21T00:00:00.000Z"))).toEqual({ won: true, holder: run("run-1") });
});

test("a run that decided on another machine does not hold this one", async () => {
  const { stock } = stocked();
  await holdMember(stock, memberId, run("run-1"));
  expect(await standingClaim(stock, memberId)).toEqual({ runId: "run-1", claimedAt });
  await decide(stock, "run-1", "another");
  expect(await standingClaim(stock, memberId)).toBeNull();
});

test("a member no longer described keeps the claim its lock records", async () => {
  const { world, stock } = stocked();
  world.instances.clear();
  const slice = { memberId, shapeDigest, standing: "ready" as const, posture: null, memberState: { version: 1, instanceId: "i-spare" } };
  expect((await witnessAbsent(stock, slice)).standing).toBe("gone");
  await holdMember(stock, memberId, run("run-1"));
  expect(await witnessAbsent(stock, slice)).toMatchObject({ standing: "claimed", claim: { runId: "run-1", claimedAt } });
});

const shaping = () => {
  const { configuration, definition, runners } = keyedWorld().context(allocationWith(null, false), "act");
  return { configuration: { ...configuration, attachedVolume: { mode: "none" } }, definition, runners } as any;
};
const digestOf = ({ configuration, definition, runners }: any) => stockShape(configuration, definition, runners).digest;

test("a shape ignores the image designation and the run", () => {
  const world = keyedWorld();
  const digests = [["act-1", "run-1", null], ["act-2", "run-2", { imageIdentity: "ami" }]].map(([act, runId, imageDesignation]) =>
    digestOf(world.context(allocationWith(null, false), act as string, runId as string, "machine", { imageDesignation })));
  expect(digests[0]).toBe(digests[1]!);
});

test("a shape changes with each of its constituents", () => {
  const base = shaping();
  const changed = [
    { ...base, configuration: { ...base.configuration, region: "another" } },
    { ...base, definition: { ...base.definition, meta: { ...base.definition.meta, computeConstraints: { ...base.definition.meta.computeConstraints, kind: "other" } } } },
    { ...base, definition: { ...base.definition, program: { ...base.definition.program, entryFiles: [{ path: "a", content: "b" }] } } },
    { ...base, definition: { ...base.definition, entry: { flakeSelector: "other" } } },
    { ...base, runners: { ...base.runners, linuxAmd64: { path: "/runners/amd64", sha256: "9".repeat(64) } } },
  ].map(digestOf);
  expect(new Set([digestOf(base), ...changed]).size).toBe(6);
});

test("an unfillable shape still has a digest", () => {
  const base = shaping();
  const unknown = { ...base.definition, meta: { ...base.definition.meta, computeConstraints: { ...base.definition.meta.computeConstraints, kind: "colossal" } } };
  expect(stockShape(base.configuration, unknown, base.runners)).toEqual({ digest: expect.stringMatching(/^[0-9a-f]{64}$/), kind: "unfillable", reason: "ec2-machine-class-unknown" });
  expect(stockShape({ ...base.configuration, attachedVolume: { mode: "create-per-run" } }, base.definition, base.runners))
    .toEqual({ digest: expect.stringMatching(/^[0-9a-f]{64}$/), kind: "unfillable", reason: "attached-volume-created-per-run" });
});

test("an unreadable member mark is named by its provider id", () => {
  expect(stockMarks({ InstanceId: "i-1", Tags: [] }).memberId).toBe("i-1");
  expect(stockMarks({ InstanceId: "i-1", Tags: [{ Key: "sdlc:stock-member", Value: "../x" }] }).memberId).toBe("i-1");
});

test("every page of a scope is described", async () => {
  const world = keyedWorld({ pageSize: 2 });
  for (let index = 0; index < 5; index += 1)
    world.instances.set(`i-${index}`, { InstanceId: `i-${index}`, State: { Name: "running" }, Tags: waitingTags({ scope: stockScope, memberId, shapeDigest, imageElection: null }) });
  expect(await describeStock(world.dependencies, stockScope)).toHaveLength(5);
  expect(memberPrefix(memberId)).toContain(stockScope);
});
