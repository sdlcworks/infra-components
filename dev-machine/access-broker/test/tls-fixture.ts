import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";

const PROVISION_SUBJECT = "/CN=provision.example.test";
const PROVISION_ALT_NAME = "subjectAltName=DNS:*.provision.example.test";

export async function provisionCertificate(t: TestContext): Promise<{ cert: string; key: string }> {
  const directory = await mkdtemp(join(tmpdir(), "machine-access-broker-tls-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyFile = join(directory, "key.pem");
  const certFile = join(directory, "cert.pem");
  await promisify(execFile)("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
    "-subj", PROVISION_SUBJECT, "-addext", PROVISION_ALT_NAME, "-keyout", keyFile, "-out", certFile,
  ]);
  return { cert: await readFile(certFile, "utf8"), key: await readFile(keyFile, "utf8") };
}
