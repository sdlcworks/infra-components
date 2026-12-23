import { BlockList, isIP } from "node:net";
import { MACHINE_NAME_PATTERN, OAUTH_SCOPE_ENV, PROVISION_DOMAINS_ENV } from "./constants.ts";

const MAX_DOMAIN_LENGTH = 253;
const MIN_PROVISION_DOMAIN_LABELS = 2;

export class ConfigError extends Error {
  constructor(key: string) {
    super(`${key}-required`);
    this.name = "ConfigError";
  }
}

export type BrokerConfig = {
  apexOrigin: string;
  machineDomain: string;
  platformOrigin: string;
  oauthScope: string;
  stateDir: string;
  listenPort: number;
  edgeCredentialFile: string;
  isTrustedFront: (address: string | undefined) => boolean;
  consoleMachineUrl: string;
  consoleOrigin: string;
  clientId: string;
  provisionDomains: string[];
};

export function isLoopback(url: URL): boolean {
  const host = url.hostname;
  return host === "localhost" || host === "[::1]" || (isIP(host) === 4 && host.startsWith("127."));
}

function origin(value: string, allowLoopback: boolean): string | undefined {
  if (!/^https?:\/\//i.test(value) || /[\x00-\x20\x7f]/.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.href !== `${url.origin}/`) return;
  if (url.protocol === "https:" || (allowLoopback && url.protocol === "http:" && isLoopback(url))) {
    return url.origin;
  }
}

function port(value: string): number | undefined {
  const number = Number(value);
  if (/^\d+$/.test(value) && number >= 1 && number <= 65535) return number;
}

function frontTrust(value: string): BrokerConfig["isTrustedFront"] | undefined {
  const networks = new BlockList();
  for (const network of value.split(",")) {
    const [address, prefix, ...rest] = network.trim().split("/");
    const family = isIP(address);
    if (!family || !prefix || !/^\d+$/.test(prefix) || rest.length) return;
    if (Number(prefix) > (family === 4 ? 32 : 128)) return;
    networks.addSubnet(address, Number(prefix), family === 4 ? "ipv4" : "ipv6");
  }
  return (address) => {
    if (!address) return false;
    const family = isIP(address);
    return family !== 0 && networks.check(address, family === 4 ? "ipv4" : "ipv6");
  };
}

function consoleTemplate(value: string): string | undefined {
  if (!/^https:\/\//i.test(value) || /[\x00-\x20\x7f]/.test(value) || !value.includes("{machineName}")) return;
  const url = URL.parse(value.replaceAll("{machineName}", "machine"));
  const other = URL.parse(value.replaceAll("{machineName}", "other"));
  if (url?.protocol === "https:" && !url.username && !url.password && !url.hash && other?.origin === url.origin) {
    return value;
  }
}

function provisionDomains(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  return value.split(",").map((entry) => {
    const domain = entry.trim().toLowerCase().replace(/^\./, "");
    const labels = domain.split(".");
    if (!domain || labels.length < MIN_PROVISION_DOMAIN_LABELS || domain.length > MAX_DOMAIN_LENGTH ||
        !labels.every((label) => MACHINE_NAME_PATTERN.test(label)) || isIP(domain) !== 0) {
      throw new ConfigError(PROVISION_DOMAINS_ENV);
    }
    return domain;
  });
}

export function loadConfig(env: NodeJS.ProcessEnv): BrokerConfig {
  function required<T>(key: string, parse: (value: string) => T | undefined): T {
    const value = env[key]?.trim();
    const parsed = value ? parse(value) : undefined;
    if (parsed === undefined) throw new ConfigError(key);
    return parsed;
  }

  const listenPort = required("BROKER_LISTEN_PORT", port);
  const consoleMachineUrl = required("BROKER_CONSOLE_MACHINE_URL", consoleTemplate);
  return {
    apexOrigin: required("BROKER_APEX_ORIGIN", (value) => origin(value, false)),
    machineDomain: required("BROKER_MACHINE_DOMAIN", (value) => {
      const domain = value.toLowerCase();
      if (domain.length <= 253 && domain.split(".").every((label) => MACHINE_NAME_PATTERN.test(label))) {
        return domain;
      }
    }),
    platformOrigin: required("PLATFORM_ORIGIN", (value) => origin(value, true)),
    oauthScope: required(OAUTH_SCOPE_ENV, (value) => /^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(value) ? value : undefined),
    stateDir: required("BROKER_STATE_DIR", (value) => value.includes("\0") ? undefined : value),
    listenPort,
    edgeCredentialFile: required("BROKER_EDGE_CREDENTIAL_FILE", (value) => value.includes("\0") ? undefined : value),
    isTrustedFront: required("BROKER_TRUSTED_FRONT_CIDRS", frontTrust),
    consoleMachineUrl,
    consoleOrigin: new URL(consoleMachineUrl.replaceAll("{machineName}", "machine")).origin,
    clientId: required("BROKER_CLIENT_ID", (value) => /^[\x21-\x7e]+$/.test(value) ? value : undefined),
    provisionDomains: provisionDomains(env[PROVISION_DOMAINS_ENV]),
  };
}
