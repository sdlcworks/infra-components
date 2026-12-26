import { createHash } from "node:crypto";
import { taskProviderRefusal, type JSONValue, type TaskRealizationContext } from "@sdlcworks/components/task";
import { taskProgramDelivery } from "../../_task-providers/task-program";
import { e2bGuestCarriageProgram } from "./guest";
import type { E2bPort } from "./client";
import type { E2bAllocationState, E2bConfiguration, E2bCredentials, E2bRunState } from "./schemas";

export type E2bContext = TaskRealizationContext<E2bConfiguration, E2bCredentials, E2bAllocationState, E2bRunState>;

export const RESIDENT_SERVING_PORT = 6768;
export const PROVIDER_SERVING_SCHEME = "https";
export const PROVIDER_SERVING_PORT = 443;

export const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

export function canonical(value: unknown): string {
  const visit = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(visit);
    if (item !== null && typeof item === "object")
      return Object.fromEntries(Object.keys(item as object).sort().map((key) => [key, visit((item as Record<string, unknown>)[key])]));
    return item;
  };
  return JSON.stringify(visit(value));
}

export const quote = (value: string) => `'${value.split("'").join(`'"'"'`)}'`;

export function ordinaryInput(inputDocument: JSONValue, confidentialInputPaths: string[]): JSONValue {
  const ordinary = structuredClone(inputDocument);
  for (const pointer of confidentialInputPaths) {
    if (pointer === "") return {};
    if (!pointer.startsWith("/") || /~(?:[^01]|$)/.test(pointer))
      throw taskProviderRefusal("e2b-confidential-input-path-invalid", null);
    const parts = pointer.slice(1).split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
    const leaf = parts.pop()!;
    let target: JSONValue | undefined = ordinary;
    for (const part of parts) {
      if (typeof target !== "object" || target === null || !Object.hasOwn(target, part)) {
        target = undefined;
        break;
      }
      target = (target as Record<string, JSONValue>)[part];
    }
    if (typeof target === "object" && target !== null && Object.hasOwn(target, leaf)) {
      if (Array.isArray(target)) {
        if (/^(0|[1-9][0-9]*)$/.test(leaf)) target[Number(leaf)] = null;
      } else {
        delete target[leaf];
      }
    }
  }
  return ordinary;
}

export type E2bDelivery = { digest: string; files: Array<{ name: string; data: Uint8Array }> };

export async function buildDelivery(context: E2bContext, fetchContent: (uri: string) => Promise<Uint8Array>): Promise<E2bDelivery> {
  const configuration = context.configuration;
  const program = taskProgramDelivery(context.definition);
  const runner = context.runners.linuxAmd64;
  const runnerBytes = await fetchContent(runner.path);
  if (sha256(runnerBytes) !== runner.sha256) throw taskProviderRefusal("e2b-runner-digest-mismatch", null);
  const carriage = e2bGuestCarriageProgram();
  const document = new TextEncoder().encode(canonical({
    version: 1,
    runId: context.runId,
    archiveSha256: program.archiveSha256,
    runnerSha256: runner.sha256,
    tarPath: configuration.guest.tarPath,
    pathDirectories: configuration.guest.pathDirectories,
    commandPollMilliseconds: configuration.lifecycle.commandPollMilliseconds,
    frame: {
      version: 1,
      run_id: context.runId,
      content_root: `${configuration.carriage.root}/content`,
      tree_sha256: program.treeSha256,
      flake_selector: context.definition.entry.flakeSelector,
      system: "x86_64-linux",
      input_document: ordinaryInput(context.inputDocument, context.definition.meta.confidentialInputPaths),
      maximum_output_bytes: context.runners.maximumOutputBytes,
    },
  }));
  const files = [
    { name: "task.archive", data: program.archive },
    { name: "task-runner", data: runnerBytes },
    { name: "carriage.mjs", data: carriage },
    { name: "delivery.json", data: document },
  ];
  if (files.reduce((total, file) => total + file.data.byteLength, 0) > configuration.carriage.maximumDeliveryBytes)
    throw taskProviderRefusal("e2b-delivery-limit-exceeded", { maximumDeliveryBytes: configuration.carriage.maximumDeliveryBytes });
  return { digest: sha256(canonical(files.map(({ name, data }) => [name, sha256(data)]))), files };
}

async function run(port: E2bPort, sandboxId: string, command: string, refusal: string) {
  const result = await port.exec(sandboxId, command);
  if (result.exitCode !== 0) throw taskProviderRefusal(refusal, { exitCode: result.exitCode, stderr: result.stderr.slice(-2048) });
  return result.stdout;
}

export async function placeDelivery(port: E2bPort, context: E2bContext, sandboxId: string, delivery: E2bDelivery): Promise<void> {
  const root = context.configuration.carriage.root;
  const marker = `${root}/delivered`;
  const held = (await run(port, sandboxId, `cat ${quote(marker)} 2>/dev/null || true`, "e2b-delivery-read-failed")).trim();
  if (held === delivery.digest) return;
  if (held !== "") throw taskProviderRefusal("e2b-delivery-identity-conflict", { held, demanded: delivery.digest });
  const staging = `${root}/.staging-${delivery.digest}`;
  await port.write(sandboxId, delivery.files.map(({ name, data }) => ({ path: `${staging}/${name}`, data })));
  await run(port, sandboxId, [
    `chmod 0700 ${quote(root)} ${quote(`${staging}/task-runner`)}`,
    ...delivery.files.map(({ name }) => `mv -f ${quote(`${staging}/${name}`)} ${quote(`${root}/${name}`)}`),
    `rmdir ${quote(staging)}`,
    `printf %s ${quote(delivery.digest)} > ${quote(`${marker}.partial`)}`,
    `mv -f ${quote(`${marker}.partial`)} ${quote(marker)}`,
  ].join(" && "), "e2b-delivery-placement-failed");
}

export async function placeWorkingMaterials(port: E2bPort, context: E2bContext, sandboxId: string): Promise<string> {
  const materialsRoot = context.configuration.carriage.workingMaterialsRoot;
  const actDigest = sha256(context.actIdentity);
  const staging = `${materialsRoot}/.working-materials.${actDigest}`;
  const materials = new TextEncoder().encode(JSON.stringify({
    version: 1,
    actIdentity: context.actIdentity,
    cognitionFacet: context.cognitionFacet,
    machineSession: context.machineSession,
    servingCoordinate: {
      scheme: PROVIDER_SERVING_SCHEME,
      host: await port.host(sandboxId, RESIDENT_SERVING_PORT),
      port: PROVIDER_SERVING_PORT,
    },
  }));
  await run(port, sandboxId, `mkdir -p -m 0700 ${quote(materialsRoot)} && chmod 0700 ${quote(materialsRoot)}`, "e2b-working-materials-placement-failed");
  await port.write(sandboxId, [{ path: staging, data: materials }]);
  await run(port, sandboxId, [
    `chmod 0600 ${quote(staging)}`,
    `mv -f ${quote(staging)} ${quote(`${materialsRoot}/working-materials.json`)}`,
    `find ${quote(materialsRoot)} -maxdepth 1 -name '.working-materials.*' -delete`,
  ].join(" && "), "e2b-working-materials-placement-failed");
  return actDigest;
}

export async function startCarriage(port: E2bPort, context: E2bContext, sandboxId: string): Promise<void> {
  const { carriage, guest } = context.configuration;
  const root = carriage.root;
  const command = `exec ${quote(guest.nodePath)} ${quote(`${root}/carriage.mjs`)} ${quote(root)} >> ${quote(`${root}/carriage.log`)} 2>&1`;
  await run(port, sandboxId,
    `setsid -f flock -n ${quote(`${root}/carriage.lock`)} ${quote(guest.shellPath)} -c ${quote(command)} < /dev/null > /dev/null 2>&1`,
    "e2b-carriage-start-failed");
}

export async function readEnvironmentStatus(port: E2bPort, context: E2bContext, sandboxId: string) {
  const bytes = await port.read(sandboxId, `${context.configuration.carriage.root}/status.json`);
  if (bytes === null) return context.environmentStatus;
  let report: any;
  try {
    report = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw taskProviderRefusal("e2b-environment-status-malformed", null);
  }
  if (report?.runId !== context.runId) throw taskProviderRefusal("e2b-environment-status-identity-conflict", null);
  return {
    deliveryClaimed: report.deliveryClaimed ?? null,
    entryStarted: report.entryStarted ?? null,
    entryExited: report.entryExited ?? null,
    ...(report.emittedOutput ? { emittedOutput: report.emittedOutput } : {}),
    commandAcknowledgements: report.commandAcknowledgements ?? [],
  };
}

export async function placeCommand(
  port: E2bPort,
  context: E2bContext,
  sandboxId: string,
  command: { commandId: string; command: "cancel"; graceMilliseconds: number },
): Promise<number> {
  const commandRoot = `${context.configuration.carriage.root}/commands`;
  const listing = await run(port, sandboxId, `mkdir -p ${quote(commandRoot)} && ls -1 ${quote(commandRoot)}`, "e2b-command-listing-failed");
  const names = listing.split("\n").filter((name) => /^\d{20}\.json$/.test(name)).sort();
  for (const name of names) {
    const bytes = await port.read(sandboxId, `${commandRoot}/${name}`);
    if (bytes !== null && JSON.parse(new TextDecoder().decode(bytes)).commandId === command.commandId) return Number(name.slice(0, 20));
  }
  const sequence = names.length + 1;
  const target = `${commandRoot}/${String(sequence).padStart(20, "0")}.json`;
  await port.write(sandboxId, [{ path: `${target}.partial`, data: new TextEncoder().encode(JSON.stringify({ version: 1, ...command })) }]);
  await run(port, sandboxId, `test ! -e ${quote(target)} && mv ${quote(`${target}.partial`)} ${quote(target)}`, "e2b-command-slot-contended");
  return sequence;
}
