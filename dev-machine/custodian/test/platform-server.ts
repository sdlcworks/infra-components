import assert from "node:assert/strict";
import { execFile as exec } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { promisify } from "node:util";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { TestContext } from "node:test";

export type Exchange = {
  method: string;
  path: string;
  body?: object;
  status?: number;
  response?: unknown;
  disconnect?: boolean;
};

export async function requestBody(request: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part);
  return parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) : undefined;
}

export async function fakePlatform(t: TestContext, exchanges: Array<Exchange | Exchange[]>): Promise<string> {
  const failures: unknown[] = [];
  const server = createServer(async (request, response) => {
    const expected = exchanges[0];
    const exchange = Array.isArray(expected)
      ? expected.find(entry => entry.method === request.method && entry.path === request.url)
      : expected;
    if (Array.isArray(expected) && exchange) {
      expected.splice(expected.indexOf(exchange), 1);
      if (expected.length === 0) exchanges.shift();
    } else if (!Array.isArray(expected)) {
      exchanges.shift();
    }
    try {
      assert.ok(exchange, "unexpected request " + request.url);
      assert.equal(request.method, exchange.method);
      assert.equal(request.url, exchange.path);
      assert.equal(request.headers["x-api-secret"], "operator-test");
      assert.equal(request.headers.authorization, undefined);
      assert.equal(request.headers.accept, "application/json");
      assert.equal(request.headers["content-type"], exchange.body ? "application/json" : undefined);
      assert.deepEqual(await requestBody(request), exchange.body);
      if (exchange.disconnect) {
        request.socket.destroy();
        return;
      }
      response.writeHead(exchange.status ?? 200, { "content-type": "application/json" });
      response.end(JSON.stringify(exchange.response));
    } catch (error) {
      failures.push(error);
      response.writeHead(500).end();
    }
  });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
    assert.deepEqual(failures, []);
    assert.deepEqual(exchanges, []);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return "http://127.0.0.1:" + address.port;
}

export function success(data: unknown) {
  return { message: "Success.", data };
}

export function rejection(kind: string) {
  return { message: "Private response detail", detail: { kind, data: { opaque: "private" } } };
}

const execFile = promisify(exec);

export async function publishedComposition(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "custodian-publication-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const certFile = join(directory, "cert.pem");
  const keyFile = join(directory, "key.pem");
  await execFile("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1", "-out", certFile, "-keyout", keyFile,
  ]);
  const cert = await readFile(certFile, "utf8");
  const trust = getCACertificates("default");
  setDefaultCACertificates([...trust, cert]);
  t.after(() => setDefaultCACertificates(trust));

  const meaning = JSON.stringify({ entry_locus: "default", closure_identity: "closure-1", output_schema: {} });
  await writeFile(join(directory, ".sdlc-task-meaning.json"), meaning);
  const { stdout: archive } = await execFile("tar", [
    "--create", "--file=-", "--format=ustar", "--directory", directory, ".sdlc-task-meaning.json",
  ], { encoding: "buffer" });
  const seen: unknown[] = [];
  const publication = createHttpsServer({ cert, key: await readFile(keyFile) }, (request, response) => {
    seen.push([request.method, request.url, request.headers.authorization, request.headers["x-api-secret"]]);
    response.end(archive);
  });
  t.after(async () => {
    publication.close();
    publication.closeAllConnections();
    await once(publication, "close");
  });
  publication.listen(0, "127.0.0.1");
  await once(publication, "listening");
  const address = publication.address();
  assert.ok(address && typeof address === "object");
  const uri = "https://127.0.0.1:" + address.port + "/artifact.tar";
  const packageName = "composition-package-t3-code";
  const digest = createHash("sha256").update(archive).digest("hex");
  return {
    designated: {
      package: packageName, version: "release-1",
      composition: { artifact_identity: "artifact-1", uri, archive_sha256: digest },
    },
    seen,
  };
}
