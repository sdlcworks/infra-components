import { DescribeInstancesCommand, type Instance, type Tag } from "@aws-sdk/client-ec2";
import type { TaskImageElection } from "@sdlcworks/components/task";
import type { AwsEc2Dependencies } from "./index";

export const STOCK_TAGS = {
  scope: "sdlc:stock-scope",
  member: "sdlc:stock-member",
  shape: "sdlc:stock-shape",
  image: "sdlc:stock-image",
  standing: "sdlc:stock-standing",
  run: "sdlc:stock-run",
  claimedAt: "sdlc:stock-claimed-at",
} as const;

const IMAGE_ELECTED = "elected";
const IMAGE_UNDESIGNATED = "undesignated";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;

export type StockClaim = { runId: string; claimedAt: string };
export type StockMarks = {
  scope: string;
  memberId: string;
  standing: "waiting" | "claimed";
  shapeDigest: string | null;
  imageElection: TaskImageElection | null;
  claim: StockClaim | null;
};

export function stockMarks(instance: Instance): StockMarks {
  const tags = new Map((instance.Tags ?? []).map(({ Key, Value }) => [Key, Value ?? ""]));
  const member = tags.get(STOCK_TAGS.member) ?? "";
  const shape = tags.get(STOCK_TAGS.shape) ?? "";
  const image = tags.get(STOCK_TAGS.image) ?? IMAGE_UNDESIGNATED;
  const runId = tags.get(STOCK_TAGS.run);
  const claimedAt = tags.get(STOCK_TAGS.claimedAt);
  const claimed = tags.get(STOCK_TAGS.standing) === "claimed";
  return {
    scope: tags.get(STOCK_TAGS.scope) ?? "",
    memberId: UUID.test(member) ? member : instance.InstanceId!,
    standing: claimed ? "claimed" : "waiting",
    shapeDigest: DIGEST.test(shape) ? shape : null,
    imageElection: image === IMAGE_UNDESIGNATED
      ? null
      : image === IMAGE_ELECTED ? { elected: true } : { elected: false, reason: image },
    claim: claimed && runId && claimedAt ? { runId, claimedAt } : null,
  };
}

const imageMark = (election: TaskImageElection | null) =>
  election === null ? IMAGE_UNDESIGNATED : election.elected ? IMAGE_ELECTED : election.reason;

export function memberTags({ scope, memberId }: Pick<StockMarks, "scope" | "memberId">): Tag[] {
  return [{ Key: STOCK_TAGS.scope, Value: scope }, { Key: STOCK_TAGS.member, Value: memberId }];
}

export function waitingTags(
  marks: Pick<StockMarks, "scope" | "memberId" | "imageElection"> & { shapeDigest: string },
): Tag[] {
  return [
    ...memberTags(marks),
    { Key: STOCK_TAGS.shape, Value: marks.shapeDigest },
    { Key: STOCK_TAGS.image, Value: imageMark(marks.imageElection) },
    { Key: STOCK_TAGS.standing, Value: "waiting" },
  ];
}

export function claimTags({ runId, claimedAt }: StockClaim): Tag[] {
  return [
    { Key: STOCK_TAGS.standing, Value: "claimed" },
    { Key: STOCK_TAGS.run, Value: runId },
    { Key: STOCK_TAGS.claimedAt, Value: claimedAt },
  ];
}

export async function describeStock(dependencies: Pick<AwsEc2Dependencies, "ec2">, scope: string): Promise<Instance[]> {
  const instances: Instance[] = [];
  let token: string | undefined;
  do {
    const page = await dependencies.ec2.send(new DescribeInstancesCommand({
      Filters: [{ Name: `tag:${STOCK_TAGS.scope}`, Values: [scope] }],
      ...(token === undefined ? {} : { NextToken: token }),
    }));
    for (const reservation of page.Reservations ?? []) instances.push(...(reservation.Instances ?? []));
    token = page.NextToken || undefined;
  } while (token !== undefined);
  return instances;
}

export const isEnding = (instance: Instance) =>
  instance.State?.Name === "shutting-down" || instance.State?.Name === "terminated";
