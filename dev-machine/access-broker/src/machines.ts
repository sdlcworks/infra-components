import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BlockList, isIP } from "node:net";
import type { BrokerConfig } from "./config.ts";
import { MACHINE_NAME_PATTERN, REGISTRATION_PATH_PREFIX } from "./constants.ts";

const MAX_REGISTRATION_BYTES = 8192;
const STANDINGS = ["running", "resting", "waking", "retired", "not-summoned"] as const;
const PRIVATE_NETWORKS = new BlockList();
PRIVATE_NETWORKS.addSubnet("10.0.0.0", 8);
PRIVATE_NETWORKS.addSubnet("172.16.0.0", 12);
PRIVATE_NETWORKS.addSubnet("192.168.0.0", 16);

export type MachineRegistration = {
  version: 1;
  machineName: string;
  organizationId: string;
  memberPrincipalId: string;
  admittedPrincipalIds?: readonly string[];
  epoch: number | string;
  standing: typeof STANDINGS[number];
  private: { host: string; adePort: number; relayPort: number } | null;
};

class RegistrationError extends Error {}

function exactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function validPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function validStanding(value: unknown): value is MachineRegistration["standing"] {
  return STANDINGS.some((standing) => standing === value);
}

export function parseRegistration(value: unknown): MachineRegistration {
  const fields = ["version", "machineName", "organizationId", "memberPrincipalId", "epoch", "standing", "private"];
  if (typeof value === "object" && value !== null && Object.hasOwn(value, "admittedPrincipalIds")) {
    fields.push("admittedPrincipalIds");
  }
  if (
    !exactKeys(value, fields)
    || value.version !== 1
    || typeof value.machineName !== "string" || !MACHINE_NAME_PATTERN.test(value.machineName)
    || !id(value.organizationId) || !id(value.memberPrincipalId)
    || !(id(value.epoch) || (typeof value.epoch === "number" && Number.isSafeInteger(value.epoch) && value.epoch > 0))
    || !validStanding(value.standing)
  ) {
    throw new RegistrationError("registration-invalid");
  }
  const admitted = value.admittedPrincipalIds;
  if (Object.hasOwn(value, "admittedPrincipalIds") &&
      (!Array.isArray(admitted) || !admitted.every(id) || !admitted.includes(value.memberPrincipalId) ||
       new Set(admitted).size !== admitted.length)) {
    throw new RegistrationError("registration-invalid");
  }
  let address: MachineRegistration["private"] = null;
  if (value.standing === "not-summoned") {
    if (value.private !== null || typeof value.epoch !== "number") throw new RegistrationError("registration-invalid");
  } else {
    if (!exactKeys(value.private, ["host", "adePort", "relayPort"]) ||
        !validPort(value.private.adePort) || !validPort(value.private.relayPort)) {
      throw new RegistrationError("registration-invalid");
    }
    const { host, adePort, relayPort } = value.private;
    if (typeof host !== "string" || isIP(host) !== 4 || !PRIVATE_NETWORKS.check(host)) {
      throw new RegistrationError("registration-host-not-private");
    }
    address = { host, adePort, relayPort };
  }
  return {
    version: value.version,
    machineName: value.machineName,
    organizationId: value.organizationId,
    memberPrincipalId: value.memberPrincipalId,
    ...(Array.isArray(admitted) && { admittedPrincipalIds: [...admitted].sort() }),
    epoch: value.epoch,
    standing: value.standing,
    private: address,
  };
}

export function admitsPrincipal(registration: MachineRegistration, principalId: string | undefined): boolean {
  return principalId !== undefined &&
    (registration.admittedPrincipalIds?.includes(principalId) ?? principalId === registration.memberPrincipalId);
}

export function samePrivateAddress(left: MachineRegistration["private"], right: MachineRegistration["private"]): boolean {
  return left?.host === right?.host && left?.adePort === right?.adePort && left?.relayPort === right?.relayPort;
}

function compareEpochs(next: MachineRegistration["epoch"], previous: MachineRegistration["epoch"]): number {
  if (next === previous) return 0;
  if (typeof next === "number") return typeof previous === "number" ? next - previous : 1;
  if (typeof previous === "number") return -1;
  const legacy = /^(.*?)(\d+)$/;
  const candidate = legacy.exec(next);
  const current = legacy.exec(previous);
  return candidate && current && candidate[1] === current[1] && BigInt(candidate[2]) > BigInt(current[2]) ? 1 : -1;
}

export class MachineRegistry {
  private readonly machines = new Map<string, { registration: MachineRegistration; removed: boolean }>();

  put(registration: MachineRegistration): void {
    const entry = this.machines.get(registration.machineName);
    if (entry) {
      const previous = entry.registration;
      if (previous.memberPrincipalId !== registration.memberPrincipalId || previous.organizationId !== registration.organizationId) {
        throw new RegistrationError("registration-reservation-changed");
      }
      const order = compareEpochs(registration.epoch, previous.epoch);
      if (order < 0 || (order === 0 && entry.removed)) throw new RegistrationError("registration-epoch-stale");
      if (order === 0) {
        const admitted = registration.admittedPrincipalIds ?? [registration.memberPrincipalId];
        const prior = previous.admittedPrincipalIds ?? [previous.memberPrincipalId];
        const admissionChanged = admitted.length !== prior.length || admitted.some(principal => !prior.includes(principal));
        const routeChanged = registration.standing !== previous.standing ||
          !samePrivateAddress(registration.private, previous.private);
        if (admissionChanged || (typeof registration.epoch === "number" && routeChanged)) {
          throw new RegistrationError("registration-epoch-conflict");
        }
      }
    }
    this.machines.set(registration.machineName, { registration, removed: false });
  }

  get(machineName: string): MachineRegistration | undefined {
    const entry = this.machines.get(machineName);
    return entry?.removed === false ? entry.registration : undefined;
  }

  delete(machineName: string): void {
    const entry = this.machines.get(machineName);
    if (entry) entry.removed = true;
  }

  list(): Array<Pick<MachineRegistration, "machineName" | "standing">> {
    return Array.from(this.machines.values()).flatMap(({ registration: { machineName, standing }, removed }) =>
      removed ? [] : [{ machineName, standing }]);
  }
}

async function readRegistration(req: IncomingMessage): Promise<MachineRegistration> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_REGISTRATION_BYTES) throw new RegistrationError("registration-invalid");
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RegistrationError("registration-invalid");
  }
  return parseRegistration(value);
}

export function createAdminServer(config: BrokerConfig, registry: MachineRegistry): Server {
  const expected = Buffer.from(`Bearer ${config.adminToken}`);
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const authorization = req.headersDistinct.authorization;
    const presented = Buffer.from(authorization?.[0] ?? "");
    if (authorization?.length !== 1 || presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      req.resume();
      res.writeHead(401).end();
      return;
    }
    const path = req.url ?? "";
    if (req.method === "GET" && path === REGISTRATION_PATH_PREFIX.slice(0, -1)) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(registry.list()));
      return;
    }
    const machineName = path.startsWith(REGISTRATION_PATH_PREFIX) ? path.slice(REGISTRATION_PATH_PREFIX.length) : "";
    if (!MACHINE_NAME_PATTERN.test(machineName) || (req.method !== "PUT" && req.method !== "DELETE")) {
      req.resume();
      res.writeHead(404).end();
      return;
    }
    try {
      if (req.method === "PUT") {
        const registration = await readRegistration(req);
        if (registration.machineName !== machineName) throw new RegistrationError("registration-name-mismatch");
        registry.put(registration);
      } else {
        req.resume();
        registry.delete(machineName);
      }
      res.writeHead(204).end();
    } catch (error) {
      req.resume();
      if (error instanceof RegistrationError) {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end(error.message);
      } else {
        res.writeHead(400).end();
      }
    }
  });
}
