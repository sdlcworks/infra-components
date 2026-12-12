import { z } from "zod";
import type { StarterCapacity } from "../catalogue.ts";
import type { MessageView } from "./wire.ts";

export const CONSOLE_MESSAGE_STRUCTURE = "application/vnd.sdlc.console.conversation-message+json";
const TURN_SEPARATOR = "\n\n";

const ConsoleContent = z.object({
  role: z.enum(["operator", "assistant"]),
  text: z.string(),
}).passthrough();

type TurnMessage = { role: "user" | "assistant"; text: string };

export type ReasoningTurn = {
  system: string;
  messages: TurnMessage[];
  includedFrontier: number;
  lastUserText: string;
  messageCount: number;
};

export function composeTurn(
  charter: string,
  messages: MessageView[],
  heldIdentityId: string,
  capacity: StarterCapacity,
): ReasoningTurn | null {
  const includedFrontier = messages
    .filter((message) => message.author_agent_id !== heldIdentityId)
    .reduce((highest, message) => Math.max(highest, message.position), 0);
  const participating: TurnMessage[] = [];
  for (const message of [...messages].sort((a, b) => a.position - b.position)) {
    if (message.content_structure !== CONSOLE_MESSAGE_STRUCTURE) continue;
    const content = ConsoleContent.safeParse(message.content);
    if (!content.success) continue;
    participating.push({
      role: message.author_agent_id === heldIdentityId ? "assistant" : "user",
      text: content.data.text,
    });
  }
  const windowed = participating.slice(-capacity.history_window_messages);
  while (windowed.length > 0 && windowed[0]!.role === "assistant") windowed.shift();
  const lastUser = [...windowed].reverse().find((message) => message.role === "user");
  if (lastUser === undefined) return null;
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
