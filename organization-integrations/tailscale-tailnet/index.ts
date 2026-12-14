import * as pulumi from "@pulumi/pulumi";
import * as tailscale from "@pulumi/tailscale";
import { OrganizationIntegration } from "@sdlcworks/components";
import { z } from "zod";
import { emailAddress } from "../../_internal/email-address.ts";
import declaration, {
  TAILSCALE_API_BASE_URL,
  TAILSCALE_OAUTH_TOKEN_URL,
  issueTailscaleEnrollment,
} from "../../providers/tailscale/index.ts";

export const MAX_AUTH_KEY_EXPIRY_SECONDS = 7_776_000;
export const DEFAULT_AUTH_KEY_EXPIRY_SECONDS = 86_400;
const USER_SCOPE = "users";
const POLICY_SCOPE = "policy_file";

type Credentials = { clientId: string; clientSecret: string };
type PolicyAdmission = {
  tailnet: string;
  policyOwnership: "external";
  capability: "access-policy-authorship";
};
type PolicyInputs = Credentials & { tailnet: string; policyJson: string; admission?: PolicyAdmission };
type PolicyState = PolicyInputs & { observedPolicyJson?: string; etag?: string };
type StandingInputs = Credentials & { tailnet: string; loginEmail: string; role: string; approved: true };
type ResourceInputs<T> = { [Property in keyof T]: pulumi.Input<T[Property]> };

class RestError extends Error {
  constructor(readonly operation: string, readonly status?: number) {
    super(status === undefined ? `${operation}-unreachable` : `${operation}-${status}`);
  }
}

async function token(credentials: Credentials, scope: string): Promise<string> {
  const body = new URLSearchParams({
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
    scope,
  });
  let response: Response;
  try {
    response = await fetch(TAILSCALE_OAUTH_TOKEN_URL, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
    });
  } catch { throw new RestError("tailscale-oauth-token"); }
  if (!response.ok) throw new RestError("tailscale-oauth-token", response.status);
  const value = await response.json().catch(() => undefined) as { access_token?: unknown } | undefined;
  if (!value || typeof value.access_token !== "string" || value.access_token.length === 0) {
    throw new RestError("tailscale-oauth-token-response");
  }
  return value.access_token;
}

async function request(
  credentials: Credentials, scope: string, path: string, init: RequestInit = {}, allow = [] as number[],
): Promise<Response> {
  const accessToken = await token(credentials, scope);
  let response: Response;
  try {
    response = await fetch(new URL(path, TAILSCALE_API_BASE_URL), {
      ...init,
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", ...init.headers },
    });
  } catch { throw new RestError(`tailscale-${scope}-request`); }
  if (!response.ok && !allow.includes(response.status)) {
    throw new RestError(`tailscale-${scope}-request`, response.status);
  }
  return response;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

export function renderBasePolicy(
  policy: Record<string, unknown>,
  managedTag: string,
  allocations: readonly { loginEmail: string; groups: readonly string[] }[],
): string {
  if ("groups" in policy || "tagOwners" in policy) {
    throw new Error("tailscale-policy-managed-fields-collision");
  }
  const contributions = new Map<string, Set<string>>();
  for (const { loginEmail, groups } of allocations) {
    for (const group of groups) {
      const logins = contributions.get(group) ?? new Set<string>();
      logins.add(loginEmail.trim().toLowerCase());
      contributions.set(group, logins);
    }
  }
  const groups = Object.fromEntries(
    Array.from(contributions, ([group, logins]) => [group, Array.from(logins).sort()]),
  );
  return JSON.stringify(canonical({ ...policy, groups, tagOwners: { [managedTag]: [] } }));
}

async function observePolicy(input: PolicyInputs) {
  const path = `tailnet/${encodeURIComponent(input.tailnet)}/acl`;
  const response = await request(input, POLICY_SCOPE, path, { headers: { accept: "application/json" } });
  const etag = response.headers.get("etag");
  if (!etag) throw new RestError("tailscale-policy-etag-missing");
  const document: unknown = await response.json().catch(() => undefined);
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new RestError("tailscale-policy-unreadable");
  }
  return { observedPolicyJson: JSON.stringify(canonical(document)), etag };
}

async function assertPolicy(input: PolicyInputs, prior?: PolicyState) {
  const current = await observePolicy(input);
  if (prior?.observedPolicyJson !== undefined &&
      prior.observedPolicyJson !== prior.policyJson && prior.observedPolicyJson !== input.policyJson) {
    throw new Error("tailscale-policy-concurrent-authorship");
  }
  if (current.observedPolicyJson === input.policyJson) return current;
  if (prior) {
    if (prior.tailnet !== input.tailnet) throw new Error("tailscale-policy-authority-required");
    if (current.observedPolicyJson !== prior.policyJson) {
      throw new Error("tailscale-policy-concurrent-authorship");
    }
  } else if (input.admission?.tailnet !== input.tailnet || !input.tailnet ||
      input.admission.policyOwnership !== "external" ||
      input.admission.capability !== "access-policy-authorship") {
    throw new Error("tailscale-policy-authority-required");
  }

  const path = `tailnet/${encodeURIComponent(input.tailnet)}/acl`;
  await request(input, POLICY_SCOPE, `${path}/validate`, { method: "POST", body: input.policyJson });
  const asserted = await request(input, POLICY_SCOPE, path, {
    method: "POST", headers: { "if-match": current.etag, accept: "application/json" }, body: input.policyJson,
  }, [412]);
  if (asserted.status === 412) throw new Error("tailscale-policy-concurrent-authorship");
  const readback = await observePolicy(input);
  if (readback.observedPolicyJson !== input.policyJson) throw new Error("tailscale-policy-concurrent-authorship");
  return readback;
}

export class TailnetPolicyProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: PolicyInputs): Promise<pulumi.dynamic.CreateResult> {
    const result = await assertPolicy(inputs);
    return { id: `policy:${encodeURIComponent(inputs.tailnet)}`, outs: { ...inputs, ...result } };
  }
  async read(id: pulumi.ID, props: PolicyState): Promise<pulumi.dynamic.ReadResult> {
    return { id, props: { ...props, ...await observePolicy(props) } };
  }
  async diff(_id: pulumi.ID, olds: PolicyState, news: PolicyInputs): Promise<pulumi.dynamic.DiffResult> {
    return { changes: olds.tailnet !== news.tailnet || olds.policyJson !== news.policyJson ||
      olds.observedPolicyJson !== news.policyJson,
      replaces: olds.tailnet !== news.tailnet ? ["tailnet"] : [] };
  }
  async update(_id: pulumi.ID, olds: PolicyState, news: PolicyInputs): Promise<pulumi.dynamic.UpdateResult> {
    return { outs: { ...news, ...await assertPolicy(news, olds) } };
  }
  async delete(): Promise<void> {}
}

class TailnetPolicyResource extends pulumi.dynamic.Resource {
  readonly etag!: pulumi.Output<string>;
  constructor(name: string, inputs: ResourceInputs<PolicyInputs>, opts?: pulumi.CustomResourceOptions) {
    super(new TailnetPolicyProvider(), name, {
      ...inputs, clientId: pulumi.secret(inputs.clientId), clientSecret: pulumi.secret(inputs.clientSecret), etag: undefined, observedPolicyJson: undefined,
    }, { ...opts, additionalSecretOutputs: ["clientId", "clientSecret"] });
  }
}

type TailnetUser = { id: string; loginName: string; status: string; role: string };
async function users(input: StandingInputs): Promise<TailnetUser[]> {
  const response = await request(input, USER_SCOPE, `tailnet/${encodeURIComponent(input.tailnet)}/users`);
  const value = await response.json() as TailnetUser[] | { users?: TailnetUser[] };
  return Array.isArray(value) ? value : value.users ?? [];
}
function matchingUser(all: TailnetUser[], login: string): TailnetUser | undefined {
  const normalized = login.trim().toLowerCase();
  const matches = all.filter((user) => user.loginName.trim().toLowerCase() === normalized);
  if (matches.length > 1) throw new RestError("tailscale-member-identity-ambiguous");
  return matches[0];
}
async function observeStanding(input: StandingInputs) {
  const user = matchingUser(await users(input), input.loginEmail);
  if (!user) return { externalUserId: null, loginName: input.loginEmail, observedStatus: null, observedRole: null, standing: "awaited" };
  return { externalUserId: user.id, loginName: user.loginName, observedStatus: user.status, observedRole: user.role,
    standing: user.status === "suspended" ? "suspended" : user.status === "active" ? "admitted" : "awaited" };
}
async function reconcileStanding(input: StandingInputs) {
  const user = matchingUser(await users(input), input.loginEmail);
  if (!user) return { externalUserId: null, loginName: input.loginEmail, observedStatus: null,
    observedRole: null, standing: "awaited" };
  if (user.status === "suspended") await request(input, USER_SCOPE, `users/${encodeURIComponent(user.id)}/restore`, { method: "POST" });
  if (user.role !== input.role) await request(input, USER_SCOPE, `users/${encodeURIComponent(user.id)}/role`, { method: "POST", body: JSON.stringify({ role: input.role }) });
  if (input.approved && user.status === "needs-approval") await request(input, USER_SCOPE, `users/${encodeURIComponent(user.id)}/approve`, { method: "POST" });
  return observeStanding(input);
}

export class MemberStandingProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: StandingInputs): Promise<pulumi.dynamic.CreateResult> {
    return { id: `standing:${encodeURIComponent(inputs.tailnet)}:${encodeURIComponent(inputs.loginEmail.toLowerCase())}`, outs: { ...inputs, ...await reconcileStanding(inputs) } };
  }
  async read(id: pulumi.ID, props: StandingInputs): Promise<pulumi.dynamic.ReadResult> { return { id, props: { ...props, ...await observeStanding(props) } }; }
  async update(_id: pulumi.ID, _olds: StandingInputs, news: StandingInputs): Promise<pulumi.dynamic.UpdateResult> { return { outs: { ...news, ...await reconcileStanding(news) } }; }
  async delete(_id: pulumi.ID, props: StandingInputs): Promise<void> {
    const user = matchingUser(await users(props), props.loginEmail);
    if (user && user.status !== "suspended") await request(props, USER_SCOPE, `users/${encodeURIComponent(user.id)}/suspend`, { method: "POST" });
  }
}

class MemberStandingResource extends pulumi.dynamic.Resource {
  readonly externalUserId!: pulumi.Output<string | null>;
  readonly loginName!: pulumi.Output<string>;
  readonly standing!: pulumi.Output<"awaited" | "admitted" | "suspended">;
  constructor(name: string, inputs: ResourceInputs<StandingInputs>, opts?: pulumi.CustomResourceOptions) {
    super(new MemberStandingProvider(), name, { ...inputs,
      clientId: pulumi.secret(inputs.clientId), clientSecret: pulumi.secret(inputs.clientSecret),
      externalUserId: undefined, loginName: undefined, observedStatus: undefined, observedRole: undefined, standing: undefined,
    }, { ...opts, additionalSecretOutputs: ["clientId", "clientSecret"] });
  }
}

const integration = new OrganizationIntegration({
  metadata: { category: "private-network", external_container: "tailnet",
    member_allocation: "awaited-identity-standing-and-local-device-enrollment" },
  configurationSchema: z.object({
    tailnet: z.string().min(1),
    managedTag: z.string().regex(/^tag:[a-zA-Z0-9-]+$/).default("tag:sdlc"),
    policyOwnership: z.literal("external"),
    policy: z.record(z.string(), z.json()),
  }),
  memberScopeSchema: z.object({
    loginEmail: emailAddress(),
    role: z.enum(["member", "admin", "it-admin", "network-admin", "auditor"]).default("member"),
    approved: z.literal(true).default(true),
    groups: z.array(z.string().regex(/^group:[a-zA-Z0-9-]+$/)).default([]),
    deviceEnrollment: z.object({
      expirySeconds: z.number().int().positive().max(MAX_AUTH_KEY_EXPIRY_SECONDS).default(DEFAULT_AUTH_KEY_EXPIRY_SECONDS),
    }).default({ expirySeconds: DEFAULT_AUTH_KEY_EXPIRY_SECONDS }),
  }),
  outputSchema: z.object({
    externalTailnetId: z.string(), externalPolicyEtag: z.string().nullable(),
    externalPrincipalId: z.string().nullable(), externalPrincipalLogin: z.string().nullable(),
    principalStanding: z.enum(["not-applicable", "awaited", "admitted", "suspended"]),
    externalEnrollmentGrantIds: z.array(z.string()), observedEnrolledDeviceIds: z.array(z.string()),
    enrollmentPolicyStanding: z.literal("containment-pending").optional(),
  }),
});

integration.implement(declaration, {
  resolveWorldCoordinate: async ({ configuration, provider }) => {
    if (!provider.attestedTailnetId) return { refusal: "target-unavailable" };
    if (provider.attestedTailnetId !== configuration.tailnet) return { refusal: "target-refused" };
    return { service: TAILSCALE_API_BASE_URL, container_kind: "tailnet", container_id: provider.attestedTailnetId };
  },
  issueEnrollment: async ({ demand, provider, signal }) => {
    const { target, marking } = demand;
    if (target.service !== TAILSCALE_API_BASE_URL || target.container_kind !== "tailnet" ||
        target.container_id !== provider.attestedTailnetId) {
      return { outcome: "world-refusal" };
    }
    const tags = /^baseline:(tag:[a-zA-Z][a-zA-Z0-9-]{0,127}):(tag:[a-zA-Z][a-zA-Z0-9-]{0,127})$/.exec(marking);
    if (!tags && marking !== "grant-stamp") return { outcome: "world-refusal" };
    return issueTailscaleEnrollment(provider, {
      tailnet: target.container_id,
      organizationId: demand.organizationId,
      heldIdentityId: demand.heldIdentityId,
      grantId: demand.grantId,
      lifetimeSeconds: demand.lifetimeSeconds,
      marking: tags ? { mode: "baseline", marker: tags[1]!, identityTag: tags[2]! } : { mode: "grant-stamp" },
    }, signal);
  },
  stateSchema: z.object({ tailnet: z.string(), managedTag: z.string(), policyEtag: z.string().nullable() }),
  provision: async ({ $, configuration, state, provider, memberScopes }) => {
    if (memberScopes === undefined) throw new Error("tailscale-policy-allocations-required");
    const providerResource = new tailscale.Provider($`provider`, {
      oauthClientId: pulumi.secret(provider.TS_OAUTH_CLIENT_ID),
      oauthClientSecret: pulumi.secret(provider.TS_OAUTH_CLIENT_SECRET),
    });
    const policy = new TailnetPolicyResource($`policy`, {
      tailnet: configuration.tailnet,
      // The realization requires the capability before provisioning receives the admitted configuration.
      admission: pulumi.all([
        pulumi.output(configuration.tailnet),
        pulumi.output(configuration.policyOwnership),
      ]).apply(([tailnet, policyOwnership]): PolicyAdmission => ({
        tailnet, policyOwnership, capability: "access-policy-authorship",
      })),
      policyJson: pulumi.all([
        pulumi.output(configuration.policy),
        pulumi.output(configuration.managedTag),
        pulumi.output(Object.values(memberScopes)),
      ]).apply(([policy, managedTag, allocations]) => renderBasePolicy(policy, managedTag, allocations)),
      clientId: provider.TS_OAUTH_CLIENT_ID, clientSecret: provider.TS_OAUTH_CLIENT_SECRET,
    });
    new tailscale.TailnetSettings($`settings`, {
      aclsExternallyManagedOn: true, usersApprovalOn: true,
    }, { provider: providerResource, dependsOn: [policy] });
    state.tailnet = pulumi.output(configuration.tailnet);
    state.managedTag = pulumi.output(configuration.managedTag);
    state.policyEtag = policy.etag;
    return { externalTailnetId: pulumi.output(configuration.tailnet), externalPolicyEtag: policy.etag,
      externalPrincipalId: pulumi.output(null), externalPrincipalLogin: pulumi.output(null),
      principalStanding: pulumi.output("not-applicable" as const), externalEnrollmentGrantIds: pulumi.output([]),
      observedEnrolledDeviceIds: pulumi.output([]), enrollmentPolicyStanding: pulumi.output("containment-pending" as const) };
  },
  provisionMember: async ({ $, memberScope: allocation, state, provider }) => {
    const shared = { tailnet: state.tailnet, clientId: provider.TS_OAUTH_CLIENT_ID,
      clientSecret: provider.TS_OAUTH_CLIENT_SECRET };
    const standing = new MemberStandingResource($`standing`, {
      ...shared, loginEmail: allocation.loginEmail, role: allocation.role, approved: allocation.approved,
    });
    return { externalTailnetId: pulumi.output(state.tailnet), externalPolicyEtag: pulumi.output(null),
      externalPrincipalId: standing.externalUserId, externalPrincipalLogin: standing.loginName,
      principalStanding: standing.standing, externalEnrollmentGrantIds: pulumi.output([]),
      observedEnrolledDeviceIds: pulumi.output([]) };
  },
}, [
  "access-policy-authorship", "device-enrollment-issuance", "enrollment-attribution-witnessing", "member-standing-governance",
] as const);

export default integration;
