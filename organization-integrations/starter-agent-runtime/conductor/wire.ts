import { z } from "zod";

export const HeldIdentityCredential = z.object({
  refresh_token: z.string().optional(),
  access_token: z.string().optional(),
  expires_at: z.string().optional(),
  client_id: z.string().optional(),
  chain_root_id: z.string().optional(),
}).passthrough();
export type HeldIdentityCredential = z.infer<typeof HeldIdentityCredential>;

export const AvailableAct = z.object({
  name: z.string(),
  description: z.string(),
  kind: z.string(),
  admission: z.string(),
  input_schema: z.unknown().optional(),
  output_schema: z.unknown().optional(),
}).passthrough();
export type AvailableAct = z.infer<typeof AvailableAct>;

const AgentDefinition = z.object({
  name: z.string(),
  charter: z.string(),
  act_surface: z.unknown(),
}).passthrough();

export const PendingDemand = z.object({
  agent_id: z.string(),
  definition: z.string(),
  project_id: z.string(),
  branch_id: z.string().optional(),
  plane: z.string(),
  admitted_at: z.string(),
}).passthrough();
export type PendingDemand = z.infer<typeof PendingDemand>;

export const PendingAnswer = z.object({ demands: z.array(PendingDemand).nullable() }).passthrough();
export type PendingAnswer = z.infer<typeof PendingAnswer>;

export const ExecutionEnvelope = z.object({
  agent_id: z.string(),
  organization_id: z.string(),
  definition: AgentDefinition,
  configuration: z.unknown(),
  project_id: z.string(),
  project_name: z.string(),
  branch_id: z.string().optional(),
  plane: z.string(),
  credential: HeldIdentityCredential,
  available_acts: z.array(AvailableAct).nullable(),
  lease: z.object({ binding_name: z.string() }).passthrough(),
  attest_bound_seconds: z.number(),
  binder_principal_id: z.string().optional(),
}).passthrough();
export type ExecutionEnvelope = z.infer<typeof ExecutionEnvelope>;

export const ClaimAnswer = z.object({
  claimed: z.boolean(),
  envelope: ExecutionEnvelope.optional(),
}).passthrough();
export type ClaimAnswer = z.infer<typeof ClaimAnswer>;

export const AttestAnswer = z.object({ agent: z.unknown() }).passthrough();
export type AttestAnswer = z.infer<typeof AttestAnswer>;

export const DiscloseAnswer = z.object({
  agent_id: z.string(),
  binding_name: z.string(),
  disclosure: z.object({
    provider_label: z.string(),
    material_revision_witness: z.string(),
    credential_material: z.record(z.string(), z.unknown()).nullable(),
  }).passthrough(),
}).passthrough();
export type DiscloseAnswer = z.infer<typeof DiscloseAnswer>;

export const FilterDeclareAnswer = z.object({}).passthrough();
export type FilterDeclareAnswer = z.infer<typeof FilterDeclareAnswer>;

export const AttachAnswer = z.object({}).passthrough();
export type AttachAnswer = z.infer<typeof AttachAnswer>;

export const EventRecord = z.object({
  EventID: z.string(),
  EventTypeRef: z.object({
    scope: z.object({ Kind: z.string(), ID: z.string() }).passthrough(),
    Namespace: z.string(),
    Name: z.string(),
  }).passthrough(),
  Payload: z.record(z.string(), z.unknown()).nullable(),
  Subjects: z.array(z.object({ role: z.string(), kind: z.string(), id: z.string() }).passthrough()).nullable(),
  DispatchedAt: z.string(),
}).passthrough();
export type EventRecord = z.infer<typeof EventRecord>;

export const DeliveredEvent = z.object({ cursor: z.string(), event: EventRecord }).passthrough();
export type DeliveredEvent = z.infer<typeof DeliveredEvent>;

export const MessageAcceptedPayload = z.object({
  project_id: z.string(),
  thread_id: z.string(),
  author_id: z.string(),
  position: z.number(),
}).passthrough();
export type MessageAcceptedPayload = z.infer<typeof MessageAcceptedPayload>;

export const ParticipantEnrolledPayload = z.object({
  project_id: z.string(),
  thread_id: z.string(),
  participant_id: z.string(),
}).passthrough();

export const MessageView = z.object({
  thread_id: z.string(),
  position: z.number(),
  author_agent_id: z.string(),
  content: z.unknown(),
  content_structure: z.string(),
  created_at: z.string(),
}).passthrough();
export type MessageView = z.infer<typeof MessageView>;

export const ThreadProjection = z.object({
  thread: z.object({
    thread_id: z.string(),
    project_id: z.string(),
    participant_agent_ids: z.array(z.string()).nullable(),
    messages: z.array(MessageView).nullable().optional(),
    frontier: z.number(),
  }).passthrough(),
}).passthrough();
export type ThreadProjection = z.infer<typeof ThreadProjection>;

export const ThreadListAnswer = z.object({
  threads: z.array(z.object({
    thread_id: z.string(),
    created_at: z.string().optional(),
    last_activity_at: z.string().optional(),
  }).passthrough()).nullable(),
}).passthrough();
export type ThreadListAnswer = z.infer<typeof ThreadListAnswer>;

export const HistoryAnswer = z.object({
  items: z.array(MessageView).nullable(),
  frontier: z.number(),
  next_before: z.number().nullable().optional(),
  next_after: z.number().nullable().optional(),
  has_more: z.boolean(),
}).passthrough();
export type HistoryAnswer = z.infer<typeof HistoryAnswer>;

export const AppendAnswer = z.object({ thread_id: z.string(), position: z.number() }).passthrough();
export type AppendAnswer = z.infer<typeof AppendAnswer>;

export const TokenAnswer = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
}).passthrough();
export type TokenAnswer = z.infer<typeof TokenAnswer>;

export const StandingSeed = z.object({ refresh_token: z.string(), client_id: z.string() }).passthrough();
export type StandingSeed = z.infer<typeof StandingSeed>;

export type ConductorEngagementKind = "thinking" | "acting";
export type ReceptionAcknowledgementFrame = { type: "ack"; thread_id: string; position: number };
export type EngagementAssertionFrame =
  | {
    type: "engagement";
    thread_id: string;
    state: "engaged";
    kind: ConductorEngagementKind;
    headline?: string;
    anchor_position?: number;
    horizon_ms: number;
  }
  | { type: "engagement"; thread_id: string; state: "ended" };
export type CarriageFrame = ReceptionAcknowledgementFrame | EngagementAssertionFrame;

export const ObservationFrame = z.object({
  type: z.string(),
  detail: z.object({ kind: z.string().optional(), message: z.string().optional() }).passthrough().optional(),
}).passthrough();
export type ObservationFrame = z.infer<typeof ObservationFrame>;
