import { MACHINE_NAME_PATTERN, REGISTRATION_PATH_PREFIX } from "../../../access-broker/src/constants.ts";
import { parseRegistration, type MachineRegistration } from "../../../access-broker/src/machines.ts";
import type { BrokerRegistrar } from "../ports.ts";

export class BrokerHttpRegistrar implements BrokerRegistrar {
  private readonly origin: string;
  private readonly authorization: string;
  private readonly request: typeof fetch;

  constructor(adminUrl: string, adminToken: string, request: typeof fetch = fetch) {
    const url = new URL(adminUrl);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) {
      throw new Error("custodian-broker-admin-url-invalid");
    }
    if (!adminToken || /\s/.test(adminToken)) throw new Error("custodian-broker-admin-token-invalid");
    this.origin = url.origin;
    this.authorization = "Bearer " + adminToken;
    this.request = request;
  }

  async put(registration: MachineRegistration): Promise<void> {
    const body = parseRegistration(registration);
    await this.send("PUT", body.machineName, JSON.stringify(body));
  }

  async remove(machineName: string): Promise<void> {
    if (!MACHINE_NAME_PATTERN.test(machineName)) throw new Error("custodian-broker-machine-name-invalid");
    await this.send("DELETE", machineName);
  }

  private async send(method: "PUT" | "DELETE", machineName: string, body?: string): Promise<void> {
    const headers = new Headers({ authorization: this.authorization });
    if (body !== undefined) headers.set("content-type", "application/json");
    const response = await this.request(this.origin + REGISTRATION_PATH_PREFIX + machineName, {
      method, headers, body, redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error("custodian-broker-registration-failed:" + response.status);
  }
}
