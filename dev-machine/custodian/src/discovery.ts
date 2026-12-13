import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hasErrno } from "../../../ade-compositions/t3-code/supervisor/channel/lane.ts";
import { FileStateStore } from "./adapters/file-state.ts";
import { join } from "node:path";
import { PlatformHttp, textField, z } from "./adapters/platform-http.ts";
import type { MachineScope } from "./adapters/platform.ts";
import { sha256hex } from "./names.ts";
import { PortRefusal } from "./ports.ts";

const pageSchema = z.object({
  offerings: z.array(z.object({
    organization_id: textField, component_name: textField, project_name: textField, project_id: textField,
  })),
  next_cursor: textField.optional(),
});

function projectKey(scope: MachineScope): string {
  return JSON.stringify([scope.organizationId, scope.projectId]);
}

export async function discoverOfferings(http: PlatformHttp): Promise<MachineScope[]> {
  const scopes = new Map<string, MachineScope>();
  const cursors = new Set<string>();
  let after: string | undefined;
  do {
    const query = new URLSearchParams({ limit: "100" });
    if (after) query.set("after", after);
    const page = await http.intent("/dev-environment/offerings?" + query, pageSchema);
    for (const row of page.offerings) {
      const scope = {
        organizationId: row.organization_id, componentName: row.component_name,
        projectId: row.project_id, projectName: row.project_name,
      };
      if (scopes.has(projectKey(scope))) throw new PortRefusal("offering-project-repeated");
      scopes.set(projectKey(scope), scope);
    }
    after = page.next_cursor;
    if (after && (cursors.has(after) || !page.offerings.length)) throw new PortRefusal("offering-cursor-invalid");
    if (after) cursors.add(after);
  } while (after);
  return [...scopes.values()];
}

export function offeringDirectory(root: string, scope: MachineScope, legacy?: MachineScope): string {
  if (legacy && projectKey(legacy) === projectKey(scope) && legacy.componentName === scope.componentName) return root;
  return join(root, "offerings", sha256hex(JSON.stringify([scope.organizationId, scope.projectId, scope.componentName])));
}

type Tick = () => Promise<void>;

export class OfferingCustodians {
  private readonly scopes = new Map<string, {scope: MachineScope; tick: Tick}>();
  private readonly pending = new Set<string>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly startedAt = new Map<string, number>();

  private readonly makeTick: (scope: MachineScope) => Tick;
  private readonly report: (event: string) => void;
  private readonly legacy?: MachineScope;

  constructor(makeTick: (scope: MachineScope) => Tick, report: (event: string) => void, legacy?: MachineScope) {
    this.makeTick = makeTick;
    this.report = report;
    this.legacy = legacy;
    this.replace([]);
  }

  replace(discovered: MachineScope[]) {
    const next = new Map(discovered.map(scope => [projectKey(scope), scope]));
    if (this.legacy) {
      const key = projectKey(this.legacy);
      const sameProject = next.get(key);
      if (sameProject && sameProject.componentName !== this.legacy.componentName) this.report("custodian-legacy-offering-conflict:" + key);
      if (!sameProject || sameProject.componentName !== this.legacy.componentName) next.set(key, this.legacy);
    }
    for (const key of this.scopes.keys()) {
      if (!next.has(key)) {
        this.scopes.delete(key);
        this.pending.delete(key);
      }
    }
    for (const [key, scope] of next) {
      const current = this.scopes.get(key)?.scope;
      if (current?.componentName === scope.componentName && current.projectName === scope.projectName) continue;
      this.scopes.set(key, {scope, tick: this.makeTick(scope)});
      this.report("custodian-offering-observed:" + key);
    }
  }

  isActive(scope: MachineScope) {
    return this.active.has(projectKey(scope));
  }

  schedule() {
    for (const key of this.scopes.keys()) if (!this.active.has(key)) this.pending.add(key);
    this.drain();
  }

  stalled(nowMs: number, limitMs: number): string[] {
    return [...this.startedAt].filter(([, started]) => nowMs - started > limitMs).map(([key]) => key);
  }

  private drain() {
    for (const key of this.pending) {
      if (this.active.size >= 8) break;
      this.pending.delete(key);
      const scope = this.scopes.get(key);
      if (!scope || this.active.has(key)) continue;
      this.startedAt.set(key, Date.now());
      const work = Promise.resolve().then(scope.tick).catch((error: unknown) => {
        this.report("custodian-offering-retry:" + key + (error instanceof PortRefusal ? ":" + error.message : ""));
      }).finally(() => {
        this.active.delete(key);
        this.startedAt.delete(key);
        this.drain();
      });
      this.active.set(key, work);
    }
  }

  async settled() {
    while (this.active.size) await Promise.all(this.active.values());
  }
}

const retainedScopes = z.array(z.object({
  organizationId: textField, componentName: textField, projectId: textField, projectName: textField,
}));

export class OfferingRoster {
  private readonly root: string;
  private readonly path: string;
  private known: MachineScope[] = [];
  private readonly legacy?: MachineScope;

  constructor(root: string, legacy?: MachineScope) {
    this.root = root;
    this.path = join(root, "offering-scopes.json");
    this.legacy = legacy;
  }

  async restore(fleet: OfferingCustodians) {
    const raw = await readFile(this.path, "utf8").catch((error: unknown) => {
      if (hasErrno(error, "ENOENT")) return "[]";
      throw error;
    });
    this.known = retainedScopes.parse(JSON.parse(raw));
    fleet.replace(this.known);
  }

  private async save(scopes: MachineScope[]) {
    const raw = JSON.stringify(scopes);
    if (raw === JSON.stringify(this.known)) return;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const temporary = this.path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, raw, { flag: "wx", mode: 0o600 });
      await rename(temporary, this.path);
      this.known = scopes;
    } finally {
      await rm(temporary, {force: true});
    }
  }

  async reconcile(fleet: OfferingCustodians, discovered: MachineScope[]) {
    const present = new Set(discovered.map(projectKey));
    const omitted = this.known.filter(scope => !present.has(projectKey(scope)));
    await this.save([...discovered, ...omitted]);
    fleet.replace(discovered);
    const retained: MachineScope[] = [];
    for (const scope of omitted) {
      if (fleet.isActive(scope)) {
        retained.push(scope);
        continue;
      }
      const state = await new FileStateStore(offeringDirectory(this.root, scope, this.legacy)).read().catch(() => null);
      if (!state || Object.values(state.registrations).some(row => !row.removed) ||
          Object.values(state.retired).some(row => !row.removed)) retained.push(scope);
    }
    const next = [...discovered, ...retained];
    await this.save(next);
    fleet.replace(next);
  }
}
