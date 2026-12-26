import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { claimDependencies, fixtureSecretKey, launchContext, type KubernetesClaimApi } from "./claims";
import { createKubernetesFixture, type KubernetesFixture } from "./fixture";
import { carriageManifestFile, carriageModuleFile } from "./layout";
import { createLaunch, createObserve } from "./lifecycle";
import { runnerCancelLine } from "./runner-protocol";
import type { CarriageManifest } from "./delivery";
import type { KubernetesContext } from "./index";

const conformanceStorePath = "/nix/store/00000000000000000000000000000000-conformance";
const attach = "http://127.0.0.1:7777/";
const carriageDeadlineMilliseconds = 90_000;
const observePollMilliseconds = 500;
const deliveryRefused = 70;
const fixtureToken = "fixture-token";

const expect = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
const decoded = (value: string) => Buffer.from(value, "base64");

function prepareFakeNix(): string {
  const bin = mkdtempSync(join(tmpdir(), "sdlc-fake-nix-"));
  writeFileSync(join(bin, "nix"), `#!/bin/sh\nprintf %s ${conformanceStorePath}/boot.sh\n`, { mode: 0o755 });
  writeFileSync(join(bin, "nix-store"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  mkdirSync(conformanceStorePath, { recursive: true });
  writeFileSync(join(conformanceStorePath, "boot.sh"), `#!/bin/sh\ntrap 'exit 0' TERM\nprintf '%s' '{"attach":"${attach}"}' > "$SDLC_TASK_OUTPUT_PATH.tmp"\n/bin/mv "$SDLC_TASK_OUTPUT_PATH.tmp" "$SDLC_TASK_OUTPUT_PATH"\nwhile :; do /bin/sleep 1; done\n`);
  chmodSync(join(conformanceStorePath, "boot.sh"), 0o755);
  return bin;
}

async function prepareRun(fixture: KubernetesFixture, runId: string, runnerPath: string, corruptRunner: boolean) {
  const launchedContext = await launchContext(fixture, runId, { runnerPath });
  const account = await createLaunch(claimDependencies())(launchedContext);
  expect(account.outcome.kind === "witnessed", `launch:${JSON.stringify(account.outcome)}`);
  const state = account.runState!;
  const reservedRoot = mkdtempSync(join(tmpdir(), "sdlc-reserved-")); const workspace = mkdtempSync(join(tmpdir(), "sdlc-workspace-"));
  for (const directory of ["carriage", "identity", "scratch"]) mkdirSync(join(reservedRoot, directory));
  const carriage = fixture.store.get(fixtureSecretKey(state.carriageSecret.name));
  const manifest = JSON.parse(decoded(carriage.data[carriageManifestFile]).toString("utf8")) as CarriageManifest;
  const rewritten: CarriageManifest = { ...manifest, apiUrl: fixture.serverUrl, workspaceRoot: workspace, delivery: { ...manifest.delivery, content_root: workspace } };
  writeFileSync(join(reservedRoot, "carriage", carriageModuleFile), decoded(carriage.data[carriageModuleFile]));
  writeFileSync(join(reservedRoot, "carriage", carriageManifestFile), JSON.stringify(rewritten));
  state.deliverySecrets.forEach((item, index) => { mkdirSync(join(reservedRoot, "delivery", String(index)), { recursive: true }); writeFileSync(join(reservedRoot, "delivery", String(index), "payload"), decoded(fixture.store.get(fixtureSecretKey(item.name)).data.payload)); });
  if (corruptRunner) { const payload = join(reservedRoot, "delivery", String(manifest.blobs.find((blob) => blob.name === "runner")!.mounts[0]), "payload"); const bytes = readFileSync(payload); bytes[0] = bytes[0]! ^ 0xff; writeFileSync(payload, bytes); }
  writeFileSync(join(reservedRoot, "identity", "token"), fixtureToken);
  writeFileSync(join(reservedRoot, "identity", "ca.crt"), fixture.certificateAuthorityPem);
  const context: KubernetesContext = { ...launchedContext, actIdentity: `${runId}-observe`, runState: state, environmentStatus: account.environmentStatus };
  return { context, reservedRoot, workspace };
}

function startCarriage(reservedRoot: string, fakeNix: string): { child: ChildProcess; exited: Promise<number | null> } {
  const child = spawn("node", [join(reservedRoot, "carriage", carriageModuleFile), reservedRoot], { env: { ...process.env, PATH: `${fakeNix}:${process.env.PATH ?? ""}` }, stdio: ["ignore", "inherit", "inherit"] });
  const exited = new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("carriage-deadline-exceeded")); }, carriageDeadlineMilliseconds);
    child.on("exit", (code) => { clearTimeout(timer); resolve(code); });
  });
  return { child, exited };
}

function tree(root: string): string[] {
  const paths: string[] = [];
  const walk = (directory: string) => { for (const name of readdirSync(directory)) { const path = join(directory, name); paths.push(relative(root, path)); if (statSync(path).isDirectory()) walk(path); } };
  walk(root);
  return paths.sort();
}

export function registerCarriageClaims(api: KubernetesClaimApi): void {
  api.test("carriage conforms to the task runner protocol", "carriage", async () => {
    const runnerPath = process.env.SDLC_TEST_RUNNER;
    if (!runnerPath || !existsSync(runnerPath) || process.getuid?.() !== 0) throw new Error("carriage-conformance-prerequisite-missing");
    const fakeNix = prepareFakeNix();
    const fixture = await createKubernetesFixture();
    try {
      const run = await prepareRun(fixture, "run-carriage", runnerPath, false);
      const carriage = startCarriage(run.reservedRoot, fakeNix);
      let context = run.context;
      const observe = async () => {
        const account = await createObserve(claimDependencies())(context);
        expect(account.outcome.kind === "witnessed", `observe:${JSON.stringify(account.outcome)}`);
        context = { ...context, runState: account.runState, environmentStatus: account.environmentStatus };
        return account.environmentStatus;
      };
      const deadline = Date.now() + carriageDeadlineMilliseconds;
      while ((await observe()).emittedOutput?.document === undefined || ((context.environmentStatus.emittedOutput!.document as any)?.attach !== attach)) {
        expect(carriage.child.exitCode === null, `carriage-exited-early:${carriage.child.exitCode}`);
        expect(Date.now() < deadline, "emitted-output-deadline-exceeded");
        await new Promise((resolve) => setTimeout(resolve, observePollMilliseconds));
      }
      fixture.store.get(fixtureSecretKey(context.runState!.commandSecret.name)).data.payload = Buffer.from(runnerCancelLine("run-carriage", 1, 1000)).toString("base64");
      const code = await carriage.exited;
      expect(code === 0, `carriage-exit:${code}`);
      const status = await observe();
      expect(status.deliveryClaimed && status.entryStarted, `status:${JSON.stringify(status)}`);
      expect(status.entryExited?.exitEvidence.kind === "code" && status.entryExited.exitEvidence.code === 0, `exit:${JSON.stringify(status.entryExited)}`);
      expect(status.entryExited?.output.kind === "document" && (status.entryExited.output.document as any)?.attach === attach, `output:${JSON.stringify(status.entryExited)}`);
      const contents = tree(run.workspace);
      expect(JSON.stringify(contents) === JSON.stringify([".sdlc", ".sdlc/task-content-manifest.json", "flake.lock", "flake.nix", "scenario.sh"]), `workspace:${JSON.stringify(contents)}`);

      const refused = await prepareRun(fixture, "run-carriage-corrupt", runnerPath, true);
      const corrupt = startCarriage(refused.reservedRoot, fakeNix);
      expect(await corrupt.exited === deliveryRefused, "corrupt-delivery-not-refused");
      for (const item of refused.context.runState!.statusSecrets) expect(fixture.store.get(fixtureSecretKey(item.name)).data.payload === "", `status-written:${item.name}`);
    } finally { await fixture.close(); }
  });
}
