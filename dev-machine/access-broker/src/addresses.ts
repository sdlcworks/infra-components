import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import {
  ADDRESS_TTL_MS, DEFAULT_UPSTREAM_SCHEME, EDGE_CREDENTIAL_STATE_FILE, EDGE_NAME_PATTERN, MACHINE_NAME_PATTERN,
  PORT_LED_NAME_PATTERN, PREVIEW_HOST_PATTERN, PREVIEW_MAX_PORT, PREVIEW_MIN_PORT, PREVIEW_NAME_PATTERN,
  PROVIDER_SERVING_PORT, RENEWAL_SKEW_SECONDS, RUN_ADDRESS_ABSENT, RUN_ADDRESS_READ_PATH, UPSTREAM_SCHEMES,
} from "./constants.ts";
import { isLoopback } from "./config.ts";
import { platformRequest, type Discovered } from "./discovery.ts";
import { PlatformUnavailable, refresh } from "./oauth.ts";
import { randomToken } from "./pkce.ts";

const PRIVATE_NETWORKS = new BlockList();
PRIVATE_NETWORKS.addSubnet("10.0.0.0", 8);
PRIVATE_NETWORKS.addSubnet("172.16.0.0", 12);
PRIVATE_NETWORKS.addSubnet("192.168.0.0", 16);
const LOOPBACK_NETWORK = new BlockList();
LOOPBACK_NETWORK.addSubnet("127.0.0.0", 8);
const MAX_HOSTNAME_LENGTH = 253;

export type RunAddress = {
  runId: string; organizationId: string; holderPrincipalId: string;
  scheme: UpstreamScheme; host: string; port: number; appName?: string;
};
export type UpstreamScheme = typeof UPSTREAM_SCHEMES[number];
export type Resolution = RunAddress | "absent" | "unavailable";

export type AddressKey = "edge_name" | "preview_name" | "named_preview";
export type EdgeHost = { family: "door"; edgeName: string } | { family: "preview"; previewName: string; port: number }
  | { family: "named"; label: string };

export function edgeHostOf(host: string, machineDomain: string): EdgeHost | null {
  const suffix = `.${machineDomain}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (EDGE_NAME_PATTERN.test(label)) return { family: "door", edgeName: label };
  if (!PORT_LED_NAME_PATTERN.test(label)) {
    return MACHINE_NAME_PATTERN.test(label) && label.includes("-") ? { family: "named", label } : null;
  }
  const match = PREVIEW_HOST_PATTERN.exec(label);
  if (!match) return null;
  const port = Number(match[1]);
  const previewName = match[2]!;
  if (port < PREVIEW_MIN_PORT || port > PREVIEW_MAX_PORT) return null;
  if (!PREVIEW_NAME_PATTERN.test(previewName) || EDGE_NAME_PATTERN.test(previewName) || PORT_LED_NAME_PATTERN.test(previewName)) return null;
  return { family: "preview", previewName, port };
}

type HeldCredential = {
  refreshToken: string; clientId: string; chainRootId: string; accessToken?: string; expiresAt?: number;
};

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function parseHeldCredential(content: string): HeldCredential {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error("edge-credential-invalid");
  }
  const { refresh_token, client_id, chain_root_id, access_token, expires_at } = value ?? {};
  if (!text(refresh_token) || !text(client_id) || !text(chain_root_id)) throw new Error("edge-credential-invalid");
  const expiresAt = typeof expires_at === "string" ? Date.parse(expires_at) : NaN;
  return {
    refreshToken: refresh_token, clientId: client_id, chainRootId: chain_root_id,
    ...(text(access_token) && Number.isFinite(expiresAt) ? { accessToken: access_token, expiresAt } : {}),
  };
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("edge-credential-unavailable");
  }
}

export class EdgeCredential {
  private held: HeldCredential;
  private renewal?: Promise<string>;
  private readonly statePath: string;
  private readonly stateDir: string;
  private readonly discovered: Discovered;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;

  private constructor(
    held: HeldCredential, statePath: string, stateDir: string,
    discovered: Discovered, fetch: typeof globalThis.fetch, now: () => number,
  ) {
    this.held = held;
    this.statePath = statePath;
    this.stateDir = stateDir;
    this.discovered = discovered;
    this.fetch = fetch;
    this.now = now;
  }

  static async load(
    mountedFile: string, stateDir: string, discovered: Discovered,
    fetch = globalThis.fetch, now: () => number = Date.now,
  ): Promise<EdgeCredential> {
    const statePath = join(stateDir, EDGE_CREDENTIAL_STATE_FILE);
    const seed = await readOptional(mountedFile);
    if (seed === undefined) throw new Error("edge-credential-required");
    const issued = parseHeldCredential(seed);
    const kept = await readOptional(statePath);
    const continued = kept === undefined ? undefined : parseHeldCredential(kept);
    const held = continued?.chainRootId === issued.chainRootId ? continued : issued;
    return new EdgeCredential(held, statePath, stateDir, discovered, fetch, now);
  }

  current(): Promise<string> {
    const { accessToken, expiresAt } = this.held;
    if (accessToken && expiresAt !== undefined && this.now() < expiresAt - RENEWAL_SKEW_SECONDS * 1000) {
      return Promise.resolve(accessToken);
    }
    this.renewal ??= this.renew().finally(() => { this.renewal = undefined; });
    return this.renewal;
  }

  private async renew(): Promise<string> {
    const requestedAt = this.now();
    const tokens = await refresh({
      tokenEndpoint: this.discovered.tokenEndpoint, resource: this.discovered.resource,
      clientId: this.held.clientId, refreshToken: this.held.refreshToken,
    }, this.fetch);
    const expiresAt = requestedAt + tokens.expiresIn * 1000;
    this.held = { ...this.held, refreshToken: tokens.refreshToken, accessToken: tokens.accessToken, expiresAt };
    await this.persist();
    return tokens.accessToken;
  }

  private async persist(): Promise<void> {
    const temporary = join(this.stateDir, `.edge-credential-${randomToken(12)}.json`);
    const record = {
      refresh_token: this.held.refreshToken, client_id: this.held.clientId, chain_root_id: this.held.chainRootId,
      access_token: this.held.accessToken, expires_at: new Date(this.held.expiresAt!).toISOString(),
    };
    try {
      await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
      await rename(temporary, this.statePath);
    } catch {
      await rm(temporary, { force: true }).catch(() => {});
      throw new PlatformUnavailable();
    }
  }
}

export function provisionHost(host: string, domains: readonly string[]): boolean {
  return isIP(host) === 0 && host.length <= MAX_HOSTNAME_LENGTH &&
    host.split(".").every((label) => MACHINE_NAME_PATTERN.test(label)) &&
    domains.some((domain) => host.endsWith(`.${domain}`));
}

function upstreamScheme(value: unknown): UpstreamScheme | undefined {
  return UPSTREAM_SCHEMES.find((scheme) => scheme === value);
}

function parseRunAddress(
  key: AddressKey, name: string, value: unknown, allowLoopback: boolean, provisionDomains: readonly string[],
): RunAddress | undefined {
  const root = value && typeof value === "object" && "data" in value && value.data && typeof value.data === "object"
    ? value.data as Record<string, unknown> : value as Record<string, unknown> | null;
  if (!root || typeof root !== "object") return;
  const { run_id, organization_id, holder_principal_id, private_address, app_name, preview_name } = root;
  const address = private_address as Record<string, unknown> | null | undefined;
  const host = address?.host;
  const port = address?.port;
  const scheme = upstreamScheme(address?.scheme ?? DEFAULT_UPSTREAM_SCHEME);
  if (root[key] !== name || !text(run_id) || !text(organization_id) || !text(holder_principal_id)) return;
  const named = key === "named_preview";
  if (named && (!text(app_name) || !text(preview_name) || `${app_name}-${preview_name}` !== name)) return;
  if (scheme === undefined || typeof host !== "string" || typeof port !== "number") return;
  if (scheme === "https") {
    if (port !== PROVIDER_SERVING_PORT || !provisionHost(host, provisionDomains)) return;
  } else {
    if (isIP(host) !== 4) return;
    if (!PRIVATE_NETWORKS.check(host) && !(allowLoopback && LOOPBACK_NETWORK.check(host))) return;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  }
  return {
    runId: run_id, organizationId: organization_id, holderPrincipalId: holder_principal_id, scheme, host, port,
    ...(named ? { appName: app_name as string } : {}),
  };
}

function refusalKind(value: unknown): unknown {
  if (!value || typeof value !== "object") return;
  const root = value as Record<string, unknown>;
  for (const candidate of [root, root.rejection, root.error, root.detail]) {
    if (candidate && typeof candidate === "object" && "kind" in candidate) return (candidate as { kind: unknown }).kind;
  }
  return root.error;
}

export class PlatformAddressBook {
  private readonly answers = new Map<string, { resolution: RunAddress | "absent"; until: number }>();
  private readonly platformOrigin: string;
  private readonly credential: { current(): Promise<string> };
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly allowLoopback: boolean;
  private readonly provisionDomains: readonly string[];

  constructor(
    platformOrigin: string, credential: { current(): Promise<string> },
    fetch = globalThis.fetch, now: () => number = Date.now, provisionDomains: readonly string[] = [],
  ) {
    this.provisionDomains = provisionDomains;
    this.platformOrigin = platformOrigin;
    this.allowLoopback = isLoopback(new URL(platformOrigin));
    this.credential = credential;
    this.fetch = fetch;
    this.now = now;
  }

  async resolve(key: AddressKey, name: string): Promise<Resolution> {
    const asked = `${key}:${name}`;
    const cached = this.answers.get(asked);
    if (cached && this.now() < cached.until) return cached.resolution;
    this.answers.delete(asked);
    const resolution = await this.read(key, name);
    if (resolution !== "unavailable") this.answers.set(asked, { resolution, until: this.now() + ADDRESS_TTL_MS });
    return resolution;
  }

  private async read(key: AddressKey, name: string): Promise<Resolution> {
    let payload: unknown;
    let response: Response;
    try {
      const token = await this.credential.current();
      response = await platformRequest(this.fetch, this.platformOrigin + RUN_ADDRESS_READ_PATH, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ [key]: name }),
      });
      payload = await response.json().catch(() => undefined);
    } catch {
      return "unavailable";
    }
    if (!response.ok) return refusalKind(payload) === RUN_ADDRESS_ABSENT ? "absent" : "unavailable";
    return parseRunAddress(key, name, payload, this.allowLoopback, this.provisionDomains) ?? "unavailable";
  }
}
