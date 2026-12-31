import {
  CreateImageCommand,
  DeleteSnapshotCommand,
  DeregisterImageCommand,
  DescribeImagesCommand,
  DescribeInstancesCommand,
  DescribeSnapshotsCommand,
  RunInstancesCommand,
  type Image,
  type Instance,
  type Tag,
} from "@aws-sdk/client-ec2";
import {
  taskProviderLostAnswer,
  taskProviderRefusal,
  type JSONValue,
  type TaskImageStewardshipAccount,
  type TaskImageStewardshipContext,
  type TaskImageStewardshipHandler,
  type TaskMachineComposition,
  type TaskProviderRefusal,
} from "@sdlcworks/components/task";
import { classifyAwsError, getAwsObjectOptional, providerOutcome, sha256, type AwsObjectLocation } from "./aws-common";
import { packageEc2Program } from "./delivery";
import { shellQuoted } from "./guest";
import type { ImageWitness } from "./image-election";
import type { AwsEc2Dependencies } from "./index";
import { machineInput } from "./machine-input";
import type { AwsEc2Configuration, AwsEc2Credentials } from "./schemas";
import { isEnding } from "./stock-marks";
import { describeMember, terminateMember } from "./stock-member";

const BAKE_INSTANCE_TYPE = "c6a.xlarge";
const BAKE_ROOT_GIB = 40;
const BAKE_HORIZON_MILLISECONDS = 3_600_000;
const BAKE_LOG_CHARACTERS = 2000;
const USER_DATA_BYTES = 16_384;
const BASE_IMAGE_OWNER = "099720109477";
const BASE_IMAGE_NAME = "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*";
const MANIFEST = "manifest.json";
const BAKE_LOG = "bake.log";
const FLAKE_NIX = "flake.nix";
const FLAKE_LOCK = "flake.lock";

const IMAGE_TAGS = {
  preparation: "sdlc:image-preparation",
  prepared: "sdlc:prepared-image",
  baseId: "sdlc:base-image",
  baseName: "sdlc:base-image-name",
  baseOwner: "sdlc:base-image-owner",
} as const;

type Context = TaskImageStewardshipContext<AwsEc2Configuration, AwsEc2Credentials>;
type BaseImage = { id: string; name: string; ownerId: string };
type Standing = Pick<TaskImageStewardshipAccount, "standing" | "image" | "preparationState">;
type BakeFailure =
  | "architecture-unsupported"
  | "bake-failed"
  | "bake-horizon-exceeded"
  | "bake-payload-too-large"
  | "builder-vanished"
  | "image-creation-failed";
type Estate = { builders: Instance[]; images: Image[]; snapshotIds: string[] };

const bakeRefusal = (reason: BakeFailure, log: string | null = null): TaskProviderRefusal =>
  taskProviderRefusal("image-bake-failed", { reason, ...(log === null ? {} : { log }) });

const tagValue = (tags: Tag[] | undefined, key: string) => tags?.find(({ Key }) => Key === key)?.Value;

function baseImageOf(tags: Tag[] | undefined): BaseImage {
  return {
    id: tagValue(tags, IMAGE_TAGS.baseId) ?? "",
    name: tagValue(tags, IMAGE_TAGS.baseName) ?? "",
    ownerId: tagValue(tags, IMAGE_TAGS.baseOwner) ?? "",
  };
}

const baseImageTags = ({ id, name, ownerId }: BaseImage): Tag[] => [
  { Key: IMAGE_TAGS.baseId, Value: id },
  { Key: IMAGE_TAGS.baseName, Value: name },
  { Key: IMAGE_TAGS.baseOwner, Value: ownerId },
];

const builderState = (builder: Instance): JSONValue =>
  ({ version: 1, builderInstanceId: builder.InstanceId!, baseImage: baseImageOf(builder.Tags) });

const mappedSnapshots = (image: Image) =>
  (image.BlockDeviceMappings ?? []).flatMap(({ Ebs }) => Ebs?.SnapshotId ? [Ebs.SnapshotId] : []);

export function awsImageBuilderProgram(archive: Uint8Array, target: { bucket: string; prefix: string }): string {
  const destination = (name: string) => shellQuoted(`s3://${target.bucket}/${target.prefix}/${name}`);
  return `#!/bin/bash
set -uo pipefail
work=/var/lib/sdlc-image-bake
log=/var/log/sdlc-image-bake.log
exec >"$log" 2>&1
trap 'systemctl poweroff' EXIT
export HOME=/root
upload() {
  local token
  token="$(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 300' http://169.254.169.254/latest/api/token)" &&
    AWS_DEFAULT_REGION="$(curl -fsS -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/placement/region)" &&
    export AWS_DEFAULT_REGION &&
    /usr/local/bin/aws s3 cp --only-show-errors "$1" "$2"
}
bake() {
  set -e
  install -d "$work/composition"
  base64 -d <<'ARCHIVE' | tar -xz -C "$work/composition"
${Buffer.from(archive).toString("base64")}
ARCHIVE
  mv "$work/composition/bake.sh" "$work/bake.sh"
  bash "$work/bake.sh" "$work/composition"
  rm -rf "$work"
  cloud-init clean --logs --seed
  truncate -s 0 /etc/machine-id
  rm -f /root/.bash_history
}
(bake)
if [ $? -eq 0 ]; then
  rm -f "$log"
  sync
  upload /var/lib/sdlc-guest-image/manifest.json ${destination(MANIFEST)}
else
  tail -c 65536 "$log" > "$log.tail"
  upload "$log.tail" ${destination(BAKE_LOG)}
fi
`;
}

export function createStewardImage(
  connect: (configuration: AwsEc2Configuration, credentials: AwsEc2Credentials) => AwsEc2Dependencies,
): TaskImageStewardshipHandler<AwsEc2Configuration, AwsEc2Credentials> {
  return async (context) => {
    const { act, actIdentity, preparationId, preparationState } = context;
    const dependencies = connect(context.configuration, context.credentials);
    const account = (
      outcome: TaskImageStewardshipAccount["outcome"],
      standing: Standing = { standing: null, image: null, preparationState },
    ): TaskImageStewardshipAccount => ({
      version: 1, actIdentity, preparationId, outcome, ...standing, observedAt: dependencies.now().toISOString(),
    });
    try {
      return account(
        { kind: "witnessed" },
        act === "image-prepare" ? await prepare(dependencies, context) : await retire(dependencies, context),
      );
    } catch (error) {
      return account(providerOutcome(act, "read", error));
    }
  };
}

async function mutate(operation: string, send: () => Promise<unknown>, settled: readonly string[] = []): Promise<void> {
  try {
    await send();
  } catch (error) {
    if (!settled.includes(String((error as { name?: unknown }).name))) throw classifyAwsError(operation, "mutation", error);
  }
}

async function describePreparation(dependencies: AwsEc2Dependencies, preparationId: string): Promise<Estate> {
  const marked = (key: string) => [{ Name: `tag:${key}`, Values: [preparationId] }];
  const { ec2 } = dependencies;
  const [builders, images, snapshots] = await Promise.all([
    ec2.send(new DescribeInstancesCommand({ Filters: marked(IMAGE_TAGS.preparation) })),
    ec2.send(new DescribeImagesCommand({ Owners: ["self"], Filters: marked(IMAGE_TAGS.prepared) })),
    ec2.send(new DescribeSnapshotsCommand({ OwnerIds: ["self"], Filters: marked(IMAGE_TAGS.prepared) })),
  ]);
  const instances: Instance[] = (builders.Reservations ?? []).flatMap((reservation: any) => reservation.Instances ?? []);
  return {
    builders: instances.filter((instance) => !isEnding(instance)),
    images: images.Images ?? [],
    snapshotIds: (snapshots.Snapshots ?? []).map(({ SnapshotId }: any) => SnapshotId),
  };
}

async function removeEstate(dependencies: AwsEc2Dependencies, { builders, images, snapshotIds }: Estate): Promise<void> {
  const { ec2 } = dependencies;
  const snapshots = new Set([...snapshotIds, ...images.flatMap(mappedSnapshots)]);
  for (const { ImageId } of images)
    await mutate("DeregisterImage", () => ec2.send(new DeregisterImageCommand({ ImageId })), ["InvalidAMIID.NotFound", "InvalidAMIID.Unavailable"]);
  for (const SnapshotId of snapshots)
    await mutate("DeleteSnapshot", () => ec2.send(new DeleteSnapshotCommand({ SnapshotId })), ["InvalidSnapshot.NotFound", "InvalidSnapshot.InUse"]);
  for (const { InstanceId } of builders) await terminateMember({ dependencies }, InstanceId!);
}

async function abandon(
  dependencies: AwsEc2Dependencies,
  preparationId: string,
  estate: Estate,
  refusal: TaskProviderRefusal,
): Promise<never> {
  await removeEstate(dependencies, { ...estate, builders: [] });
  const left = await describePreparation(dependencies, preparationId);
  if (left.images.length > 0 || left.snapshotIds.length > 0)
    throw taskProviderLostAnswer("DeleteSnapshot", { preparationId });
  await removeEstate(dependencies, { ...left, builders: estate.builders });
  throw refusal;
}

async function newestBaseImage(dependencies: AwsEc2Dependencies): Promise<{ base: BaseImage; rootDeviceName: string }> {
  const described = await dependencies.ec2.send(new DescribeImagesCommand({
    Owners: [BASE_IMAGE_OWNER],
    Filters: [{ Name: "name", Values: [BASE_IMAGE_NAME] }, { Name: "state", Values: ["available"] }],
  }));
  const [newest] = ((described.Images ?? []) as Image[])
    .sort((left, right) => (right.CreationDate ?? "").localeCompare(left.CreationDate ?? ""));
  if (!newest?.ImageId || !newest.RootDeviceName) throw taskProviderRefusal("ec2-base-image-not-found", { name: BASE_IMAGE_NAME });
  return {
    base: { id: newest.ImageId, name: newest.Name ?? "", ownerId: newest.OwnerId ?? BASE_IMAGE_OWNER },
    rootDeviceName: newest.RootDeviceName,
  };
}

async function launchBuilder(
  dependencies: AwsEc2Dependencies,
  { configuration, preparationId }: Context,
  { files }: TaskMachineComposition,
): Promise<Instance> {
  const contents = new Map(files.map(({ path, content }) => [path, content]));
  const { archive } = packageEc2Program({
    flakeNix: contents.get(FLAKE_NIX)!,
    flakeLock: contents.get(FLAKE_LOCK)!,
    entryFiles: files.filter(({ path }) => path !== FLAKE_NIX && path !== FLAKE_LOCK),
  }, configuration.statusCarriage.maximumObjectBytes);
  const location = preparationLocation(configuration, preparationId);
  const userData = awsImageBuilderProgram(archive, { bucket: location.bucket, prefix: location.runPrefix });
  if (Buffer.byteLength(userData) > USER_DATA_BYTES) throw bakeRefusal("bake-payload-too-large");
  const { base, rootDeviceName } = await newestBaseImage(dependencies);
  const tags = [{ Key: IMAGE_TAGS.preparation, Value: preparationId }, ...baseImageTags(base)];
  const input = machineInput({
    ...configuration,
    machine: { ...configuration.machine, instanceType: BAKE_INSTANCE_TYPE, cpuCredits: { mode: "not-applicable" }, keyName: null },
    rootVolume: { ...configuration.rootVolume, volumeType: "gp3", sizeGiB: BAKE_ROOT_GIB, encrypted: true, iops: null, throughputMiBps: null },
    attachedVolume: { mode: "none" },
  }, { id: base.id, rootDeviceName }, { clientToken: sha256(`sdlc-image-builder\0${preparationId}`), userData, tags, volumeTags: tags });
  let output: { Instances?: Instance[] };
  try {
    output = await dependencies.ec2.send(new RunInstancesCommand({
      ...input,
      HibernationOptions: { Configured: false },
      InstanceInitiatedShutdownBehavior: "stop",
    }));
  } catch (error) {
    if ((error as { name?: unknown }).name === "IdempotentParameterMismatch")
      throw taskProviderLostAnswer("RunInstances", { preparationId });
    throw classifyAwsError("RunInstances", "mutation", error);
  }
  const builder = output.Instances?.[0];
  if (!builder?.InstanceId) throw taskProviderLostAnswer("RunInstances", { preparationId });
  if (isEnding(builder)) throw bakeRefusal("builder-vanished");
  return builder;
}

const preparationLocation = ({ statusCarriage }: AwsEc2Configuration, preparationId: string): AwsObjectLocation => ({
  bucket: statusCarriage.bucket,
  runPrefix: `${statusCarriage.prefix}/images/${preparationId}`,
  maximumObjectBytes: statusCarriage.maximumObjectBytes,
});

function attestedImage(
  image: Image,
  composition: TaskMachineComposition,
  configuration: AwsEc2Configuration,
  manifest: JSONValue,
): NonNullable<TaskImageStewardshipAccount["image"]> {
  const root = image.BlockDeviceMappings?.find(({ DeviceName }) => DeviceName === image.RootDeviceName);
  const witness: ImageWitness = {
    version: 1,
    region: configuration.region,
    ownerId: image.OwnerId!,
    architecture: configuration.machine.architecture,
    rootDeviceName: image.RootDeviceName!,
    rootGiB: root?.Ebs?.VolumeSize ?? BAKE_ROOT_GIB,
    snapshotIds: mappedSnapshots(image),
  };
  return {
    imageIdentity: image.ImageId!,
    compositionIdentity: composition.identity,
    attestation: {
      version: 1,
      compositionIdentity: composition.identity,
      files: composition.files.map(({ path, content }) => ({ path, sha256: sha256(content) })),
      baseImage: baseImageOf(image.Tags),
      manifest,
      bakedAt: new Date(image.CreationDate!).toISOString(),
    },
    witness,
  };
}

async function prepare(dependencies: AwsEc2Dependencies, context: Context): Promise<Standing> {
  const { configuration, preparationId, preparationState } = context;
  const composition = context.composition!;
  if (configuration.machine.architecture !== "x86_64") throw bakeRefusal("architecture-unsupported");
  const estate = await describePreparation(dependencies, preparationId);
  const named = (preparationState as { builderInstanceId?: unknown } | null)?.builderInstanceId;
  if (estate.builders.length === 0 && typeof named === "string") {
    const builder = await describeMember(dependencies, named);
    if (builder !== null && !isEnding(builder)) estate.builders = [builder];
  }
  const [builder] = estate.builders;
  const [image] = estate.images;
  const preparing = (standing: Instance | undefined): Standing =>
    ({ standing: "preparing", image: null, preparationState: standing ? builderState(standing) : preparationState });
  const fail = (reason: BakeFailure, log: string | null = null) =>
    abandon(dependencies, preparationId, estate, bakeRefusal(reason, log));

  const location = preparationLocation(configuration, preparationId);
  if (image?.State === "pending") return preparing(builder);
  if (image !== undefined && image.State !== "available") return fail("image-creation-failed");
  if (image === undefined && builder === undefined) {
    if (preparationState !== null) return fail("builder-vanished");
    return preparing(await launchBuilder(dependencies, context, composition));
  }

  const [manifest, log] = await Promise.all([
    getAwsObjectOptional(dependencies.s3, location, MANIFEST),
    getAwsObjectOptional(dependencies.s3, location, BAKE_LOG),
  ]);
  const text = (bytes: Uint8Array | null) => bytes === null ? null : new TextDecoder().decode(bytes);
  if (image !== undefined) {
    if (manifest === null) return fail("bake-failed");
    await removeEstate(dependencies, { builders: estate.builders, images: [], snapshotIds: [] });
    return {
      ...preparing(builder),
      standing: "attested",
      image: attestedImage(image, composition, configuration, JSON.parse(text(manifest)!)),
    };
  }
  if (log !== null) return fail("bake-failed", text(log)!.slice(-BAKE_LOG_CHARACTERS));
  if (builder!.State?.Name === "stopped") {
    if (manifest === null) return fail("bake-failed");
    return await createImage(dependencies, preparationId, builder!) ? preparing(builder) : fail("image-creation-failed");
  }
  if (dependencies.now().getTime() - new Date(builder!.LaunchTime!).getTime() > BAKE_HORIZON_MILLISECONDS)
    return fail("bake-horizon-exceeded");
  return preparing(builder);
}

async function createImage(dependencies: AwsEc2Dependencies, preparationId: string, builder: Instance): Promise<boolean> {
  const Tags = [{ Key: IMAGE_TAGS.prepared, Value: preparationId }, ...baseImageTags(baseImageOf(builder.Tags))];
  try {
    await dependencies.ec2.send(new CreateImageCommand({
      InstanceId: builder.InstanceId!,
      Name: `sdlc-dev-machine-${preparationId}`,
      TagSpecifications: [{ ResourceType: "image", Tags }, { ResourceType: "snapshot", Tags }],
    }));
    return true;
  } catch (error) {
    if ((error as { name?: unknown }).name === "InvalidAMIName.Duplicate") return true;
    const outcome = classifyAwsError("CreateImage", "mutation", error);
    if (outcome.kind === "lost-answer") throw outcome;
    process.stderr.write(`${JSON.stringify({ image: "create-image", outcome })}\n`);
    return false;
  }
}

async function describeImage(dependencies: AwsEc2Dependencies, imageIdentity: string): Promise<Image | null> {
  try {
    const described = await dependencies.ec2.send(new DescribeImagesCommand({ ImageIds: [imageIdentity] }));
    const image: Image | undefined = described.Images?.[0];
    return image === undefined || (image.State as string) === "deregistered" ? null : image;
  } catch (error) {
    if (/^InvalidAMIID\.(NotFound|Unavailable)$/.test(String((error as { name?: unknown }).name))) return null;
    throw classifyAwsError("DescribeImages", "read", error);
  }
}

async function retire(dependencies: AwsEc2Dependencies, { preparationId, preparationState, image }: Context): Promise<Standing> {
  const imageIdentity = image!.imageIdentity;
  const standing = await describeImage(dependencies, imageIdentity);
  if (standing !== null && tagValue(standing.Tags, IMAGE_TAGS.prepared) !== preparationId)
    throw taskProviderRefusal("image-ownership-unproven", { imageIdentity });
  const estate = await describePreparation(dependencies, preparationId);
  if (standing !== null && !estate.images.some(({ ImageId }) => ImageId === imageIdentity)) estate.images.push(standing);
  await removeEstate(dependencies, estate);
  const left = await describePreparation(dependencies, preparationId);
  const remains = left.images.length > 0 || left.snapshotIds.length > 0 || await describeImage(dependencies, imageIdentity) !== null;
  return { standing: remains ? "retiring" : "retired", image: null, preparationState };
}
