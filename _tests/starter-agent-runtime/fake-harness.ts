import type { StarterCapacity } from "../../organization-integrations/starter-agent-runtime/catalogue";
import type {
  EmbodimentHarness,
  Expression,
  Material,
  Telling,
  ThreadCharge,
} from "../../organization-integrations/starter-agent-runtime/harness/face";

export type ToldCall = { agentId: string; material: Material; capacity: StarterCapacity; telling: Telling; signal: AbortSignal };
export type Script = (call: ToldCall) => Expression | Promise<Expression>;

const SUPPORTED = ["anthropic", "openrouter", "starter"];
const LAST_TEXT_LIMIT = 200;
// Reasoning is never instant: a thinking assertion needs a moment to be carried before it ends.
const REASONING_LATENCY_MS = 60;

export function echoOf(text: string): string {
  const lines = text.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { text: string });
  return `Starter runtime here. I read ${lines.length} message(s) in this thread; the latest says: "${lines.at(-1)!.text.slice(0, LAST_TEXT_LIMIT)}"`;
}

const echoing: Script = async ({ telling }) => {
  await Bun.sleep(REASONING_LATENCY_MS);
  return { outcome: "answered", text: echoOf(telling.text), model: "starter" };
};

export const untilAborted = (signal: AbortSignal) =>
  new Promise<Expression>((resolve) => {
    const stopped = () => resolve({ outcome: "stopped" });
    if (signal.aborted) return stopped();
    signal.addEventListener("abort", stopped, { once: true });
  });

export class FakeHarness implements EmbodimentHarness {
  readonly charges: ThreadCharge[] = [];
  readonly tellings: ToldCall[] = [];
  readonly retired: string[] = [];

  constructor(private readonly script: Script = echoing) {}

  supports(providerLabel: string): boolean {
    return SUPPORTED.includes(providerLabel);
  }

  async charge(charge: ThreadCharge): Promise<void> {
    this.charges.push(charge);
  }

  async converse(agentId: string, material: Material, capacity: StarterCapacity, telling: Telling, signal: AbortSignal): Promise<Expression> {
    const call = { agentId, material, capacity, telling, signal };
    this.tellings.push(call);
    return this.script(call);
  }

  async retire(agentId: string): Promise<void> {
    this.retired.push(agentId);
  }
}
