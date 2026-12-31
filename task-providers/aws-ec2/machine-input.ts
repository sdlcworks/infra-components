import type { RunInstancesCommandInput, Tag } from "@aws-sdk/client-ec2";
import { sha256, type AwsRunCarriageState } from "./aws-common";
import type { AwsEc2AllocationState, AwsEc2Configuration } from "./schemas";

export const SETTLE_POLL_MILLISECONDS = 1000;
export const RUN_TAG_KEYS = ["sdlc:run-digest", "sdlc:configuration-digest", "sdlc:archive-sha256", "sdlc:tree-sha256", "sdlc:client-token"];

export function runTags(
  context: { runId: string; allocationState: AwsEc2AllocationState | null },
  carriage: Pick<AwsRunCarriageState, "archiveSha256" | "treeSha256">,
  clientToken: string,
): Tag[] {
  return [sha256(context.runId), context.allocationState!.configurationDigest, carriage.archiveSha256, carriage.treeSha256, clientToken]
    .map((Value, index) => ({ Key: RUN_TAG_KEYS[index], Value }));
}

export function ebsShape(volume: AwsEc2Configuration["rootVolume"] | Extract<AwsEc2Configuration["attachedVolume"], { mode: "create-per-run" | "persistent-keyed" }>) {
  return {
    VolumeType: volume.volumeType,
    VolumeSize: volume.sizeGiB,
    Encrypted: volume.encrypted,
    ...(volume.iops === null ? {} : { Iops: volume.iops }),
    ...(volume.throughputMiBps === null ? {} : { Throughput: volume.throughputMiBps }),
    ...(volume.kmsKeyId === null ? {} : { KmsKeyId: volume.kmsKeyId }),
  };
}

export function machineInput(
  configuration: AwsEc2Configuration,
  image: { id: string; rootDeviceName: string },
  machine: { clientToken: string; userData: string; tags: Tag[]; volumeTags: Tag[] },
): RunInstancesCommandInput {
  const placement = configuration.machine;
  const attached = configuration.attachedVolume;
  const blockDeviceMappings: NonNullable<RunInstancesCommandInput["BlockDeviceMappings"]> = [{
    DeviceName: image.rootDeviceName,
    Ebs: { ...ebsShape(configuration.rootVolume), DeleteOnTermination: true },
  }];
  if (attached.mode === "create-per-run")
    blockDeviceMappings.push({ DeviceName: attached.deviceName, Ebs: { ...ebsShape(attached), ...(attached.snapshotId === null ? {} : { SnapshotId: attached.snapshotId }), DeleteOnTermination: attached.deleteOnRetire } });
  return {
    ImageId: image.id,
    InstanceType: placement.instanceType as any,
    MinCount: 1,
    MaxCount: 1,
    ClientToken: machine.clientToken,
    HibernationOptions: { Configured: true },
    NetworkInterfaces: [{ DeviceIndex: 0, DeleteOnTermination: true, SubnetId: placement.subnetId, Groups: placement.securityGroupIds, AssociatePublicIpAddress: placement.associatePublicIpv4Address }],
    IamInstanceProfile: { Arn: placement.instanceProfileArn },
    ...(placement.keyName === null ? {} : { KeyName: placement.keyName }),
    Placement: { Tenancy: placement.tenancy },
    CapacityReservationSpecification: { CapacityReservationPreference: placement.capacityReservationPreference },
    ...(placement.cpuCredits.mode === "not-applicable" ? {} : { CreditSpecification: { CpuCredits: placement.cpuCredits.mode } }),
    EbsOptimized: placement.ebsOptimized,
    MetadataOptions: { HttpEndpoint: "enabled", HttpTokens: "required", HttpPutResponseHopLimit: placement.metadata.httpPutResponseHopLimit },
    DisableApiStop: false,
    DisableApiTermination: false,
    InstanceInitiatedShutdownBehavior: "terminate",
    BlockDeviceMappings: blockDeviceMappings,
    UserData: Buffer.from(machine.userData).toString("base64"),
    TagSpecifications: [
      { ResourceType: "instance", Tags: machine.tags },
      { ResourceType: "volume", Tags: machine.volumeTags },
    ],
  };
}
