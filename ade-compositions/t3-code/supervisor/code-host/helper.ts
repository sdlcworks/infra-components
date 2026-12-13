import { readFileSync } from "node:fs";
import { join } from "node:path";
import { credentialPath, type CredentialRecord } from "./credentials.ts";

function refuse(reason: "connection-withdrawn" | "connection-expired" | "no-connection"): void {
  process.stderr.write(reason + "\n");
  process.stdout.write("quit=true\n\n");
}

function get(directory: string, principal: string): void {
  const request = new Map(readFileSync(0, "utf8").split("\n").flatMap(line => {
    const separator = line.indexOf("=");
    return separator < 1 ? [] : [[line.slice(0, separator), line.slice(separator + 1)] as const];
  }));
  if (request.get("protocol") !== "https" || request.get("host") !== "github.com") return;

  if (!principal) {
    refuse("no-connection");
    return;
  }
  let record: CredentialRecord;
  try {
    record = JSON.parse(readFileSync(credentialPath(directory, principal), "utf8"));
  } catch {
    refuse("no-connection");
    return;
  }
  if ("status" in record) {
    refuse(record.status === "withdrawn" ? "connection-withdrawn" : "connection-expired");
    return;
  }
  if (Date.parse(record.expires_at) <= Date.now()) {
    refuse("connection-expired");
    return;
  }
  const account = request.get("username");
  if (record.host === "github" && (account === undefined || account === record.account)) {
    process.stdout.write("username=" + record.account + "\npassword=" + record.token + "\n\n");
  }
}

function defaultPrincipal(directory: string): string {
  try {
    return readFileSync(join(directory, "default"), "utf8");
  } catch {
    return "";
  }
}

const [, , directory, operation] = process.argv;
if (operation === "get") get(directory, process.env.SDLC_CODE_HOST_PRINCIPAL ?? defaultPrincipal(directory));
