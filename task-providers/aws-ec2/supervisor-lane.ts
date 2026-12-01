import { taskProviderRefusal, type EnvironmentStatusReport } from "@sdlcworks/machine-components/task";
import { z } from "zod";
import {
  canonical,
  getAwsObjectOptional,
  putAwsObjectImmutable,
  stateAssociation,
  type AwsRunCarriageState,
  type S3Sender,
} from "../aws-common";

export const SUPERVISOR_LANE_ROOT = "supervisor";
export const SUPERVISOR_TESTIMONY_KEY = "supervisor/testimony.json";
export const SUPERVISOR_COMMAND_KEY_PREFIX = "supervisor/commands/realization";
export const REALIZATION_LANE = "realization";
export const SUPERVISOR_PROTOCOL_VERSION = 1;

type Acknowledgement = EnvironmentStatusReport["commandAcknowledgements"][number];
type RealizationCommand = { commandId: string } & (
  | { kind: "pause" | "cancel"; graceMilliseconds: number }
  | { kind: "resume" }
);

const testimonySchema = z.object({
  version: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  sequence: z.number().int().nonnegative(),
  acknowledgements: z.array(z.object({
    commandId: z.string().min(1),
    lane: z.string(),
    kind: z.string().nullable(),
    acknowledgedAt: z.iso.datetime({ offset: true }),
    outcome: z.enum(["accepted", "refused"]),
    detail: z.json(),
  })),
});
type SupervisorAcknowledgement = z.infer<typeof testimonySchema>["acknowledgements"][number];

const location = (carriage: AwsRunCarriageState) => ({
  bucket: carriage.bucket,
  runPrefix: carriage.runPrefix,
  maximumObjectBytes: Number.MAX_SAFE_INTEGER,
});

export async function writeRealizationCommand(
  s3: S3Sender,
  carriage: AwsRunCarriageState,
  command: RealizationCommand,
  sequence: number,
): Promise<void> {
  const relativeKey = `${SUPERVISOR_COMMAND_KEY_PREFIX}/${String(sequence).padStart(20, "0")}.json`;
  const bytes = new TextEncoder().encode(canonical({ version: SUPERVISOR_PROTOCOL_VERSION, ...command }));
  await putAwsObjectImmutable(s3, location(carriage), relativeKey, bytes, stateAssociation(carriage));
}

export async function readSupervisorTestimonyAcks(
  s3: S3Sender,
  carriage: AwsRunCarriageState,
): Promise<SupervisorAcknowledgement[] | null> {
  const bytes = await getAwsObjectOptional(s3, location(carriage), SUPERVISOR_TESTIMONY_KEY);
  if (bytes === null) return null;
  try {
    return testimonySchema.parse(JSON.parse(new TextDecoder().decode(bytes))).acknowledgements;
  } catch {
    throw taskProviderRefusal("ec2-supervisor-testimony-malformed", null);
  }
}

export function realizationAcknowledgements(acknowledgements: SupervisorAcknowledgement[] | null): Acknowledgement[] {
  const result: Acknowledgement[] = [];
  for (const { commandId, lane, kind, acknowledgedAt, outcome, detail } of acknowledgements ?? []) {
    if (lane === REALIZATION_LANE && (kind === "pause" || kind === "resume" || kind === "cancel"))
      result.push({ commandId, command: kind, acknowledgedAt, outcome, detail });
  }
  return result;
}
