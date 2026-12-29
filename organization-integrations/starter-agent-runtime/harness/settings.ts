import { randomUUID } from "node:crypto";
import { chown, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { ACT_SURFACE_NAME } from "../bridge/bridge.ts";
import type { MountedSurface } from "./face.ts";
import type { ProviderInstance } from "./seeding.ts";

const SETTINGS_FILE = path.join("userdata", "settings.json");
const PRIVATE_FILE = 0o600;
const PRIVATE_DIRECTORY = 0o700;

export async function own(target: string, uid: number | undefined): Promise<void> {
  if (uid !== undefined) await chown(target, uid, uid);
}

export async function ownedDirectory(directory: string, uid: number | undefined): Promise<void> {
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY });
  await own(directory, uid);
}

export async function writeOwned(file: string, content: string, uid: number | undefined): Promise<void> {
  const staged = `${file}.${randomUUID()}`;
  try {
    const handle = await open(staged, "wx", PRIVATE_FILE);
    try {
      await handle.writeFile(content);
      if (uid !== undefined) await handle.chown(uid, uid);
    } finally {
      await handle.close();
    }
    await rename(staged, file);
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
}

export class HarnessSettings {
  private readonly instances = new Map<string, ProviderInstance>();
  private readonly surfaces = new Map<string, MountedSurface>();
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly home: string, private readonly uid: number | undefined) {}

  mount(agentId: string, surface: MountedSurface): Promise<void> {
    this.surfaces.set(agentId, surface);
    return this.write();
  }

  unmount(agentId: string): Promise<void> {
    this.surfaces.delete(agentId);
    return this.write();
  }

  seed(instanceId: string, instance: ProviderInstance): Promise<void> {
    this.instances.set(instanceId, instance);
    return this.write();
  }

  unseed(instanceId: string): Promise<void> {
    this.instances.delete(instanceId);
    return this.write();
  }

  write(): Promise<void> {
    const written = this.writing.then(async () => {
      const file = path.join(this.home, SETTINGS_FILE);
      await ownedDirectory(path.dirname(file), this.uid);
      await writeOwned(file, this.render(), this.uid);
    });
    this.writing = written.catch(() => undefined);
    return written;
  }

  private render(): string {
    return JSON.stringify({
      continueThreadsAfterServerUpdate: false,
      providerInstances: {
        claudeAgent: { driver: "claudeAgent", enabled: false },
        ...Object.fromEntries(this.instances),
      },
      projectSettingsOverrides: Object.fromEntries([...this.surfaces].map(([agentId, surface]) => [agentId, {
        mcpServers: {
          [ACT_SURFACE_NAME]: {
            enabled: true,
            transport: {
              type: "http",
              url: surface.url,
              headers: Object.entries(surface.headers).map(([name, value]) => ({ name, value, sensitive: true })),
            },
          },
        },
      }])),
    });
  }
}
