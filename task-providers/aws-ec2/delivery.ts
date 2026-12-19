import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  taskProviderRefusal,
  type JSONValue,
  type TaskCognitionFacet,
  type TaskDefinitionRuntime,
  type TaskMachineSession,
} from "@sdlcworks/components/task";
import {
  associationMetadata,
  awsDeliveryDocument,
  classifyAwsError,
  sha256,
  type AwsObjectAssociation,
  type AwsObjectLocation,
  type S3Sender,
} from "./aws-common";

const WORKING_MATERIALS = "working-materials/";

export async function putWorkingMaterials(
  s3: S3Sender,
  location: AwsObjectLocation,
  association: AwsObjectAssociation,
  act: { actIdentity: string; cognitionFacet: TaskCognitionFacet | null; machineSession: TaskMachineSession | null },
): Promise<void> {
  const own = `${location.runPrefix}/${WORKING_MATERIALS}${sha256(act.actIdentity)}.json`;
  const materials = new TextEncoder().encode(JSON.stringify({ version: 1, actIdentity: act.actIdentity, cognitionFacet: act.cognitionFacet, machineSession: act.machineSession }));
  if (materials.byteLength > location.maximumObjectBytes)
    throw taskProviderRefusal("aws-object-too-large", { bytes: materials.byteLength, maximumObjectBytes: location.maximumObjectBytes });
  try {
    await s3.send(new PutObjectCommand({ Bucket: location.bucket, Key: own, Body: materials, Metadata: associationMetadata(association) }));
  } catch (error) {
    throw classifyAwsError("PutObject", "mutation", error);
  }
  await sweepWorkingMaterials(s3, location, own);
}

export async function sweepWorkingMaterials(
  s3: S3Sender,
  location: Pick<AwsObjectLocation, "bucket" | "runPrefix">,
  keep: string | null = null,
): Promise<void> {
  const prefix = `${location.runPrefix}/${WORKING_MATERIALS}`;
  let token: string | undefined;
  do {
    let listed: any;
    try {
      listed = await s3.send(new ListObjectsV2Command({ Bucket: location.bucket, Prefix: prefix, ContinuationToken: token }));
    } catch (error) {
      throw classifyAwsError("ListObjectsV2", "read", error);
    }
    for (const { Key } of listed.Contents ?? []) {
      if (!Key || Key === keep) continue;
      try {
        await s3.send(new DeleteObjectCommand({ Bucket: location.bucket, Key }));
      } catch (error) {
        throw classifyAwsError("DeleteObject", "mutation", error);
      }
    }
    token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
  } while (token);
}

export function packageEc2Program(program: TaskDefinitionRuntime["program"], maximumObjectBytes: number) {
  const files = new Map<string, string>([
    ["flake.nix", program.flakeNix],
    ["flake.lock", program.flakeLock],
  ]);
  const directories = new Set<string>();
  for (const { path, content } of program.entryFiles) {
    const parts = path.split("/");
    if (parts.some((part) => part === "" || part === "." || part === "..") ||
        path.includes("\0") || files.has(path) || path === ".sdlc/task-content-manifest.json")
      throw taskProviderRefusal("ec2-program-path-invalid", null);
    files.set(path, content);
    for (let count = 1; count < parts.length; count += 1)
      directories.add(parts.slice(0, count).join("/"));
  }
  for (const directory of directories)
    if (files.has(directory)) throw taskProviderRefusal("ec2-program-path-invalid", null);

  const root = mkdtempSync(join(tmpdir(), "sdlc-ec2-program-"));
  try {
    const entries = Array.from(directories, (path) => ({
      path, type: "directory", mode: 0o755, content_sha256: null as string | null, link_target: null,
    }));
    for (const [path, content] of files) {
      const target = join(root, path);
      const mode = content.startsWith("#!") ? 0o755 : 0o644;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
      chmodSync(target, mode);
      entries.push({ path, type: "file", mode, content_sha256: sha256(content), link_target: null });
    }
    entries.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
    const manifest = JSON.stringify({ version: 1, entries }).replace(/[<>&\u2028\u2029]/gu, (character) =>
      "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
    const result = spawnSync("tar", [
      "--create", "--gzip", "--file=-", "--directory", root, "--sort=name",
      "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "--mode=u+rwX,go+rX,go-w", ".",
    ], { maxBuffer: maximumObjectBytes + 65_536 });
    const bufferExceeded = result.error && "code" in result.error && result.error.code === "ENOBUFS";
    if (bufferExceeded || result.stdout?.byteLength > maximumObjectBytes)
      throw taskProviderRefusal("aws-object-too-large", null);
    if (result.status !== 0)
      throw taskProviderRefusal("ec2-program-archive-failed", null);
    const archive = result.stdout;
    return { archive, archiveSha256: sha256(archive), treeSha256: sha256(manifest) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function ordinaryEc2Input(inputDocument: JSONValue, confidentialInputPaths: string[]): JSONValue {
  const ordinary = structuredClone(inputDocument);
  for (const pointer of confidentialInputPaths) {
    if (pointer === "") return {};
    if (!pointer.startsWith("/") || /~(?:[^01]|$)/.test(pointer))
      throw taskProviderRefusal("ec2-confidential-input-path-invalid", null);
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

export function ec2DeliveryDocument(
  runId: string,
  content: { archiveSha256: string; treeSha256: string; entry: string },
  inputDocument: JSONValue,
  runnerSha256: string,
  bucket: string,
  runPrefix: string,
  association: AwsObjectAssociation,
  maximumOutputBytes: number,
) {
  return awsDeliveryDocument(runId, content, inputDocument, runnerSha256, bucket, runPrefix, association, maximumOutputBytes);
}
