import { DeleteVolumeCommand, type Volume } from "@aws-sdk/client-ec2";
import {
  taskProviderLostAnswer,
  taskProviderRefusal,
  type JSONValue,
  type TaskAllocationRetirementAccount,
  type TaskAllocationRetirementHandler,
} from "@sdlcworks/components/task";
import { classifyAwsError } from "./aws-common";
import type { AwsEc2Dependencies } from "./index";
import {
  RESERVATION_TAG,
  describeVolume,
  findReservedVolume,
  recordedKeyedVolumes,
  surveyKeyedVolumes,
  volumeTag,
  withKeyedVolumes,
  withoutKeyedVolume,
} from "./keyed-volumes";
import { TRANSITION_WAIT_MILLISECONDS } from "./lifecycle";
import type { AwsEc2AllocationState, AwsEc2Configuration, AwsEc2Credentials, KeyedVolume } from "./schemas";

type Outcome = TaskAllocationRetirementAccount<AwsEc2AllocationState>["outcome"];
type Judgment =
  | { kind: "retired"; volumeId: string | null; standing: "absent" | "deleted" }
  | { kind: "remaining"; volumeId: string; reason: "not-detached"; state: string }
  | { kind: "remaining"; volumeId: string; reason: "ownership-unproven" };
type Wait = () => Promise<boolean>;

const isOutcome = (error: unknown): error is Outcome =>
  typeof error === "object" && error !== null && "kind" in error &&
  (error.kind === "refusal" || error.kind === "lost-answer");

function waitUntilDeadline(dependencies: AwsEc2Dependencies, pollMilliseconds: number): Wait {
  const deadline = dependencies.now().getTime() + TRANSITION_WAIT_MILLISECONDS;
  return async () => {
    const remaining = deadline - dependencies.now().getTime();
    if (remaining <= 0) return false;
    await dependencies.sleep(Math.min(remaining, pollMilliseconds));
    return true;
  };
}

async function reservedVolume(
  dependencies: AwsEc2Dependencies,
  entry: Extract<KeyedVolume, { provenance: "reserved" }>,
  wait: Wait,
): Promise<Volume | null> {
  if (entry.volumeId !== null) return describeVolume(dependencies, entry.volumeId);
  for (;;) {
    const volume = await findReservedVolume(dependencies, entry.reservation);
    if (volume !== null || !(await wait())) return volume;
  }
}

async function requestDeletion(dependencies: AwsEc2Dependencies, volumeId: string): Promise<"requested" | "in-use"> {
  try {
    await dependencies.ec2.send(new DeleteVolumeCommand({ VolumeId: volumeId }));
  } catch (error) {
    const code = (error as { name?: unknown }).name;
    if (code === "VolumeInUse") return "in-use";
    if (code !== "InvalidVolume.NotFound") throw classifyAwsError("DeleteVolume", "mutation", error);
  }
  return "requested";
}

async function judgeVolume(dependencies: AwsEc2Dependencies, entry: KeyedVolume, wait: Wait): Promise<Judgment> {
  const volume = entry.provenance === "reserved"
    ? await reservedVolume(dependencies, entry, wait)
    : await describeVolume(dependencies, entry.volumeId);
  if (volume === null) return { kind: "retired", volumeId: entry.volumeId, standing: "absent" };
  const volumeId = volume.VolumeId!;
  if (entry.provenance === "surveyed" || volumeTag(volume, RESERVATION_TAG) !== entry.reservation)
    return { kind: "remaining", volumeId, reason: "ownership-unproven" };
  if (volume.State !== "deleting") {
    if (volume.State !== "available")
      return { kind: "remaining", volumeId, reason: "not-detached", state: String(volume.State) };
    if (await requestDeletion(dependencies, volumeId) === "in-use")
      return { kind: "remaining", volumeId, reason: "not-detached", state: "in-use" };
  }
  while (await describeVolume(dependencies, volumeId) !== null)
    if (!(await wait())) throw taskProviderLostAnswer("DeleteVolume", { volumeId });
  return { kind: "retired", volumeId, standing: "deleted" };
}

export function createRetireAllocations(
  connect: (configuration: AwsEc2Configuration, credentials: AwsEc2Credentials) => AwsEc2Dependencies,
): TaskAllocationRetirementHandler<AwsEc2Configuration, AwsEc2Credentials, AwsEc2AllocationState> {
  return async ({ actIdentity, configuration, credentials, allocationState }) => {
    let allocation = allocationState;
    const retired: JSONValue[] = [];
    const account = (outcome: Outcome, remaining: JSONValue[] | null) =>
      ({ version: 1 as const, actIdentity, allocationState: allocation, retired, remaining, outcome });

    if (allocation === null) return account({ kind: "witnessed" }, []);
    const recorded = recordedKeyedVolumes(allocation.existingVolume);
    const unsurveyed = allocation.existingVolume === null &&
      (allocation.qualifiedConstraints.attachedVolume || configuration.attachedVolume.mode === "persistent-keyed");
    if (!unsurveyed && Object.keys(recorded ?? {}).length === 0) return account({ kind: "witnessed" }, []);
    if (credentials === null) return account(taskProviderRefusal("ec2-credentials-required", null), null);

    try {
      const dependencies = connect(configuration, credentials);
      const volumes = recorded ?? await surveyKeyedVolumes(dependencies, allocation.configurationDigest);
      allocation = withKeyedVolumes(allocation, volumes);
      const wait = waitUntilDeadline(dependencies, configuration.lifecycle.providerPollMilliseconds);
      const remaining: JSONValue[] = [];
      for (const keyDigest of Object.keys(volumes).sort()) {
        const { kind, ...judged } = await judgeVolume(dependencies, volumes[keyDigest]!, wait);
        if (kind === "remaining") {
          remaining.push({ keyDigest, ...judged });
          continue;
        }
        retired.push({ keyDigest, ...judged });
        allocation = withoutKeyedVolume(allocation, keyDigest);
      }
      return account({ kind: "witnessed" }, remaining);
    } catch (error) {
      return account(isOutcome(error) ? error : classifyAwsError("DescribeVolumes", "read", error), null);
    }
  };
}
