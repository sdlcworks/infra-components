import { join } from "node:path";
import type { SupervisorConfig } from "../config.ts";
import { runAsUser, runUserScript, type DevboxUser, type Runner } from "../t3/service.ts";
import {
  PROVIDED_INSTANCE_LABEL_PREFIX, PROVIDER_HARNESS, type FacetSet, type ProviderInstance, type ProviderInstanceSeeder, type ProviderKey,
} from "./seed.ts";

export const PROVIDER_ENVIRONMENT: Record<ProviderKey, string> = {
  openrouter: "OPENROUTER_API_KEY",
};

const WRITE_PROVIDER_ENV = `
const fs = require("node:fs");
const { dirname, join } = require("node:path");
const [path, payloadRaw] = process.argv.slice(1);
const payload = JSON.parse(payloadRaw);
let current = "";
try {
  current = fs.readFileSync(path, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const names = Object.keys(payload);
const lines = current ? current.replace(/\\r?\\n$/, "").split(/\\r?\\n/) : [];
const kept = lines.filter(line => !names.some(name => new RegExp("^\\\\s*" + name + "\\\\s*=").test(line)));
const added = names.flatMap(name => payload[name] === null ? [] : [name + "=" + payload[name]]);
const directory = dirname(path);
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const staging = fs.mkdtempSync(join(directory, ".provider-env-"));
try {
  const temporary = join(staging, "env");
  fs.writeFileSync(temporary, [...kept, ...added, ""].join("\\n"), { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, path);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
`;

export const PROVIDER_DRIVER: Record<ProviderKey, string> = {
  openrouter: "opencode",
};

export function providedInstanceId(provider: ProviderKey): string {
  return "provided-" + provider;
}

const WRITE_PROVIDER_INSTANCES = `
const fs = require("node:fs");
const { dirname, join } = require("node:path");
const [path, payloadRaw] = process.argv.slice(1);
const payload = JSON.parse(payloadRaw);
let settings = {};
try {
  settings = JSON.parse(fs.readFileSync(path, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (settings === null || typeof settings !== "object" || Array.isArray(settings)) throw new Error("settings-malformed");
const current = settings.providerInstances;
const instances = current !== null && typeof current === "object" && !Array.isArray(current) ? { ...current } : {};
for (const [id, instance] of Object.entries(payload)) {
  if (instance === null) delete instances[id];
  else instances[id] = instance;
}
settings.providerInstances = instances;
const directory = dirname(path);
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
const staging = fs.mkdtempSync(join(directory, ".provider-instances-"));
try {
  const temporary = join(staging, "settings.json");
  fs.writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\\n", { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, path);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
`;

export class ServiceEnvSeeder implements ProviderInstanceSeeder {
  readonly #config: SupervisorConfig;
  readonly #user: DevboxUser;
  readonly #run: Runner;
  readonly #restart: () => Promise<void>;

  constructor(config: SupervisorConfig, user: DevboxUser, run: Runner, restart: () => Promise<void>) {
    this.#config = config;
    this.#user = user;
    this.#run = run;
    this.#restart = restart;
  }

  #envPath(): string {
    return join(this.#user.home, ".t3/service.env");
  }

  #settingsPath(): string {
    return join(this.#user.home, ".t3/userdata/settings.json");
  }

  async #write(payload: Record<string, string | null>, instances: Record<string, object | null>): Promise<void> {
    await runUserScript(this.#config, this.#user, this.#run, WRITE_PROVIDER_ENV, [this.#envPath(), JSON.stringify(payload)], 30_000);
    await runUserScript(this.#config, this.#user, this.#run, WRITE_PROVIDER_INSTANCES, [this.#settingsPath(), JSON.stringify(instances)], 30_000);
  }

  async #harnessPresent(providerKey: ProviderKey): Promise<boolean> {
    const harness = PROVIDER_HARNESS[providerKey];
    try {
      await runAsUser(this.#config, this.#user, this.#run, "/usr/bin/env", ["sh", "-c", "command -v " + harness], 20_000);
      return true;
    } catch {
      return false;
    }
  }

  async apply(facet: FacetSet): Promise<ProviderInstance[]> {
    const payload: Record<string, string | null> = {};
    const configured: Record<string, object> = {};
    const instances: ProviderInstance[] = [];
    for (const { provider, api_key } of facet.facets) {
      payload[PROVIDER_ENVIRONMENT[provider]] = api_key;
      configured[providedInstanceId(provider)] = {
        driver: PROVIDER_DRIVER[provider], displayName: PROVIDED_INSTANCE_LABEL_PREFIX, enabled: true,
      };
    }
    try {
      await this.#write(payload, configured);
      await this.#restart();
    } catch {
      return facet.facets.map(({ provider }) => ({
        providerKey: provider, instanceId: providedInstanceId(provider), status: "failed", detail: "provider-environment-unwritable",
      }));
    }
    for (const { provider } of facet.facets) {
      const present = await this.#harnessPresent(provider);
      instances.push({
        providerKey: provider,
        instanceId: providedInstanceId(provider),
        status: present ? "configured" : "failed",
        detail: present ? null : "harness-missing:" + PROVIDER_HARNESS[provider],
      });
    }
    return instances;
  }

  async retire(providerKey: string): Promise<{ instanceId: string; retired: boolean }> {
    if (!Object.hasOwn(PROVIDER_ENVIRONMENT, providerKey)) return { instanceId: "", retired: false };
    const provider = providerKey as ProviderKey;
    await this.#write({ [PROVIDER_ENVIRONMENT[provider]]: null }, { [providedInstanceId(provider)]: null });
    await this.#restart();
    return { instanceId: providedInstanceId(provider), retired: true };
  }
}
