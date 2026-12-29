import { z } from "zod";
import type { StarterCapacity } from "../catalogue.ts";
import type { MessageView } from "./wire.ts";

export const CONSOLE_MESSAGE_STRUCTURE = "application/vnd.sdlc.console.conversation-message+json";
const TURN_SEPARATOR = "\n\n";
const REPLY_ID_PREFIX = "starter";

const ConsoleContent = z.object({
  role: z.enum(["operator", "assistant"]),
  text: z.string(),
  local_message_id: z.string().optional(),
}).passthrough();

type TurnMessage = { role: "user" | "assistant"; text: string };

export type ReasoningTurn = {
  system: string;
  messages: TurnMessage[];
  includedFrontier: number;
  lastUserText: string;
  messageCount: number;
};

function turnMessage(message: MessageView, heldIdentityId: string): TurnMessage | null {
  if (message.content_structure !== CONSOLE_MESSAGE_STRUCTURE) return null;
  const content = ConsoleContent.safeParse(message.content);
  if (!content.success) return null;
  if (content.data.role === "assistant") return { role: "assistant", text: content.data.text };
  return message.author_agent_id === heldIdentityId ? null : { role: "user", text: content.data.text };
}

export const replyMessageId = (agentId: string, threadId: string, includedFrontier: number) =>
  `${REPLY_ID_PREFIX}-${agentId}-${threadId}-${includedFrontier}`;

function answeredBy(message: MessageView): number {
  if (message.content_structure !== CONSOLE_MESSAGE_STRUCTURE) return 0;
  const content = ConsoleContent.safeParse(message.content);
  if (!content.success || content.data.role !== "assistant") return 0;
  const id = content.data.local_message_id ?? "";
  const named = id.startsWith(`${REPLY_ID_PREFIX}-`) ? id.split(`-${message.thread_id}-`)[1] : undefined;
  return named !== undefined && /^\d+$/.test(named) ? Math.min(Number(named), message.position) : message.position;
}

export const answeredFrontier = (messages: MessageView[]): number =>
  messages.reduce((answered, message) => Math.max(answered, answeredBy(message)), 0);

export function addressedAbove(messages: MessageView[], heldIdentityId: string, frontier: number): boolean {
  return messages.some((message) =>
    message.position > frontier && turnMessage(message, heldIdentityId)?.role === "user"
  );
}

export function occasionAbove(messages: MessageView[], heldIdentityId: string, answered: number): number | null {
  return messages.reduce<number | null>((occasion, message) =>
    message.position > answered && turnMessage(message, heldIdentityId)?.role === "user" &&
      message.position > (occasion ?? answered)
      ? message.position
      : occasion, null);
}

export function composeTurn(
  charter: string,
  messages: MessageView[],
  heldIdentityId: string,
  capacity: StarterCapacity,
  answered?: number,
): ReasoningTurn | null {
  const includedFrontier = messages
    .filter((message) => message.author_agent_id !== heldIdentityId)
    .reduce((highest, message) => Math.max(highest, message.position), 0);
  const settled: TurnMessage[] = [];
  const pending: TurnMessage[] = [];
  for (const message of [...messages].sort((a, b) => a.position - b.position)) {
    const turn = turnMessage(message, heldIdentityId);
    if (turn === null) continue;
    if (answered !== undefined && turn.role === "user" && message.position > answered) pending.push(turn);
    else settled.push(turn);
  }
  const participating = [...settled, ...pending];
  const windowed = participating.slice(-capacity.history_window_messages);
  while (windowed.length > 0 && windowed[0]!.role === "assistant") windowed.shift();
  const lastUser = windowed[windowed.length - 1];
  if (lastUser === undefined || lastUser.role !== "user") return null;
  const merged: TurnMessage[] = [];
  for (const message of windowed) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && previous.role === message.role) {
      previous.text = `${previous.text}${TURN_SEPARATOR}${message.text}`;
    } else {
      merged.push({ ...message });
    }
  }
  return {
    system: charter,
    messages: merged,
    includedFrontier,
    lastUserText: lastUser.text,
    messageCount: windowed.length,
  };
}
