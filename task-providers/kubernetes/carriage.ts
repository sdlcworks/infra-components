const program = String.raw`
import { readFileSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import https from "node:https";

const deliveryRefused = 70;
const requestTimeoutMilliseconds = 10000;
const finalFlushAttempts = 5;
const root = process.argv[2];
const manifest = JSON.parse(readFileSync(join(root, "carriage", "manifest.json"), "utf8"));
const diagnose = (message) => process.stderr.write("kubernetes-carriage: " + message + "\n");
const refuse = (message) => { diagnose(message); process.exit(deliveryRefused); };

const blobs = {};
for (const blob of manifest.blobs) {
  const bytes = Buffer.concat(blob.mounts.map((index) => readFileSync(join(root, "delivery", String(index), "payload"))));
  if (bytes.length !== blob.length || createHash("sha256").update(bytes).digest("hex") !== blob.sha256) refuse("delivery blob " + blob.name + " does not verify");
  blobs[blob.name] = bytes;
}

const scratch = join(root, "scratch");
const archive = join(scratch, "task.tar.gz");
writeFileSync(archive, blobs["task-archive"]);
const tar = (args) => { const result = spawnSync(manifest.tarPath, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }); if (result.status !== 0) refuse("tar " + args[0] + " failed: " + (result.stderr || result.error)); return result.stdout.split("\n").filter(Boolean); };
const members = tar(["-tzf", archive]);
const listing = tar(["-tzvf", archive]);
if (members.length !== listing.length) refuse("archive listing is inconsistent");
const seen = new Set();
members.forEach((member, index) => {
  const name = member.replace(/\/+$/, "");
  const type = listing[index][0];
  if (name.startsWith("/") || name.split("/").includes("..") || (type !== "-" && type !== "d") || seen.has(name)) refuse("archive member refused: " + member);
  seen.add(name);
});
tar(["-xzf", archive, "-C", manifest.workspaceRoot, "--no-same-owner"]);

const runnerPath = join(scratch, "sdlc-task-runner");
writeFileSync(runnerPath, blobs.runner, { mode: 0o700 });

const apiUrl = new URL(manifest.apiUrl);
const secretPath = (name) => "/api/v1/namespaces/" + encodeURIComponent(manifest.namespace) + "/secrets/" + encodeURIComponent(name);
const api = (method, path, body) => new Promise((resolve, reject) => {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = { accept: "application/json", authorization: "Bearer " + readFileSync(join(root, "identity", "token"), "utf8").trim() };
  if (payload) { headers["content-type"] = "application/merge-patch+json"; headers["content-length"] = String(payload.length); }
  const request = https.request({ hostname: apiUrl.hostname, port: apiUrl.port || 443, path, method, ca: readFileSync(join(root, "identity", "ca.crt")), headers, timeout: requestTimeoutMilliseconds }, (response) => {
    const chunks = [];
    response.on("data", (chunk) => chunks.push(chunk));
    response.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (response.statusCode < 200 || response.statusCode >= 300) return reject(new Error(method + " " + path + " answered " + response.statusCode));
      try { resolve(JSON.parse(text)); } catch (error) { reject(error); }
    });
  });
  request.on("timeout", () => request.destroy(new Error(method + " " + path + " timed out")));
  request.on("error", reject);
  if (payload) request.write(payload);
  request.end();
});

const child = spawn(runnerPath, ["run"], { env: process.env, stdio: ["pipe", "pipe", "inherit"] });
child.stdin.on("error", (error) => diagnose("runner stdin: " + error.message));
child.stdin.write(JSON.stringify(manifest.delivery) + "\n");

const capacity = manifest.statusSecrets.length * manifest.statusChunkBytes;
const written = manifest.statusSecrets.map(() => "");
let log = Buffer.alloc(0);
let exhausted = false;
const flush = async () => {
  const snapshot = log;
  for (let index = 0; index < manifest.statusSecrets.length; index++) {
    const chunk = snapshot.subarray(index * manifest.statusChunkBytes, (index + 1) * manifest.statusChunkBytes).toString("base64");
    if (chunk === written[index]) continue;
    await api("PATCH", secretPath(manifest.statusSecrets[index]), { data: { payload: chunk } });
    written[index] = chunk;
  }
};
let flushing = Promise.resolve();
const scheduleFlush = () => { flushing = flushing.then(flush).catch((error) => diagnose("status flush: " + error.message)); return flushing; };
const pending = () => manifest.statusSecrets.some((_, index) => log.subarray(index * manifest.statusChunkBytes, (index + 1) * manifest.statusChunkBytes).toString("base64") !== written[index]);

child.stdout.on("data", (chunk) => {
  if (exhausted) return;
  if (log.length + chunk.length > capacity) { exhausted = true; diagnose("status capacity exhausted; later runner frames are not relayed"); return; }
  log = Buffer.concat([log, chunk]);
  if (chunk.includes(10)) scheduleFlush();
});

let forwarded = 0;
let polling = false;
let runnerOpen = true;
const poll = setInterval(async () => {
  if (polling || !runnerOpen) return;
  polling = true;
  try {
    const secret = await api("GET", secretPath(manifest.commandSecret));
    const payload = Buffer.from((secret.data && secret.data.payload) || "", "base64").toString("utf8");
    for (const line of payload.split("\n").filter(Boolean)) {
      const command = JSON.parse(line);
      if (command.sequence > forwarded && runnerOpen) { child.stdin.write(line + "\n"); forwarded = command.sequence; }
    }
  } catch (error) { diagnose("command poll: " + error.message); }
  finally { polling = false; }
}, manifest.commandPollMilliseconds);

process.on("SIGTERM", () => { scheduleFlush(); });

child.on("close", async (code) => {
  runnerOpen = false;
  clearInterval(poll);
  for (let attempt = 0; attempt < finalFlushAttempts; attempt++) {
    await scheduleFlush();
    if (!pending()) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  process.exit(code === null ? 1 : code);
});
`;

export function carriageSource(): string {
  return program;
}
