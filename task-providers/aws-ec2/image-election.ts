import { DescribeImagesCommand } from "@aws-sdk/client-ec2";
import type { TaskImageDesignation, TaskImageElection } from "@sdlcworks/components/task";
import { z } from "zod";
import type { AwsEc2Dependencies } from "./index";
import type { AwsEc2AllocationState, AwsEc2Configuration } from "./schemas";

export type BootImage = { id: string; rootDeviceName: string };

export const ImageWitnessSchema = z.strictObject({
  version: z.literal(1),
  region: z.string().min(1),
  ownerId: z.string().min(1),
  architecture: z.enum(["x86_64", "arm64"]),
  rootDeviceName: z.string().min(1),
  rootGiB: z.number().int().positive(),
  snapshotIds: z.array(z.string().min(1)).min(1),
});
export type ImageWitness = z.infer<typeof ImageWitnessSchema>;

export async function electImage(
  dependencies: AwsEc2Dependencies,
  configuration: AwsEc2Configuration,
  allocation: AwsEc2AllocationState,
  designation: TaskImageDesignation | null,
): Promise<{ image: BootImage; election: TaskImageElection | null }> {
  const configured = { id: configuration.machine.imageId, rootDeviceName: allocation.image.rootDeviceName };
  if (designation === null) return { image: configured, election: null };
  const declined = (reason: string) => ({ image: configured, election: { elected: false as const, reason } });

  const witness = ImageWitnessSchema.safeParse(designation.witness);
  if (!witness.success) return declined("image-witness-unreadable");
  const { region, rootDeviceName, rootGiB } = witness.data;
  if (region !== configuration.region) return declined("image-unreachable-from-relationship");
  let found: any;
  try {
    const described = await dependencies.ec2.send(new DescribeImagesCommand({ ImageIds: [designation.imageIdentity] }));
    found = described.Images?.[0];
  } catch {
    return declined("image-unreachable-from-relationship");
  }
  if (!found) return declined("image-unreachable-from-relationship");
  if (found.State !== "available") return declined("image-not-available");
  if (found.Architecture !== configuration.machine.architecture) return declined("image-architecture-mismatch");
  if (rootGiB > configuration.rootVolume.sizeGiB) return declined("image-root-exceeds-volume");
  return { image: { id: designation.imageIdentity, rootDeviceName }, election: { elected: true } };
}
