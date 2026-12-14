import { createHash } from "node:crypto";
import { MACHINE_NAME_PREFIX, RESERVATION_KEY_PREFIX } from "./constants.ts";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export function sha256hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function machineKey(organizationId: string, devEnvironment: string): string {
  return sha256hex(["dev-machine", organizationId, devEnvironment].join("\0"));
}

export function machineReservation(organizationId: string, devEnvironment: string): string {
  return ["machine", organizationId, devEnvironment].join(":");
}

export function reservationKey(key: string, spanIndex: number): string {
  return RESERVATION_KEY_PREFIX + key + ":" + spanIndex;
}

export function machineName(key: string): string {
  const digest = createHash("sha256").update("machine-name\0" + key).digest();
  let encoded = MACHINE_NAME_PREFIX;
  let bits = 0;
  let remaining = 0;
  for (const byte of digest) {
    bits = (bits << 8) | byte;
    remaining += 8;
    while (remaining >= 5) {
      remaining -= 5;
      encoded += BASE32[(bits >>> remaining) & 31];
      if (encoded.length === 20) return encoded;
    }
  }
  return encoded;
}
