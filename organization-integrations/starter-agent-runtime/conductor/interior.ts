import { open, readFile, rename } from "node:fs/promises";
import type { ExecutionEnvelope } from "./wire.ts";

export type AgentInterior = {
  agent_id: string;
  admitted_at: string;
  claimed_at: string;
  envelope: ExecutionEnvelope;
  embodiment: { refresh_token: string; client_id: string; held_identity_id: string };
  attention_attached: boolean;
  cursor?: string;
  frontier: Record<string, number>;
};

export type Interior = {
  standing: { refresh_token: string; client_id: string };
  resource?: string;
  agents: Record<string, AgentInterior>;
};

const PRIVATE_MODE = 0o600;
const TEMP_SUFFIX = ".tmp";

async function writeDurably(file: string, interior: Interior): Promise<void> {
  const temp = file + TEMP_SUFFIX;
  const handle = await open(temp, "w", PRIVATE_MODE);
  try {
    await handle.chmod(PRIVATE_MODE);
    await handle.writeFile(JSON.stringify(interior));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
}

function draftOf(state: Interior): Interior {
  return {
    ...state,
    standing: { ...state.standing },
    agents: Object.fromEntries(
      Object.entries(state.agents).map(([id, agent]) => [id, { ...agent, frontier: { ...agent.frontier } }]),
    ),
  };
}

export class InteriorStore {
  private state: Interior;
  private chain: Promise<void> = Promise.resolve();

  private constructor(private readonly file: string, state: Interior) {
    this.state = state;
  }

  static async open(file: string, standingSeed: { refresh_token: string; client_id: string }): Promise<InteriorStore> {
    let existing: string | undefined;
    try {
      existing = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (existing !== undefined) return new InteriorStore(file, JSON.parse(existing) as Interior);
    const seeded: Interior = {
      standing: { refresh_token: standingSeed.refresh_token, client_id: standingSeed.client_id },
      agents: {},
    };
    await writeDurably(file, seeded);
    return new InteriorStore(file, seeded);
  }

  read(): Readonly<Interior> {
    return this.state;
  }

  update(mutate: (draft: Interior) => void): Promise<void> {
    const next = this.chain.then(async () => {
      const draft = draftOf(this.state);
      mutate(draft);
      await writeDurably(this.file, draft);
      this.state = draft;
    });
    this.chain = next.catch(() => undefined);
    return next;
  }
}
