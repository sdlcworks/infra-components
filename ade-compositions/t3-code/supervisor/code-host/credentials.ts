import { createHash, randomUUID } from "node:crypto";
import { chmod, chown, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasKeys, isTimestamp } from "../protocol.ts";

type Connection = { host: "github"; account: string; token: string; expires_at: string };
export type CodeHostFacet = { principal: string; connections: Connection[] };
export type CredentialRecord = Connection | { status: "withdrawn" | "expired" };
export type CredentialStanding = "configured" | "withdrawn" | "expired" | "absent";

function credentialField(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
}

export function parseCodeHostFacet(text: string): CodeHostFacet {
  const invalid = () => new Error("code-host-facet-malformed");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid();
  }
  if (!hasKeys(value, ["principal", "connections"]) || !credentialField(value.principal) ||
      value.principal.length > 512 || !Array.isArray(value.connections) || value.connections.length === 0) throw invalid();
  const connections: Connection[] = [];
  const hosts = new Set<string>();
  for (const entry of value.connections) {
    if (!hasKeys(entry, ["host", "account", "token", "expires_at"]) || entry.host !== "github" ||
        hosts.has(entry.host) || !credentialField(entry.account) || !credentialField(entry.token) ||
        !isTimestamp(entry.expires_at)) throw invalid();
    const { host, account, token, expires_at } = entry;
    hosts.add(host);
    connections.push({ host, account, token, expires_at });
  }
  const facet = { principal: value.principal, connections };
  const canonical = JSON.stringify(facet).replace(/[<>&\u2028\u2029]/g, value =>
    "\\u" + value.charCodeAt(0).toString(16).padStart(4, "0"));
  if (canonical !== text) throw invalid();
  return facet;
}

export function credentialPath(directory: string, principal: string): string {
  return join(directory, createHash("sha256").update(principal).digest("hex"));
}

function shellWord(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export class GitCredentialStore {
  readonly #directory: string;
  readonly #uid: number;
  readonly #node: string;
  readonly #paired = new Set<string>();
  #defaultPrincipal: string | undefined;

  constructor(directory: string, uid: number, node = process.execPath) {
    this.#directory = directory;
    this.#uid = uid;
    this.#node = node;
  }

  async install(git: (args: string[]) => Promise<unknown>): Promise<void> {
    await chmod(this.#directory, 0o711);
    const helperPath = fileURLToPath(new URL("./helper.ts", import.meta.url));
    const command = [this.#node, "--experimental-strip-types", "--disable-warning=ExperimentalWarning", helperPath,
      this.#directory].map(shellWord).join(" ");
    const sdlcHelper = "!f(){ command -v sdlc >/dev/null 2>&1 || exit 0; " +
      'out=$(sdlc git credential "$@" 2>/dev/null) || exit 0; printf \'%s\\n\' "$out"; };f';
    const config = join(this.#directory, "gitconfig");
    await writeFile(config, '[credential "https://github.com"]\nhelper =\nhelper = ' + JSON.stringify(sdlcHelper) +
      "\nhelper = " + JSON.stringify("!" + command) + "\n[include]\npath = identity\n", { mode: 0o644, flag: "wx" });
    await chmod(config, 0o644);
    await git(["config", "--global", "--replace-all", "include.path", config, "^/run/sdlc-code-host-[^/]+/gitconfig$"]);
  }

  async replace(principal: string, record: CredentialRecord): Promise<void> {
    const target = credentialPath(this.#directory, principal);
    const temporary = join(this.#directory, "." + randomUUID());
    const data = Buffer.from(JSON.stringify(record));
    try {
      await writeFile(temporary, data, { mode: 0o600, flag: "wx" });
      if (this.#uid !== process.getuid()) await chown(temporary, this.#uid, -1);
      await rename(temporary, target);
    } finally {
      data.fill(0);
      await rm(temporary, { force: true });
    }
  }

  async standing(principal: string, nowMs: number): Promise<CredentialStanding> {
    let bytes: Buffer;
    try {
      bytes = await readFile(credentialPath(this.#directory, principal));
    } catch {
      return "absent";
    }
    try {
      const record: unknown = JSON.parse(bytes.toString("utf8"));
      if (hasKeys(record, ["status"])) return record.status === "withdrawn" ? "withdrawn" : "expired";
      if (hasKeys(record, ["host", "account", "token", "expires_at"]) && isTimestamp(record.expires_at)) {
        return Date.parse(record.expires_at) > nowMs ? "configured" : "expired";
      }
      return "absent";
    } catch {
      return "absent";
    } finally {
      bytes.fill(0);
    }
  }

  #identity = false;

  get identityConfigured(): boolean {
    return this.#identity;
  }

  async setIdentity(name: string, email: string): Promise<void> {
    const quote = (value: string): string => '"' + value.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
    const target = join(this.#directory, "identity");
    const temporary = join(this.#directory, "." + randomUUID());
    try {
      await writeFile(temporary, "[user]\nname = " + quote(name) + "\nemail = " + quote(email) + "\n", { mode: 0o644, flag: "wx" });
      await chmod(temporary, 0o644);
      await rename(temporary, target);
      this.#identity = true;
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async offerDefault(principal: string): Promise<void> {
    if (this.#defaultPrincipal === principal || [...this.#paired].some(paired => paired !== principal)) return;
    const path = join(this.#directory, "default");
    await writeFile(path, principal, { mode: 0o644 });
    await chmod(path, 0o644);
    this.#defaultPrincipal = principal;
  }

  async scopePairing(principal: string): Promise<void> {
    this.#paired.add(principal);
    if (this.#defaultPrincipal !== undefined && this.#defaultPrincipal !== principal) {
      await rm(join(this.#directory, "default"), { force: true });
      this.#defaultPrincipal = undefined;
    }
  }

  async clear(): Promise<void> {
    await rm(this.#directory, { recursive: true, force: true });
  }
}
