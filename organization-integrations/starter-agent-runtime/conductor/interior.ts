import { createHash } from "node:crypto";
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
  seed_digest: string;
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

export type StoreOptions = {
  log?: (line: string) => void;
  write?: (file: string, interior: Interior) => Promise<void>;
};

export class InteriorStore {
  private state: Interior;
  private durable: Interior | undefined;
  private writing: Promise<void> | undefined;
  private lastError: unknown;

  private constructor(
    private readonly file: string,
    state: Interior,
    private readonly write: (file: string, interior: Interior) => Promise<void>,
    private readonly log: (line: string) => void,
  ) {
    this.state = state;
    this.durable = state;
  }

  static async open(
    file: string,
    standingSeed: { refresh_token: string; client_id: string },
    options: StoreOptions = {},
  ): Promise<InteriorStore> {
    const write = options.write ?? writeDurably;
    const log = options.log ?? ((line: string) => console.error(line));
    let existing: string | undefined;
    try {
      existing = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const carried = existing === undefined ? undefined : JSON.parse(existing) as Interior;
    const { refresh_token, client_id } = standingSeed;
    const seed_digest = createHash("sha256").update(JSON.stringify([refresh_token, client_id])).digest("hex");
    if (carried?.seed_digest === seed_digest) return new InteriorStore(file, carried, write, log);
    const seeded: Interior = { agents: {}, ...carried, standing: { refresh_token, client_id }, seed_digest };
    await write(file, seeded);
    return new InteriorStore(file, seeded, write, log);
  }

  read(): Readonly<Interior> {
    return this.state;
  }

  update(mutate: (draft: Interior) => void): Promise<void> {
    const draft = draftOf(this.state);
    try {
      mutate(draft);
    } catch (error) {
      return Promise.reject(error);
    }
    this.state = draft;
    this.writing ??= this.drain();
    return Promise.resolve();
  }

  async flush(): Promise<void> {
    while (this.writing !== undefined) await this.writing;
    if (this.state === this.durable) return;
    this.writing = this.drain();
    await this.writing;
    if (this.state !== this.durable) throw this.lastError;
  }

  private async drain(): Promise<void> {
    try {
      while (this.state !== this.durable) {
        const latest = this.state;
        try {
          await this.write(this.file, latest);
        } catch (error) {
          this.lastError = error;
          this.log(`interior write failed: ${String(error)}`);
          return;
        }
        this.durable = latest;
      }
    } finally {
      this.writing = undefined;
    }
  }
}
