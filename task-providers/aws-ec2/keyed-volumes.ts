import {
  CreateVolumeCommand,
  DescribeVolumesCommand,
  type Volume,
} from "@aws-sdk/client-ec2";
import {
  taskProviderLostAnswer,
  taskProviderRefusal,
  type TaskRealizationContext,
} from "@sdlcworks/components/task";
import { awsNativeJSON, sha256 } from "./aws-common";
import type { AwsEc2Dependencies } from "./index";
import { TRANSITION_WAIT_MILLISECONDS } from "./lifecycle";
import { ebsShape } from "./machine-input";
import type {
  AwsEc2AllocationState,
  AwsEc2Configuration,
  AwsEc2Credentials,
  AwsEc2RunState,
  KeyedVolume,
} from "./schemas";

type Context = TaskRealizationContext<AwsEc2Configuration, AwsEc2Credentials, AwsEc2AllocationState, AwsEc2RunState>;
type PersistentKeyedVolume = Extract<AwsEc2Configuration["attachedVolume"], { mode: "persistent-keyed" }>;
type KeyedVolumes = Record<string, KeyedVolume>;

const KEY_TAG = "sdlc:persistent-key";
const RELATIONSHIP_TAG = "sdlc:relationship-digest";
export const RESERVATION_TAG = "sdlc:persistent-reservation";

export const volumeTag = (volume: Volume, key: string): string | undefined =>
  volume.Tags?.find((tag) => tag.Key === key)?.Value;

export function recordedKeyedVolumes(recorded: AwsEc2AllocationState["existingVolume"]): KeyedVolumes | null {
  return recorded !== null && "mode" in recorded ? recorded.volumes : null;
}

export function withKeyedVolumes(allocation: AwsEc2AllocationState, volumes: KeyedVolumes): AwsEc2AllocationState {
  return { ...allocation, existingVolume: { mode: "keyed", volumes } };
}

export function withoutKeyedVolume(allocation: AwsEc2AllocationState, keyDigest: string): AwsEc2AllocationState {
  const { [keyDigest]: _removed, ...volumes } = recordedKeyedVolumes(allocation.existingVolume) ?? {};
  return withKeyedVolumes(allocation, volumes);
}

async function taggedVolumes(dependencies: AwsEc2Dependencies, key: string, value: string): Promise<Volume[]> {
  const volumes: Volume[] = [];
  let token: string | undefined;
  do {
    const page = await dependencies.ec2.send(new DescribeVolumesCommand({
      Filters: [{ Name: `tag:${key}`, Values: [value] }],
      ...(token === undefined ? {} : { NextToken: token }),
    }));
    volumes.push(...(page.Volumes ?? []));
    token = page.NextToken || undefined;
  } while (token !== undefined);
  return volumes;
}

const ambiguous = (volumes: Volume[]) =>
  taskProviderRefusal("ec2-persistent-volume-ambiguous", awsNativeJSON(volumes));

export async function surveyKeyedVolumes(
  dependencies: AwsEc2Dependencies,
  configurationDigest: string,
): Promise<KeyedVolumes> {
  const surveyed: KeyedVolumes = {};
  const volumes = await taggedVolumes(dependencies, RELATIONSHIP_TAG, configurationDigest);
  for (const volume of volumes) {
    const keyDigest = volumeTag(volume, KEY_TAG);
    if (keyDigest === undefined) continue;
    if (Object.hasOwn(surveyed, keyDigest))
      throw ambiguous(volumes.filter((candidate) => volumeTag(candidate, KEY_TAG) === keyDigest));
    surveyed[keyDigest] = { provenance: "surveyed", volumeId: volume.VolumeId! };
  }
  return surveyed;
}

export async function findReservedVolume(dependencies: AwsEc2Dependencies, reservation: string): Promise<Volume | null> {
  const volumes = (await taggedVolumes(dependencies, RESERVATION_TAG, reservation))
    .filter((volume) => volume.State !== "deleted");
  if (volumes.length > 1) throw ambiguous(volumes);
  return volumes[0] ?? null;
}

export async function describeVolume(dependencies: AwsEc2Dependencies, volumeId: string): Promise<Volume | null> {
  try {
    const described = await dependencies.ec2.send(new DescribeVolumesCommand({ VolumeIds: [volumeId] }));
    const volume: Volume | undefined = described.Volumes?.[0];
    return volume === undefined || volume.State === "deleted" ? null : volume;
  } catch (error) {
    if ((error as { name?: unknown }).name === "InvalidVolume.NotFound") return null;
    throw error;
  }
}

function requestedKeyDigest(context: Context, volume: PersistentKeyedVolume): string {
  const keyName = volume.keyInputPointer.slice(1);
  const document = context.inputDocument;
  const key = typeof document === "object" && document !== null && Object.hasOwn(document, keyName)
    ? (document as Record<string, unknown>)[keyName]
    : null;
  if (typeof key !== "string" || key.length === 0)
    throw taskProviderRefusal("ec2-persistent-key-missing", null);
  return sha256(`sdlc-persistent-volume-v1\0${key}`);
}

const reserve = (context: Context): KeyedVolume => ({
  provenance: "reserved",
  reservation: sha256(`sdlc-persistent-reservation-v1\0${context.actIdentity}`),
  volumeId: null,
});

async function establishVolume(
  dependencies: AwsEc2Dependencies,
  volume: PersistentKeyedVolume,
  keyDigest: string,
  reservation: string,
  zone: string,
): Promise<string> {
  const found = await findReservedVolume(dependencies, reservation);
  if (found?.VolumeId) return found.VolumeId;
  const { VolumeSize, ...shape } = ebsShape(volume);
  const created: Volume = await dependencies.ec2.send(new CreateVolumeCommand({
    ...shape, Size: VolumeSize, AvailabilityZone: zone,
    ClientToken: sha256(`create\0${reservation}`),
    TagSpecifications: [{
      ResourceType: "volume",
      Tags: [{ Key: KEY_TAG, Value: keyDigest }, { Key: RESERVATION_TAG, Value: reservation }],
    }],
  }));
  if (!created.VolumeId) throw taskProviderLostAnswer("CreateVolume", null);
  return created.VolumeId;
}

async function usableVolume(
  dependencies: AwsEc2Dependencies,
  context: Context,
  volumeId: string,
  zone: string,
): Promise<"ready" | "absent"> {
  const deadline = dependencies.now().getTime() + TRANSITION_WAIT_MILLISECONDS;
  for (;;) {
    const volume = await describeVolume(dependencies, volumeId);
    if (volume !== null && volume.State !== "creating" && volume.State !== "deleting") {
      if (volume.State !== "available")
        throw taskProviderRefusal("ec2-persistent-volume-in-use", awsNativeJSON(volume));
      if (volume.AvailabilityZone !== zone)
        throw taskProviderRefusal("ec2-persistent-volume-zone-mismatch", awsNativeJSON(volume));
      return "ready";
    }
    const remaining = deadline - dependencies.now().getTime();
    if (remaining <= 0) {
      if (volume?.State === "creating") throw taskProviderLostAnswer("CreateVolume", { volumeId });
      return "absent";
    }
    await dependencies.sleep(Math.min(remaining, context.configuration.lifecycle.providerPollMilliseconds));
  }
}

export async function advanceKeyedVolume(
  dependencies: AwsEc2Dependencies,
  context: Context,
  volume: PersistentKeyedVolume,
): Promise<{ kind: "recorded"; allocationState: AwsEc2AllocationState } | { kind: "ready"; volumeId: string }> {
  const keyDigest = requestedKeyDigest(context, volume);
  const allocation = context.allocationState!;
  const zone = allocation.network.availabilityZone;
  const recorded = recordedKeyedVolumes(allocation.existingVolume);
  const record = (volumes: KeyedVolumes) =>
    ({ kind: "recorded" as const, allocationState: withKeyedVolumes(allocation, volumes) });

  if (recorded === null) {
    const surveyed = await surveyKeyedVolumes(dependencies, allocation.configurationDigest);
    return record(Object.hasOwn(surveyed, keyDigest) ? surveyed : { ...surveyed, [keyDigest]: reserve(context) });
  }
  const entry = recorded[keyDigest];
  if (entry === undefined) return record({ ...recorded, [keyDigest]: reserve(context) });
  if (entry.provenance === "reserved" && entry.volumeId === null) {
    const volumeId = await establishVolume(dependencies, volume, keyDigest, entry.reservation, zone);
    return record({ ...recorded, [keyDigest]: { ...entry, volumeId } });
  }
  const volumeId = entry.volumeId!;
  if (await usableVolume(dependencies, context, volumeId, zone) === "ready")
    return { kind: "ready", volumeId };
  return { kind: "recorded", allocationState: withoutKeyedVolume(allocation, keyDigest) };
}
