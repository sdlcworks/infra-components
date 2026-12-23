import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hasErrno, isRecord } from "../protocol.ts";
import { PROVIDED_INSTANCE_LABEL_PREFIX, PROVIDER_HARNESS, type CanonicalFacet, type ProviderInstanceSeeder, type ProviderKey } from "./seed.ts";

export const PROVIDER_ENVIRONMENT: Record<ProviderKey, string> = { openrouter: "OPENROUTER_API_KEY" };
export const PROVIDER_DEFAULT_MODEL: Record<ProviderKey, string> = { openrouter: "openrouter/anthropic/claude-sonnet-5.5" };
export const SETTINGS_RELATIVE_PATH = "userdata/settings.json";

export function providedInstanceId(provider: ProviderKey): string {
  return "provided-" + provider;
}

async function readSettings(path: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (hasErrno(error, "ENOENT")) return {};
    throw error;
  }
  const settings: unknown = JSON.parse(text);
  if (!isRecord(settings)) throw new Error("settings-malformed");
  return settings;
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(directory, ".provider-instances-"));
  try {
    const temporary = join(staging, "settings.json");
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export class ProviderEnvironmentSeeder implements ProviderInstanceSeeder {
  readonly #settingsPath: string;
  #environment: Record<string, string> = {};

  constructor(t3Home: string) {
    this.#settingsPath = join(t3Home, SETTINGS_RELATIVE_PATH);
  }

  environment(): Record<string, string> {
    return { ...this.#environment };
  }

  async apply(facet: CanonicalFacet): Promise<boolean> {
    const name = PROVIDER_ENVIRONMENT[facet.provider];
    const id = providedInstanceId(facet.provider);
    const instance = { driver: PROVIDER_HARNESS[facet.provider], displayName: PROVIDED_INSTANCE_LABEL_PREFIX, enabled: true };
    const settings = await readSettings(this.#settingsPath);
    const current = isRecord(settings.providerInstances) ? settings.providerInstances : {};
    const instanceChanged = JSON.stringify(current[id]) !== JSON.stringify(instance);
    const modelUnset = settings.defaultModelSelection === undefined || settings.defaultModelSelection === null;
    const settingsChanged = instanceChanged || modelUnset;
    if (settingsChanged) {
      await writeAtomic(this.#settingsPath, JSON.stringify({
        ...settings,
        providerInstances: { ...current, [id]: instance },
        ...(modelUnset ? { defaultModelSelection: { instanceId: id, model: PROVIDER_DEFAULT_MODEL[facet.provider] } } : {}),
      }, null, 2) + "\n");
    }
    const keyChanged = this.#environment[name] !== facet.access_token;
    this.#environment = { ...this.#environment, [name]: facet.access_token };
    return settingsChanged || keyChanged;
  }
}
