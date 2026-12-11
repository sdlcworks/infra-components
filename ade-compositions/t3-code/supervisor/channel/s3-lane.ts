import { readFileSync } from "node:fs";
import type { SupervisorConfig } from "../config.ts";
import { isRecord, SUPERVISOR_LANES, SUPERVISOR_TESTIMONY_KEY } from "../protocol.ts";
import { commandDelivery, commandFiles, commandKey, commandPrefix, MAX_COMMAND_BYTES, pairingKey, type CommandDelivery, type SupervisorChannel } from "./lane.ts";
import { createS3Client, InstanceRoleCredentials, type CredentialSource } from "./s3-client.ts";

const LIST_MALFORMED = "supervisor-carriage-list-malformed";

const xmlText = (value: string): string => value.replace(/&(lt|gt|quot|apos|amp);/g, (_, name: string) =>
  ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name] ?? "");

export function createS3Channel(
  config: Pick<SupervisorConfig, "deliveryPath">, region: string,
  request: typeof fetch = fetch, credentials: CredentialSource = new InstanceRoleCredentials(request),
): SupervisorChannel {
  const delivery: unknown = JSON.parse(readFileSync(config.deliveryPath, "utf8"));
  const carriage = isRecord(delivery) ? delivery.carriage : undefined;
  if (!isRecord(carriage) || typeof carriage.bucket !== "string" || !carriage.bucket ||
      typeof carriage.runPrefix !== "string" || !carriage.runPrefix || carriage.runPrefix.endsWith("/")) {
    throw new Error("supervisor-carriage-malformed");
  }
  const { bucket, runPrefix } = carriage;
  const key = (suffix: string): string => runPrefix + "/" + suffix;
  const s3 = createS3Client({ bucket, region, fetch: request, credentials });
  const call = async <T>(operation: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    try {
      return await run(AbortSignal.timeout(15_000));
    } catch (error) {
      if (error instanceof Error && error.message === LIST_MALFORMED) throw error;
      throw new Error("supervisor-carriage-" + operation + "-failed");
    }
  };

  const list = (prefix: string, startAfter: string): Promise<string[]> => call("list-objects-v2", async signal => {
    const keys: string[] = [];
    let continuation: string | undefined;
    do {
      const response = await s3({ method: "GET", query: [
        ["list-type", "2"], ["encoding-type", "url"], ["prefix", prefix], ["start-after", startAfter],
        ...(continuation === undefined ? [] : [["continuation-token", continuation] as [string, string]]),
      ] }, signal);
      const listing = await response.text();
      if (!/<ListBucketResult[\s>]/.test(listing)) throw new Error(LIST_MALFORMED);
      for (const [, contents] of listing.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const encoded = /<Key>([^<]*)<\/Key>/.exec(contents)?.[1];
        if (encoded === undefined) continue;
        try {
          keys.push(decodeURIComponent(xmlText(encoded).replace(/\+/g, " ")));
        } catch {
          throw new Error(LIST_MALFORMED);
        }
      }
      continuation = /<IsTruncated>true<\/IsTruncated>/.test(listing)
        ? xmlText(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(listing)?.[1] ?? "") : undefined;
      if (continuation === "") throw new Error(LIST_MALFORMED);
    } while (continuation !== undefined);
    return keys;
  });

  const get = (objectKey: string): Promise<string> => call("get-object", async signal => {
    const response = await s3({ method: "GET", key: objectKey }, signal);
    if (Number(response.headers.get("content-length")) > MAX_COMMAND_BYTES) {
      await response.body?.cancel();
      return "";
    }
    const body = Buffer.from(await response.arrayBuffer());
    return body.length <= MAX_COMMAND_BYTES ? body.toString("utf8") : "";
  });

  const put = (suffix: string, body: string | Uint8Array, headers: Record<string, string> = {}): Promise<void> =>
    call("put-object", async signal => {
      const response = await s3({ method: "PUT", key: key(suffix), headers, body: typeof body === "string" ? Buffer.from(body) : body }, signal);
      await response.body?.cancel();
    });

  return {
    async readCommands(afterSequence) {
      const listings = [];
      for (const lane of SUPERVISOR_LANES) {
        const prefix = key(commandPrefix(lane));
        const names = (await list(prefix, key(commandKey(lane, afterSequence[lane]))))
          .flatMap(name => name.startsWith(prefix) ? [name.slice(prefix.length)] : []);
        listings.push({ lane, prefix, files: commandFiles(names, afterSequence[lane]) });
      }
      const commands: CommandDelivery[] = [];
      for (const { lane, prefix, files } of listings) {
        for (const { name, sequence } of files) {
          commands.push(commandDelivery(await get(prefix + name), lane, sequence));
        }
      }
      return commands;
    },
    writeTestimony: testimony => put(SUPERVISOR_TESTIMONY_KEY, JSON.stringify(testimony)),
    writePairingObject: async (commandId, body) => put(pairingKey(commandId), body, { "if-none-match": "*" }),
  };
}
