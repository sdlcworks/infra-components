import { mock } from "bun:test";
import { join } from "node:path";

const taskSpecifier = "@sdlcworks/components/task";
const taskModule = Bun.resolveSync(taskSpecifier, join(import.meta.dir, "..", "..", ".js"));
mock.module(taskSpecifier, () => import(taskModule));

function realization(member: string) {
  return import(join(import.meta.dir, "..", "..", "task-providers", "e2b", member));
}

export function loadLifecycle(): Promise<typeof import("../../task-providers/e2b/lifecycle")> {
  return realization("lifecycle.ts");
}

export function loadProvider(): Promise<typeof import("../../task-providers/e2b/index")> {
  return realization("index.ts");
}

export function loadClient(): Promise<typeof import("../../task-providers/e2b/client")> {
  return realization("client.ts");
}

export function loadSchemas(): Promise<typeof import("../../task-providers/e2b/schemas")> {
  return realization("schemas.ts");
}
