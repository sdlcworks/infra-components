import { MessageAcceptedPayload, ParticipantEnrolledPayload, type EventRecord, type ThreadProjection } from "./wire.ts";

export const MESSAGE_ACCEPTED_TYPE = "conversation.message-accepted";
export const PARTICIPANT_ENROLLED_TYPE = "conversation.participant-enrolled";
const AGENT_NAMESPACE = "agent";
const AGENT_SUBJECT_ROLE = "agent";
const DIRECTIVES = ["conclusion-demanded", "revoked", "custody-withdrawn"] as const;
type Directive = (typeof DIRECTIVES)[number];

export const typeKey = (ref: EventRecord["EventTypeRef"]) =>
  ref.Namespace === ref.Name && !ref.Name.includes(".") ? ref.Name : `${ref.Namespace}.${ref.Name}`;

export type Judgment =
  | { kind: "telling"; threadId: string; position: number; authorId: string }
  | { kind: "seated"; threadId: string }
  | { kind: "directive"; directive: Directive }
  | {
    kind: "ignore";
    reason: "foreign-type" | "self-authored" | "before-admission" | "foreign-project" | "foreign-agent" | "already-included";
  };

export function judgeEvent(
  event: EventRecord,
  agent: {
    agent_id: string;
    project_id: string;
    held_identity_id: string;
    admitted_at: string;
    frontier: Record<string, number>;
  },
): Judgment {
  const key = typeKey(event.EventTypeRef);
  if (key === MESSAGE_ACCEPTED_TYPE) {
    const payload = MessageAcceptedPayload.safeParse(event.Payload);
    if (!payload.success) return { kind: "ignore", reason: "foreign-type" };
    const { project_id, thread_id, author_id, position } = payload.data;
    if (project_id !== agent.project_id) return { kind: "ignore", reason: "foreign-project" };
    if (Date.parse(event.DispatchedAt) < Date.parse(agent.admitted_at)) {
      return { kind: "ignore", reason: "before-admission" };
    }
    if (author_id === agent.held_identity_id) return { kind: "ignore", reason: "self-authored" };
    if (position <= (agent.frontier[thread_id] ?? 0)) return { kind: "ignore", reason: "already-included" };
    return { kind: "telling", threadId: thread_id, position, authorId: author_id };
  }
  if (key === PARTICIPANT_ENROLLED_TYPE) {
    const payload = ParticipantEnrolledPayload.safeParse(event.Payload);
    if (!payload.success) return { kind: "ignore", reason: "foreign-type" };
    if (payload.data.project_id !== agent.project_id) return { kind: "ignore", reason: "foreign-project" };
    if (payload.data.participant_id !== agent.held_identity_id) return { kind: "ignore", reason: "foreign-agent" };
    return { kind: "seated", threadId: payload.data.thread_id };
  }
  if (event.EventTypeRef.Namespace === AGENT_NAMESPACE) {
    const subject = (event.Subjects ?? []).find((candidate) => candidate.role === AGENT_SUBJECT_ROLE);
    if (subject?.id !== agent.agent_id) return { kind: "ignore", reason: "foreign-agent" };
    const directive = DIRECTIVES.find((name) => name === event.EventTypeRef.Name);
    if (directive !== undefined) return { kind: "directive", directive };
  }
  return { kind: "ignore", reason: "foreign-type" };
}

export function judgeParticipation(thread: ThreadProjection, heldIdentityId: string): boolean {
  return (thread.thread.participant_agent_ids ?? []).includes(heldIdentityId);
}
