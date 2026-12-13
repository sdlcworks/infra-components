import { createRequire } from "node:module";
import type { GetObjectCommandOutput, S3Client as Client } from "@aws-sdk/client-s3";
import { commandKey, commandPrefix, pairingKey } from "../../../../ade-compositions/t3-code/supervisor/channel/lane.ts";
import {
  isRecord, parseCommand, parseTestimony, SUPERVISOR_TESTIMONY_KEY, type Command, type SupervisorTestimony,
} from "../../../../ade-compositions/t3-code/supervisor/protocol.ts";
import type { LaneAddress } from "../model.ts";
import type { LaneClient } from "../ports.ts";

const require = createRequire(new URL("../../../../.js/package.json", import.meta.url));

export type S3Sender = Pick<Client, "send">;
const LANE = "custodian";
const WRITE_ATTEMPTS = 8;

function objectKey(address: LaneAddress, suffix: string): string {
  return address.runPrefix + "/" + suffix;
}

export class S3LaneClient implements LaneClient {
  private readonly sdk: typeof import("@aws-sdk/client-s3");
  private readonly s3: S3Sender;
  private readonly report: (event: string) => void;

  constructor(s3?: S3Sender, report: (event: string) => void = () => {}) {
    this.sdk = require("@aws-sdk/client-s3");
    this.s3 = s3 ?? new this.sdk.S3Client({ requestHandler: { connectionTimeout: 10_000, requestTimeout: 60_000 } });
    this.report = report;
  }

  private async get(address: LaneAddress, suffix: string): Promise<GetObjectCommandOutput | null> {
    try {
      return await this.s3.send(new this.sdk.GetObjectCommand({ Bucket: address.bucket, Key: objectKey(address, suffix) }));
    } catch (error) {
      if (isRecord(error) && (error.name === "NoSuchKey" || error.name === "NotFound")) return null;
      throw error;
    }
  }

  async readTestimony(address: LaneAddress): Promise<SupervisorTestimony | null> {
    const response = await this.get(address, SUPERVISOR_TESTIMONY_KEY);
    if (!response) return null;
    const body = await response.Body?.transformToString();
    try {
      return parseTestimony(JSON.parse(body ?? ""));
    } catch {
      this.report("custodian-testimony-invalid");
      return null;
    }
  }

  async sendCommand(address: LaneAddress, command: Command): Promise<void> {
    const body = JSON.stringify(parseCommand(command));
    const prefix = objectKey(address, commandPrefix(LANE));
    let sequence = 1;
    let cursor: string | undefined;
    do {
      const page = await this.s3.send(new this.sdk.ListObjectsV2Command({
        Bucket: address.bucket, Prefix: prefix, ContinuationToken: cursor,
      }));
      sequence += page.KeyCount ?? page.Contents?.length ?? 0;
      if (page.IsTruncated && (!page.NextContinuationToken || page.NextContinuationToken === cursor)) {
        throw new Error("custodian-lane-list-incomplete");
      }
      cursor = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (cursor);
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++, sequence++) {
      try {
        await this.s3.send(new this.sdk.PutObjectCommand({
          Bucket: address.bucket,
          Key: objectKey(address, commandKey(LANE, sequence)),
          Body: body,
          ContentType: "application/json",
          IfNoneMatch: "*",
        }));
        return;
      } catch (error) {
        if (!isRecord(error) || (error.name !== "PreconditionFailed" && error.name !== "ConditionalRequestConflict")) throw error;
      }
    }
    throw new Error("custodian-lane-sequence-conflict");
  }

  async takePairing(address: LaneAddress, commandId: string): Promise<Uint8Array | null> {
    const suffix = pairingKey(commandId);
    const response = await this.get(address, suffix);
    if (!response) return null;
    const bytes = await response.Body?.transformToByteArray() ?? new Uint8Array();
    try {
      await this.s3.send(new this.sdk.DeleteObjectCommand({
        Bucket: address.bucket, Key: objectKey(address, suffix), IfMatch: response.ETag,
      }));
      return bytes;
    } catch (error) {
      bytes.fill(0);
      throw error;
    }
  }
}
