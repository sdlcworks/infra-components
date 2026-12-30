import type { ReasoningTurn } from "./context.ts";

export const TELLING_CHARACTER_LIMIT = 100_000;
export const TRANSCRIPT_FILE = "conversation.jsonl";

const PREFACE = "This is the conversation so far, one JSON message per line, oldest first. " +
  '"you" marks your own earlier replies. Answer the latest member message. ' +
  "Your answer is posted to the conversation as you write it.";
const OMISSION = `Earlier messages were left out here; the whole conversation is in ${TRANSCRIPT_FILE} in your working directory.`;
const PREFACE_SEPARATOR = "\n\n";
const TRUNCATION_MARK = "\n[truncated]";
// The harness attaches whatever file an @ names, so none may stand in what a member wrote.
const ATTACHMENT_SIGN = /@/g;
const INERT_ATTACHMENT_SIGN = "\\u0040";

type Speaker = "member" | "you";

const line = (from: Speaker, text: string) => JSON.stringify({ from, text }).replace(ATTACHMENT_SIGN, INERT_ATTACHMENT_SIGN);

function cutLine(from: Speaker, text: string, room: number): string {
  let fitting = 0;
  let excess = text.length + 1;
  while (excess - fitting > 1) {
    const middle = Math.floor((fitting + excess) / 2);
    if (line(from, text.slice(0, middle) + TRUNCATION_MARK).length <= room) fitting = middle;
    else excess = middle;
  }
  return line(from, text.slice(0, fitting) + TRUNCATION_MARK);
}

export function tellingText(turn: ReasoningTurn): { text: string; transcript?: string } {
  const messages = turn.messages.map(({ role, text }) => ({ from: role === "user" ? "member" as const : "you" as const, text }));
  const lines = messages.map(({ from, text }) => line(from, text));
  const whole = lines.join("\n");
  const text = PREFACE + PREFACE_SEPARATOR + whole;
  if (text.length <= TELLING_CHARACTER_LIMIT) return { text };
  const preface = `${PREFACE} ${OMISSION}${PREFACE_SEPARATOR}`;
  let room = TELLING_CHARACTER_LIMIT - preface.length;
  const kept: string[] = [];
  for (const candidate of [...lines].reverse()) {
    if (candidate.length > room) break;
    kept.unshift(candidate);
    room -= candidate.length + 1;
  }
  if (kept.length === 0) {
    const latest = messages[messages.length - 1]!;
    kept.push(cutLine(latest.from, latest.text, room));
  }
  return { text: preface + kept.join("\n"), transcript: `${whole}\n` };
}
