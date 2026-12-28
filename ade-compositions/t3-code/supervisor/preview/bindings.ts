import { readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";

export const PREVIEW_APP_ENV = "SDLC_PREVIEW_APP";
export const PREVIEW_BINDING_TTL_MS = 1000;
const IPV4_LISTENERS = "/proc/self/net/tcp";
const IPV6_LISTENERS = "/proc/self/net/tcp6";
const TCP_LISTEN = "0A";
const LOCAL_ADDRESS_FIELD = 1;
const STATE_FIELD = 3;
const INODE_FIELD = 9;

export type ServingTarget = { host: "127.0.0.1" | "::1"; port: number };
export type Bindings = ReadonlyMap<string, ServingTarget>;

async function listeners(
  table: string, host: ServingTarget["host"], excludedPorts: readonly number[],
): Promise<Array<[string, ServingTarget]>> {
  const found: Array<[string, ServingTarget]> = [];
  const text = await readFile(table, "utf8").catch(() => "");
  for (const row of text.split("\n").slice(1)) {
    const fields = row.trim().split(/\s+/);
    const [address, port] = (fields[LOCAL_ADDRESS_FIELD] ?? "").split(":");
    if (fields[STATE_FIELD] !== TCP_LISTEN || !address || !port || !/^0+$/.test(address)) continue;
    const target = { host, port: Number.parseInt(port, 16) };
    if (!excludedPorts.includes(target.port)) found.push([`socket:[${fields[INODE_FIELD]}]`, target]);
  }
  return found;
}

async function declaredApp(processDirectory: string): Promise<string | undefined> {
  const prefix = PREVIEW_APP_ENV + "=";
  const environment = await readFile(join(processDirectory, "environ"), "utf8").catch(() => "");
  return environment.split("\0").find(entry => entry.startsWith(prefix))?.slice(prefix.length);
}

async function heldLinks(processDirectory: string): Promise<string[]> {
  const directory = join(processDirectory, "fd");
  const descriptors = await readdir(directory).catch(() => []);
  return Promise.all(descriptors.map(descriptor => readlink(join(directory, descriptor)).catch(() => "")));
}

export async function readBindings(excludedPorts: readonly number[]): Promise<Bindings> {
  const listening = new Map([
    ...await listeners(IPV4_LISTENERS, "127.0.0.1", excludedPorts),
    ...await listeners(IPV6_LISTENERS, "::1", excludedPorts),
  ]);
  const served = new Map<string, ServingTarget[]>();
  for (const entry of await readdir("/proc")) {
    if (!/^[0-9]+$/.test(entry)) continue;
    const directory = join("/proc", entry);
    const app = await declaredApp(directory);
    if (!app) continue;
    for (const link of await heldLinks(directory)) {
      const target = listening.get(link);
      if (target) served.set(app, [...served.get(app) ?? [], target]);
    }
  }
  const bindings = new Map<string, ServingTarget>();
  for (const [app, targets] of served) {
    if (new Set(targets.map(target => target.port)).size !== 1) continue;
    bindings.set(app, targets.find(target => target.host === "127.0.0.1") ?? targets[0]!);
  }
  return bindings;
}

export class PreviewBindings {
  readonly #read: () => Promise<Bindings>;
  readonly #now: () => number;
  #held: Bindings = new Map();
  #until = -Infinity;
  #looking: Promise<Bindings> | null = null;

  constructor(read: () => Promise<Bindings>, now: () => number) {
    this.#read = read;
    this.#now = now;
  }

  async #look(): Promise<Bindings> {
    const asked = this.#now();
    try {
      this.#held = await this.#read();
      this.#until = asked + PREVIEW_BINDING_TTL_MS;
      return this.#held;
    } catch {
      return new Map();
    } finally {
      this.#looking = null;
    }
  }

  async targetOf(app: string): Promise<ServingTarget | null> {
    const bindings = this.#now() < this.#until ? this.#held : await (this.#looking ??= this.#look());
    return bindings.get(app) ?? null;
  }
}
