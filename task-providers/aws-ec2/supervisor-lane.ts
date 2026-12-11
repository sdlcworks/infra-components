import { ListObjectsV2Command } from "@aws-sdk/client-s3";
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
export const REALIZATION_SLOT_SCAN_BOUND = 32;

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

const slotKey = (sequence: number) => `${SUPERVISOR_COMMAND_KEY_PREFIX}/${String(sequence).padStart(20, "0")}.json`;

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
  const relativeKey = slotKey(sequence);
  const bytes = new TextEncoder().encode(canonical({ version: SUPERVISOR_PROTOCOL_VERSION, ...command }));
  await putAwsObjectImmutable(s3, location(carriage), relativeKey, bytes, stateAssociation(carriage));
}

const commandSchema = z.object({
  version: z.literal(SUPERVISOR_PROTOCOL_VERSION),
  commandId: z.string().min(1),
  kind: z.enum(["pause", "resume", "cancel"]),
  graceMilliseconds: z.number().optional(),
});

export async function readRealizationCommand(
  s3: S3Sender,
  carriage: AwsRunCarriageState,
  sequence: number,
): Promise<{ commandId: string; kind: "pause" | "resume" | "cancel" } | null> {
  const relativeKey = slotKey(sequence);
  const bytes = await getAwsObjectOptional(s3, location(carriage), relativeKey);
  if (bytes === null) return null;
  try {
    const { commandId, kind } = commandSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
    return { commandId, kind };
  } catch {
    throw taskProviderRefusal("ec2-supervisor-command-malformed", { sequence });
  }
}

export type RealizationSlot = { sequence: number; occupant: { commandId: string; kind: "pause" | "resume" | "cancel" } | null };

export async function listRealizationSlots(
  s3: S3Sender,
  carriage: AwsRunCarriageState,
  afterSequence: number,
): Promise<RealizationSlot[]> {
  const prefix = `${carriage.runPrefix}/${SUPERVISOR_COMMAND_KEY_PREFIX}/`;
  const listed = await s3.send(new ListObjectsV2Command({
    Bucket: carriage.bucket,
    Prefix: prefix,
    StartAfter: `${carriage.runPrefix}/${slotKey(afterSequence)}`,
    MaxKeys: REALIZATION_SLOT_SCAN_BOUND + 1,
  }));
  const sequences = (listed.Contents ?? []).flatMap((item) => {
    const match = /^(\d{20})\.json$/.exec(typeof item.Key === "string" && item.Key.startsWith(prefix) ? item.Key.slice(prefix.length) : "");
    const sequence = Number(match?.[1]);
    return match && Number.isSafeInteger(sequence) && sequence > afterSequence ? [sequence] : [];
  }).sort((a, b) => a - b);
  if (listed.IsTruncated || sequences.length > REALIZATION_SLOT_SCAN_BOUND)
    throw taskProviderRefusal("ec2-supervisor-command-slots-unbounded", { afterSequence, bound: REALIZATION_SLOT_SCAN_BOUND });
  const slots: RealizationSlot[] = [];
  for (const sequence of sequences) {
    let occupant: RealizationSlot["occupant"];
    try {
      occupant = await readRealizationCommand(s3, carriage, sequence);
    } catch (error) {
      if ((error as { name?: unknown }).name !== "ec2-supervisor-command-malformed") throw error;
      occupant = null;
    }
    slots.push({ sequence, occupant });
  }
  return slots;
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
