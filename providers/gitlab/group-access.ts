import { z } from "zod";
import { request, type GitLabWorld } from "./index.ts";

export const accessLevelSchema = z.enum([
  "minimal", "guest", "planner", "reporter", "developer", "maintainer", "owner",
]);
const grades = new Map([5, 10, 15, 20, 30, 40, 50].map(
  (grade, index) => [grade, accessLevelSchema.options[index]!] as const,
));
export const gitlabId = z.number().int().positive();
const segment = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?![\s\S])/;

export function validGroupPath(path: string): boolean {
  return segment.test(path);
}

export function validProjectPath(path: string): boolean {
  const parts = path.split("/");
  return parts.length >= 2 && parts.length <= 17 && parts.every(validGroupPath);
}

export type GroupScope = { id: number; path: string };
export type ScopedProject = { id: number; path: string };

const groupSchema = z.object({
  id: gitlabId,
  full_path: z.string(),
  parent_id: gitlabId.nullable(),
});
const projectSchema = z.object({
  id: gitlabId,
  path_with_namespace: z.string(),
  namespace: z.object({ id: gitlabId, kind: z.string() }),
});

async function read(world: GitLabWorld, endpoint: string, batch: AbortSignal) {
  const signal = AbortSignal.any([batch, AbortSignal.timeout(5000)]);
  try {
    const response = await request(world, endpoint, { signal, redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status } as const;
    }
    if (!response.body) return { reason: "unreadable" } as const;
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let body = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 2 * 1024 * 1024) {
          await reader.cancel();
          return { reason: "unreadable" } as const;
        }
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
      return { data: JSON.parse(body) as unknown } as const;
    } catch {
      await reader.cancel().catch(() => {});
      return { reason: signal.aborted ? "deadline" : "unreadable" } as const;
    } finally {
      reader.releaseLock();
    }
  } catch {
    return { reason: signal.aborted ? "deadline" : "transport" } as const;
  }
}

async function scopeRead<S extends z.ZodType>(
  world: GitLabWorld, endpoint: string, schema: S, batch: AbortSignal,
): Promise<z.output<S>> {
  const result = await read(world, endpoint, batch);
  const parsed = schema.safeParse(result.data);
  if (!parsed.success) throw new Error("gitlab-project-scope-unavailable");
  return parsed.data;
}

export async function resolveTopLevelGroup(
  world: GitLabWorld, path: string, batch = AbortSignal.timeout(20000),
): Promise<GroupScope> {
  if (!validGroupPath(path)) throw new Error("gitlab-stewarded-group-mismatch");
  const group = await scopeRead(world, `groups/${encodeURIComponent(path)}`, groupSchema, batch);
  if (group.full_path !== path || group.parent_id !== null) {
    throw new Error("gitlab-stewarded-group-mismatch");
  }
  return { id: group.id, path };
}

export async function resolveProjectsInGroup(
  world: GitLabWorld, group: GroupScope, paths: readonly string[],
  batch = AbortSignal.timeout(20000),
): Promise<ScopedProject[]> {
  for (const path of paths) {
    if (!validProjectPath(path) || path.split("/")[0] !== group.path) {
      throw new Error("gitlab-project-outside-group");
    }
  }

  const results: ScopedProject[] = [];
  const namespaces = new Map<number, z.infer<typeof groupSchema>>();
  const ids = new Set<number>();
  for (const path of paths) {
    const project = await scopeRead(
      world, `projects/${encodeURIComponent(path)}`, projectSchema, batch,
    );
    if (project.path_with_namespace !== path || project.namespace.kind !== "group") {
      throw new Error("gitlab-project-outside-group");
    }
    let namespaceId: number | null = project.namespace.id;
    const parts = path.split("/").slice(0, -1);
    const visited = new Set<number>();
    while (parts.length) {
      if (namespaceId === null || visited.has(namespaceId)) {
        throw new Error("gitlab-project-outside-group");
      }
      visited.add(namespaceId);
      const namespace: z.infer<typeof groupSchema> = namespaces.get(namespaceId) ??
        await scopeRead(world, `groups/${namespaceId}`, groupSchema, batch);
      if (namespace.id !== namespaceId || namespace.full_path !== parts.join("/") ||
        (parts.length === 1 && (namespace.id !== group.id || namespace.parent_id !== null))) {
        throw new Error("gitlab-project-outside-group");
      }
      namespaces.set(namespaceId, namespace);
      namespaceId = namespace.parent_id;
      parts.pop();
    }
    if (ids.has(project.id)) throw new Error("gitlab-project-duplicate");
    ids.add(project.id);
    results.push({ id: project.id, path });
  }
  return results;
}

export const membershipObservationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("held"), accessLevel: accessLevelSchema, customRoleId: gitlabId.optional() }),
  z.strictObject({ kind: z.literal("pending"), reason: z.literal("gitlab-membership-awaiting") }),
  z.strictObject({ kind: z.literal("absent") }),
  z.strictObject({
    kind: z.literal("unavailable"),
    reason: z.enum([
      "gitlab-membership-state-unavailable", "gitlab-membership-not-visible",
      "gitlab-membership-forbidden", "gitlab-membership-rate-limited",
      "gitlab-membership-transport", "gitlab-membership-unreadable",
      "gitlab-membership-deadline", "gitlab-membership-unsupported",
      "gitlab-membership-preview",
    ]),
  }),
]);

export type MembershipObservation = z.infer<typeof membershipObservationSchema>;
const membershipSchema = z.object({
  id: gitlabId,
  state: z.string(),
  membership_state: z.string().optional(),
  access_level: z.number().int(),
  member_role_id: gitlabId.nullish(),
});

export async function readMembership(
  world: GitLabWorld, target: { kind: "groups" | "projects"; id: number }, userId: number,
  view: "direct" | "effective", batch = AbortSignal.timeout(20000),
): Promise<MembershipObservation> {
  const unavailable = (reason: Extract<MembershipObservation, { kind: "unavailable" }>["reason"]):
    MembershipObservation => ({ kind: "unavailable", reason });
  if (!gitlabId.safeParse(target.id).success || !gitlabId.safeParse(userId).success) {
    return unavailable("gitlab-membership-unsupported");
  }
  const members = view === "effective" ? "members/all" : "members";
  const result = await read(world, `${target.kind}/${target.id}/${members}/${userId}`, batch);
  if (result.reason) return unavailable(`gitlab-membership-${result.reason}`);
  switch (result.status) {
    case 404: return unavailable("gitlab-membership-not-visible");
    case 401:
    case 403: return unavailable("gitlab-membership-forbidden");
    case 429: return unavailable("gitlab-membership-rate-limited");
  }
  const observation = membershipSchema.safeParse(result.data);
  if (!observation.success || observation.data.id !== userId) {
    return unavailable("gitlab-membership-unreadable");
  }
  const member = observation.data;
  const accessLevel = grades.get(member.access_level);
  if (!accessLevel) return unavailable("gitlab-membership-unsupported");
  if (member.state !== "active") return unavailable("gitlab-membership-state-unavailable");
  if (member.membership_state === "awaiting") {
    return { kind: "pending", reason: "gitlab-membership-awaiting" };
  }
  if (member.membership_state !== "active") {
    return unavailable("gitlab-membership-state-unavailable");
  }
  return member.member_role_id == null
    ? { kind: "held", accessLevel }
    : { kind: "held", accessLevel, customRoleId: member.member_role_id };
}
