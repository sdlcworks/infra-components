// sdlc:claim rel:dev-environment-offering-set
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStateStore } from "../src/adapters/file-state.ts";
import { converge } from "../src/converge.ts";
import { REGISTRATION_RETAIN_SECONDS } from "../src/constants.ts";
import { fakes, key, listen, now, span, world } from "./fakes.ts";
import { test } from "node:test";
import { PlatformHttp } from "../src/adapters/platform-http.ts";
import { OfferingCustodians, OfferingRoster, discoverOfferings, offeringDirectory } from "../src/discovery.ts";
import { fakePlatform, rejection, success } from "./platform-server.ts";

const path = "/dev-environment/offerings?limit=100";
const alpha = { organizationId: "org", componentName: "dev-alpha", projectId: "alpha", projectName: "A" };
const beta = { ...alpha, componentName: "dev-beta", projectId: "beta", projectName: "B" };
const wire = (s: typeof alpha) => ({
  organization_id: s.organizationId, component_name: s.componentName, project_id: s.projectId, project_name: s.projectName,
});
const get = (url: string, offerings: unknown[], cursor?: string) => ({
  method: "GET", path: url, response: success({ offerings, next_cursor: cursor }),
});

test("discovery consumes every page, including an empty complete census", async t => {
  const http = new PlatformHttp(await fakePlatform(t, [
    get(path, [wire(alpha)], "a/b"), get(path + "&after=a%2Fb", [wire(beta)]), get(path, []),
  ]), "operator-test");
  assert.deepEqual(await discoverOfferings(http), [alpha, beta]);
  assert.deepEqual(await discoverOfferings(http), []);
});

test("incomplete discovery keeps the previous complete set and rejects malformed or repeated pages", async t => {
  const http = new PlatformHttp(await fakePlatform(t, [
    get(path, [wire(alpha)], "next"), { method: "GET", path: path + "&after=next", status: 403, response: rejection("denied") },
    get(path, [wire(alpha)], "next"), get(path + "&after=next", [wire(beta)], "next"),
    get(path, [{ organization_id: "org" }]),
  ]), "operator-test");
  const seen: string[] = [];
  const scopes = new OfferingCustodians(s => async () => { seen.push(s.projectId); }, () => {});
  scopes.replace([beta]);
  for (let i = 0; i < 3; i++) await assert.rejects(async () => scopes.replace(await discoverOfferings(http)));
  scopes.schedule();
  await scopes.settled();
  assert.deepEqual(seen, ["beta"]);
});

test("a failed or busy offering cannot duplicate its tick or block other scopes", async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const attempts: string[] = [];
  const reports: string[] = [];
  const scopes = new OfferingCustodians(s => async () => {
    attempts.push(s.projectId);
    if (s.projectId === alpha.projectId) { await hold; throw new Error("offline"); }
  }, e => reports.push(e));
  scopes.replace([alpha, beta]);
  scopes.schedule();
  scopes.schedule();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(attempts, ["alpha", "beta"]);
  scopes.schedule();
  release();
  await scopes.settled();
  assert.deepEqual(attempts, ["alpha", "beta", "beta"]);
  assert.ok(reports.some(e => e.startsWith("custodian-offering-retry:")));
});

test("legacy and discovered scopes keep stable isolated state and a single owner for the legacy project", async () => {
  const legacy = { ...alpha, componentName: "dev-machine" };
  const root = "/var/lib/custodian";
  assert.equal(offeringDirectory(root, legacy, legacy), root);
  assert.notEqual(offeringDirectory(root, beta, legacy), root);
  assert.notEqual(offeringDirectory(root, alpha), offeringDirectory(root, beta));
  assert.equal(offeringDirectory(root, beta), offeringDirectory(root, { ...beta, projectName: "new" }));
  const seen: string[] = [];
  const fleet = new OfferingCustodians(s => async () => { seen.push(s.componentName); }, () => {}, legacy);
  fleet.replace([alpha, beta]);
  fleet.schedule();
  await fleet.settled();
  assert.deepEqual(seen.sort(), ["dev-beta", "dev-machine"]);
  seen.length = 0;
  fleet.replace([]);
  fleet.schedule();
  await fleet.settled();
  assert.deepEqual(seen, ["dev-machine"]);
});

test("an omitted retired project survives restart until its broker registration is removed", async t => {
  const dir = await mkdtemp(join(tmpdir(), "custodian-roster-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = new FileStateStore(offeringDirectory(dir, alpha));
  const view = world({}, { spans: [span("terminal")], lastAddress: listen });
  const fixture = fakes(view);
  fixture.ports.state = state;
  let ticks = 0;
  const fleet = () => new OfferingCustodians(() => async () => {
    ticks++;
    view.state = await state.read();
    await converge(fixture.ports, view);
  }, event => { if (event.startsWith("custodian-offering-retry:")) assert.fail(event); });
  let scopes = fleet();
  let roster = new OfferingRoster(dir);
  await roster.reconcile(scopes, [alpha]);
  scopes.schedule();
  await scopes.settled();
  assert.equal((await state.read()).retired[key]?.removed, undefined);
  await roster.reconcile(scopes, []);
  scopes = fleet();
  roster = new OfferingRoster(dir);
  await roster.restore(scopes);
  await roster.reconcile(scopes, []);
  view.nowMs = now + REGISTRATION_RETAIN_SECONDS * 1000;
  scopes.schedule();
  await scopes.settled();
  assert.equal((await state.read()).registrations[key]?.removed, true);
  assert.equal((await state.read()).retired[key]?.removed, true);
  await roster.reconcile(scopes, []);
  scopes = fleet();
  await new OfferingRoster(dir).restore(scopes);
  scopes.schedule();
  await scopes.settled();
  assert.equal(ticks, 2);
});
