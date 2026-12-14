import * as pulumi from "@pulumi/pulumi";
import { OrganizationIntegration } from "@sdlcworks/components";
import { z } from "zod";
import { emailAddress } from "../../_internal/email-address.ts";
import declaration from "../../providers/google-workspace/index.ts";

const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DIRECTORY_BASE = "https://admin.googleapis.com/admin/directory/v1/";
const LICENSING_BASE = "https://licensing.googleapis.com/apps/licensing/v1/";
const DELEGATED_TOKEN_LIFETIME_SECONDS = 3600;
export const DEFAULT_CUSTOMER_ID = "my_customer";
const ADMIN_DIRECTORY_USER_SCOPE = "https://www.googleapis.com/auth/admin.directory.user";
const ADMIN_DIRECTORY_ORGUNIT_SCOPE = "https://www.googleapis.com/auth/admin.directory.orgunit";
const ADMIN_DIRECTORY_GROUP_SCOPE = "https://www.googleapis.com/auth/admin.directory.group";
const ADMIN_DIRECTORY_GROUP_MEMBER_SCOPE = "https://www.googleapis.com/auth/admin.directory.group.member";
const LICENSING_SCOPE = "https://www.googleapis.com/auth/apps.licensing";
const ACCOUNT_OPERATION_SCOPES = [ADMIN_DIRECTORY_USER_SCOPE, ADMIN_DIRECTORY_GROUP_MEMBER_SCOPE, LICENSING_SCOPE] as const;

export type LicenseSku = { productId: string; skuId: string };
export type OwnedGroup = { email: string; name: string; description?: string };
type Credentials = { serviceAccountKey: string; adminSubject: string };
type DomainInputs = Credentials & {
  domain: string; customerId: string; orgUnitBase: string; ownedGroups: OwnedGroup[];
};
type AccountInputs = Credentials & {
  domain: string; customerId: string; orgUnitBase: string; ownedGroupEmails: string[];
  primaryEmail: string; givenName: string; familyName: string; orgUnitPath: string;
  groups: string[]; licenseSkus: LicenseSku[]; suspended: boolean;
};

export const workspaceDomainSchema = z.string().max(253).regex(
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/,
);
const orgUnitPathSchema = z.string().regex(/^\/(?:[^/]+(?:\/[^/]+)*)?$/);
const uniqueBy = <T>(key: (value: T) => string, message: string) =>
  (values: T[], context: z.RefinementCtx) => {
    const seen = new Set<string>();
    values.forEach((value, index) => {
      const identity = key(value);
      if (seen.has(identity)) context.addIssue({ code: "custom", message, path: [index] });
      seen.add(identity);
    });
  };

export const configurationSchema = z.object({
  domain: workspaceDomainSchema,
  customerId: z.string().min(1).optional(),
  orgUnitBase: orgUnitPathSchema.default("/SDLC"),
  ownedGroups: z.array(z.object({
    email: emailAddress(), name: z.string().min(1), description: z.string().optional(),
  }).strict()).superRefine(uniqueBy((group) => group.email.toLowerCase(), "owned group emails must be unique")).default([]),
}).strict();

export const memberScopeSchema = z.object({
  primaryEmail: emailAddress(), givenName: z.string().min(1), familyName: z.string().min(1),
  orgUnitPath: orgUnitPathSchema,
  groups: z.array(emailAddress()).superRefine(uniqueBy((email) => email.toLowerCase(), "groups must be unique")).default([]),
  licenseSkus: z.array(z.object({ productId: z.string().min(1), skuId: z.string().min(1) }).strict())
    .superRefine(uniqueBy((sku) => `${sku.productId}\0${sku.skuId}`, "license tuples must be unique")).default([]),
  suspended: z.boolean().default(false),
}).strict();

export const outputSchema = z.object({
  externalDomain: z.string(), externalCustomerId: z.string(),
  externalGroupIds: z.record(z.string(), z.string()),
  externalPrincipalId: z.string().nullable(), externalPrimaryEmail: z.string().nullable(),
  accountStanding: z.enum(["active", "suspended"]).nullable(), orgUnitPath: z.string().nullable(),
  groupMemberships: z.array(z.string()),
  licenseAssignments: z.array(z.object({ productId: z.string(), skuId: z.string() })),
  commercialStanding: z.literal("seat").nullable(),
  convergenceStanding: z.enum(["converged", "pending"]),
  convergenceReason: z.string().optional(),
}).strict();

export const stateSchema = z.object({
  domain: z.string(), customerId: z.string(), orgUnitBase: z.string(),
  ownedGroupIds: z.record(z.string(), z.string()),
});

const normalizeEmail = (email: string) => email.toLowerCase();
const normalizeGroups = (groups: string[]) => Array.from(new Set(groups.map(normalizeEmail))).sort();
const normalizeSkus = (skus: LicenseSku[]) => Array.from(new Map(skus.map((sku) => [`${sku.productId}\0${sku.skuId}`, sku])).values())
  .sort((a, b) => a.productId.localeCompare(b.productId) || a.skuId.localeCompare(b.skuId));
const jsonBase64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

async function mintAccessToken(inputs: Credentials, scopes: readonly string[], signal?: AbortSignal): Promise<string> {
  let serviceAccount: { client_email?: unknown; private_key?: unknown; token_uri?: unknown };
  try { serviceAccount = JSON.parse(inputs.serviceAccountKey); } catch { throw new Error("google-workspace-service-account-material-invalid"); }
  if (typeof serviceAccount.client_email !== "string" || !serviceAccount.client_email ||
      typeof serviceAccount.private_key !== "string" || !serviceAccount.private_key ||
      (serviceAccount.token_uri !== undefined && serviceAccount.token_uri !== GOOGLE_OAUTH_TOKEN_URL)) {
    throw new Error("google-workspace-service-account-material-invalid");
  }
  const now = Math.floor(Date.now() / 1000);
  const header = jsonBase64({ alg: "RS256", typ: "JWT" });
  const claims = jsonBase64({ iss: serviceAccount.client_email, sub: inputs.adminSubject, aud: GOOGLE_OAUTH_TOKEN_URL,
    scope: scopes.join(" "), iat: now, exp: now + DELEGATED_TOKEN_LIFETIME_SECONDS });
  const { createSign } = await import("node:crypto");
  const signer = createSign("RSA-SHA256"); signer.update(`${header}.${claims}`); signer.end();
  const assertion = `${header}.${claims}.${signer.sign(serviceAccount.private_key, "base64url")}`;
  const response = await fetch(GOOGLE_OAUTH_TOKEN_URL, { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    signal, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }) });
  if (!response.ok) throw new Error(`google-workspace-token-${response.status}`);
  const token = (await response.json() as { access_token?: unknown }).access_token;
  if (typeof token !== "string" || !token) throw new Error("google-workspace-token-response-invalid");
  return token;
}

async function googleRequest<T>(inputs: Credentials, scopes: readonly string[], operation: string,
  url: string, init: RequestInit = {}, accepted: readonly number[] = []): Promise<{ status: number; data?: T }> {
  const token = await mintAccessToken(inputs, scopes, init.signal ?? undefined);
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers: { authorization: `Bearer ${token}`,
      ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers } });
  } catch { throw new Error(`google-workspace-${operation}-transport-unavailable`); }
  if (!response.ok && !accepted.includes(response.status)) throw new Error(`google-workspace-${operation}-${response.status}`);
  if (response.status === 204 || accepted.includes(response.status) && !response.ok) return { status: response.status };
  try { return { status: response.status, data: await response.json() as T }; }
  catch { return { status: response.status }; }
}

async function readEvidence<T>(inputs: Credentials, scopes: readonly string[], url: string) {
  try {
    return await googleRequest<T>(inputs, scopes, "standing-read", url,
      { signal: AbortSignal.timeout(10_000) }, [404]);
  } catch {
    return undefined;
  }
}

function convergence(unavailable: boolean, differs: boolean) {
  return {
    convergenceStanding: unavailable || differs ? "pending" as const : "converged" as const,
    convergenceReason: unavailable ? "google-workspace-standing-unavailable"
      : differs ? "google-workspace-standing-differs" : null,
  };
}

function domainOf(email: string): string { return email.slice(email.lastIndexOf("@") + 1).toLowerCase(); }
function validateDomain(inputs: DomainInputs): OwnedGroup[] {
  if (inputs.orgUnitBase === "/") throw new Error("google-workspace-org-unit-base-root-not-ownable");
  const groups = [...inputs.ownedGroups].map((group) => ({ ...group, email: normalizeEmail(group.email) })).sort((a, b) => a.email.localeCompare(b.email));
  if (groups.some((group) => domainOf(group.email) !== inputs.domain.toLowerCase())) throw new Error("google-workspace-owned-group-outside-domain");
  const seen = new Map<string, string>();
  for (const group of groups) {
    const metadata = JSON.stringify([group.name, group.description ?? ""]);
    if (seen.has(group.email) && seen.get(group.email) !== metadata) throw new Error("google-workspace-owned-group-conflict");
    seen.set(group.email, metadata);
  }
  return Array.from(new Map(groups.map((group) => [group.email, group])).values());
}

async function concreteCustomer(inputs: DomainInputs): Promise<string> {
  if (inputs.customerId !== DEFAULT_CUSTOMER_ID) return inputs.customerId;
  const result = await googleRequest<{ customerId?: string }>(inputs, [ADMIN_DIRECTORY_USER_SCOPE], "customer-resolve",
    `${DIRECTORY_BASE}users/${encodeURIComponent(inputs.adminSubject)}?projection=basic`);
  if (!result.data?.customerId) throw new Error("google-workspace-customer-identity-unavailable");
  return result.data.customerId;
}
const orgUnitUrl = (customer: string, path: string) => `${DIRECTORY_BASE}customer/${encodeURIComponent(customer)}/orgunits/${encodeURIComponent(path)}`;
const groupUrl = (email: string) => `${DIRECTORY_BASE}groups/${encodeURIComponent(email)}`;

async function observeDomain(inputs: DomainInputs, customerId: string, groups: OwnedGroup[]) {
  const ou = await readEvidence<{ orgUnitId?: string }>(inputs, [ADMIN_DIRECTORY_ORGUNIT_SCOPE],
    orgUnitUrl(customerId, inputs.orgUnitBase));
  let unavailable = !ou || (ou.status !== 404 && !ou.data?.orgUnitId);
  let differs = ou?.status === 404;
  const externalGroupIds: Record<string, string> = {};
  for (const group of groups) {
    const found = await readEvidence<{ id?: string; name?: string; description?: string }>(
      inputs, [ADMIN_DIRECTORY_GROUP_SCOPE], groupUrl(group.email));
    if (found?.data?.id) {
      externalGroupIds[group.email] = found.data.id;
      differs ||= found.data.name !== group.name || (found.data.description ?? "") !== (group.description ?? "");
    } else if (found?.status === 404) {
      differs = true;
    } else {
      unavailable = true;
    }
  }
  return { missing: ou?.status === 404, standing: { externalGroupIds, ...convergence(unavailable, differs) } };
}

type DomainStoredProps = DomainInputs & { orgUnitCreated?: boolean; groupCreated?: Record<string, boolean> };
async function reconcileDomain(inputs: DomainInputs, old?: DomainStoredProps) {
  const groups = validateDomain(inputs); const customerId = await concreteCustomer(inputs);
  const ou = await googleRequest<{ orgUnitId?: string }>(inputs, [ADMIN_DIRECTORY_ORGUNIT_SCOPE], "orgunit-get",
    orgUnitUrl(customerId, inputs.orgUnitBase), {}, [404]);
  let orgUnitCreated = old?.orgUnitCreated ?? false;
  if (ou.status === 404) {
    const parts = inputs.orgUnitBase.split("/").filter(Boolean); const name = parts.pop()!; const parent = `/${parts.join("/")}`;
    await googleRequest(inputs, [ADMIN_DIRECTORY_ORGUNIT_SCOPE], "orgunit-create",
      `${DIRECTORY_BASE}customer/${encodeURIComponent(customerId)}/orgunits`, { method: "POST", body: JSON.stringify({ name, parentOrgUnitPath: parent || "/" }) });
    orgUnitCreated = true;
  }
  const groupCreated: Record<string, boolean> = {};
  for (const group of groups) {
    const found = await googleRequest<{ id?: string }>(inputs, [ADMIN_DIRECTORY_GROUP_SCOPE], "group-get", groupUrl(group.email), {}, [404]);
    if (found.status === 404) {
      const inserted = await googleRequest(inputs, [ADMIN_DIRECTORY_GROUP_SCOPE], "group-create", `${DIRECTORY_BASE}groups`,
        { method: "POST", body: JSON.stringify(group) }, [409]); groupCreated[group.email] = inserted.status !== 409 || old?.groupCreated?.[group.email] === true;
    } else {
      await googleRequest(inputs, [ADMIN_DIRECTORY_GROUP_SCOPE], "group-update", groupUrl(group.email),
        { method: "PATCH", body: JSON.stringify({ name: group.name, description: group.description ?? "" }) }); groupCreated[group.email] = old?.groupCreated?.[group.email] ?? false;
    }
  }
  for (const removed of (old?.ownedGroups ?? []).map((group) => normalizeEmail(group.email)).filter((email) => !groups.some((group) => group.email === email) && old?.groupCreated?.[email])) {
    await googleRequest(inputs, [ADMIN_DIRECTORY_GROUP_SCOPE], "group-delete", groupUrl(removed), { method: "DELETE" }, [404]);
  }
  const { standing } = await observeDomain(inputs, customerId, groups);
  return { id: `${customerId}:${inputs.domain.toLowerCase()}`, outs: {
    serviceAccountKey: inputs.serviceAccountKey, adminSubject: inputs.adminSubject,
    domain: inputs.domain.toLowerCase(), customerId, ownedGroups: groups,
    externalCustomerId: customerId, orgUnitBase: inputs.orgUnitBase, ...standing,
    orgUnitCreated, groupCreated,
  } };
}

export class GoogleWorkspaceDomainProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: DomainInputs) { return reconcileDomain(inputs); }
  async update(_id: string, olds: DomainStoredProps, news: DomainInputs) { return reconcileDomain(news, olds); }
  async read(id: string, props: DomainInputs & { externalGroupIds: Record<string, string> }) {
    const { missing, standing } = await observeDomain(props, props.customerId, props.ownedGroups);
    if (missing) return { id: undefined, props: {} };
    return { id, props: { ...props, ...standing } };
  }
  async delete(_id: string, props: DomainInputs & { orgUnitCreated?: boolean; groupCreated?: Record<string, boolean> }) {
    for (const group of [...props.ownedGroups].reverse()) if (props.groupCreated?.[group.email])
      await googleRequest(props, [ADMIN_DIRECTORY_GROUP_SCOPE], "group-delete", groupUrl(group.email), { method: "DELETE" }, [404]);
    if (props.orgUnitCreated) await googleRequest(props, [ADMIN_DIRECTORY_ORGUNIT_SCOPE], "orgunit-delete",
      orgUnitUrl(props.customerId, props.orgUnitBase), { method: "DELETE" }, [404]);
  }
}

function validateAccount(inputs: AccountInputs) {
  if (domainOf(inputs.primaryEmail) !== inputs.domain.toLowerCase()) throw new Error("google-workspace-primary-email-outside-domain");
  if (inputs.orgUnitPath !== inputs.orgUnitBase && !inputs.orgUnitPath.startsWith(`${inputs.orgUnitBase}/`)) throw new Error("google-workspace-org-unit-outside-base");
  const owned = new Set(inputs.ownedGroupEmails.map(normalizeEmail));
  if (normalizeGroups(inputs.groups).some((group) => !owned.has(group))) throw new Error("google-workspace-group-not-owned");
}
const userUrl = (id: string) => `${DIRECTORY_BASE}users/${encodeURIComponent(id)}`;
const membershipUrl = (group: string, id: string) => `${groupUrl(group)}/members/${encodeURIComponent(id)}`;
const licenseUrl = (sku: LicenseSku, email: string) => `${LICENSING_BASE}product/${encodeURIComponent(sku.productId)}/sku/${encodeURIComponent(sku.skuId)}/user/${encodeURIComponent(email)}`;
const licenseCollectionUrl = (sku: LicenseSku) => `${LICENSING_BASE}product/${encodeURIComponent(sku.productId)}/sku/${encodeURIComponent(sku.skuId)}/user`;

type AccountStoredProps = AccountInputs & { accountCreated?: boolean };
type ObservedUser = { id?: string; primaryEmail?: string; orgUnitPath?: string; suspended?: boolean;
  name?: { givenName?: string; familyName?: string } };

const readUser = (inputs: Credentials, id: string) =>
  readEvidence<ObservedUser>(inputs, ACCOUNT_OPERATION_SCOPES, `${userUrl(id)}?projection=full`);

async function observeAccount(props: AccountStoredProps, id: string, user: Awaited<ReturnType<typeof readUser>>,
  removedGroups: string[] = [], removedSkus: LicenseSku[] = []) {
  const actual = user?.data?.id === id ? user.data : undefined;
  const email = typeof actual?.primaryEmail === "string" && actual.primaryEmail ? actual.primaryEmail : null;
  const orgUnitPath = typeof actual?.orgUnitPath === "string" && actual.orgUnitPath ? actual.orgUnitPath : null;
  const suspended = actual?.suspended;
  let entitlementEvidenceUnavailable = false;
  const unavailable = !email || !orgUnitPath || typeof suspended !== "boolean"
    || actual?.name?.givenName === undefined || actual?.name?.familyName === undefined;
  let differs = email !== normalizeEmail(props.primaryEmail) || orgUnitPath !== props.orgUnitPath
    || suspended !== props.suspended || actual?.name?.givenName !== props.givenName
    || actual?.name?.familyName !== props.familyName;
  const groupMemberships: string[] = [];
  const licenseAssignments: LicenseSku[] = [];
  for (const group of normalizeGroups([...props.groups, ...removedGroups])) {
    const result = await readEvidence<{ id?: string }>(props, ACCOUNT_OPERATION_SCOPES, membershipUrl(group, id));
    if (result?.data?.id === id) groupMemberships.push(group);
    else if (result?.status !== 404) entitlementEvidenceUnavailable = true;
  }
  if (email) {
    for (const sku of normalizeSkus([...props.licenseSkus, ...removedSkus])) {
      const result = await readEvidence<LicenseSku & { userId?: string }>(props, ACCOUNT_OPERATION_SCOPES, licenseUrl(sku, email));
      if (result?.data?.productId === sku.productId && result.data.skuId === sku.skuId
        && typeof result.data.userId === "string"
        && (result.data.userId === id || result.data.userId.toLowerCase() === email.toLowerCase())) {
        licenseAssignments.push(sku);
      }
      else if (result?.status !== 404) entitlementEvidenceUnavailable = true;
    }
  }
  differs ||= JSON.stringify(groupMemberships) !== JSON.stringify(normalizeGroups(props.groups))
    || JSON.stringify(licenseAssignments) !== JSON.stringify(normalizeSkus(props.licenseSkus));
  return {
    externalPrincipalId: id, externalPrimaryEmail: email, observedOrgUnitPath: orgUnitPath,
    accountStanding: typeof suspended === "boolean" ? suspended ? "suspended" as const : "active" as const : null,
    groupMemberships, licenseAssignments,
    commercialStanding: actual && props.accountCreated ? "seat" as const : null,
    entitlementEvidenceUnavailable,
    ...convergence(unavailable || entitlementEvidenceUnavailable, differs),
  };
}

async function reconcileAccount(inputs: AccountInputs, immutableId?: string, old?: AccountStoredProps) {
  validateAccount(inputs); const primaryEmail = normalizeEmail(inputs.primaryEmail);
  let id = immutableId; let created = false;
  if (!id) {
    const found = await googleRequest<{ id?: string }>(inputs, ACCOUNT_OPERATION_SCOPES, "user-get", `${userUrl(primaryEmail)}?projection=full`, {}, [404]);
    id = found.data?.id;
    if (found.status === 404) {
      const { randomBytes } = await import("node:crypto");
      const inserted = await googleRequest<{ id?: string }>(inputs, ACCOUNT_OPERATION_SCOPES, "user-create", `${DIRECTORY_BASE}users`,
        { method: "POST", body: JSON.stringify({ primaryEmail, name: { givenName: inputs.givenName, familyName: inputs.familyName },
          orgUnitPath: inputs.orgUnitPath, suspended: inputs.suspended, password: randomBytes(32).toString("base64url"), changePasswordAtNextLogin: true }) }, [409]);
      id = inserted.data?.id;
      if (!id && inserted.status === 409) id = (await googleRequest<{ id?: string }>(inputs, ACCOUNT_OPERATION_SCOPES, "user-get", `${userUrl(primaryEmail)}?projection=full`)).data?.id;
      created = inserted.status !== 409;
    }
  }
  if (!id) throw new Error("google-workspace-user-identity-unavailable");
  await googleRequest(inputs, ACCOUNT_OPERATION_SCOPES,
    "user-update", userUrl(id), { method: "PATCH", body: JSON.stringify({ primaryEmail, name: { givenName: inputs.givenName,
      familyName: inputs.familyName }, orgUnitPath: inputs.orgUnitPath, suspended: inputs.suspended }) });
  const user = await readUser(inputs, id);
  const observedEmail = user?.data?.id === id ? user.data.primaryEmail : undefined;
  const groups = normalizeGroups(inputs.groups);
  const removedGroups = normalizeGroups(old?.groups ?? []).filter((group) => !groups.includes(group));
  const skus = normalizeSkus(inputs.licenseSkus);
  const removedSkus = normalizeSkus(old?.licenseSkus ?? []).filter((candidate) =>
    !skus.some((sku) => sku.productId === candidate.productId && sku.skuId === candidate.skuId));

  for (const group of groups) {
    const member = await readEvidence(inputs, ACCOUNT_OPERATION_SCOPES, membershipUrl(group, id));
    if (member?.status === 404 && observedEmail) await googleRequest(inputs, ACCOUNT_OPERATION_SCOPES, "membership-create",
      `${groupUrl(group)}/members`, { method: "POST", body: JSON.stringify({ email: observedEmail, role: "MEMBER" }) }, [409]);
  }
  for (const group of removedGroups)
    await googleRequest(inputs, ACCOUNT_OPERATION_SCOPES, "membership-delete", membershipUrl(group, id), { method: "DELETE" }, [404]);

  if (observedEmail) {
    for (const sku of skus) {
      const assignment = await readEvidence(inputs, ACCOUNT_OPERATION_SCOPES, licenseUrl(sku, observedEmail));
      if (assignment?.status === 404) await googleRequest(inputs, ACCOUNT_OPERATION_SCOPES, "license-create", licenseCollectionUrl(sku),
        { method: "POST", body: JSON.stringify({ userId: observedEmail }) }, [409]);
    }
    for (const sku of removedSkus)
      await googleRequest(inputs, ACCOUNT_OPERATION_SCOPES, "license-delete", licenseUrl(sku, observedEmail), { method: "DELETE" }, [404]);
  }
  const stored = { ...inputs, primaryEmail, groups, licenseSkus: skus,
    accountCreated: created || old?.accountCreated === true };
  return { id, outs: { ...stored, ...await observeAccount(stored, id, user, removedGroups, removedSkus) } };
}

export class GoogleWorkspaceAccountProvider implements pulumi.dynamic.ResourceProvider {
  async create(inputs: AccountInputs) { return reconcileAccount(inputs); }
  async update(id: string, olds: AccountStoredProps, news: AccountInputs) { return reconcileAccount(news, id, olds); }
  async diff(_id: string, olds: AccountInputs, news: AccountInputs) {
    return { changes: JSON.stringify(olds) !== JSON.stringify(news), replaces: olds.domain !== news.domain || olds.customerId !== news.customerId ? ["domain"] : [] };
  }
  async read(id: string, props: AccountStoredProps) {
    const user = await readUser(props, id);
    if (user?.status === 404) return { id: undefined, props: {} };
    return { id, props: { ...props, ...await observeAccount(props, id, user) } };
  }
  async delete(id: string, props: AccountInputs) {
    const user = await readUser(props, id);
    if (user?.status === 404) return;
    const email = user?.data?.id === id ? user.data.primaryEmail : undefined;
    if (!email) throw new Error("google-workspace-deallocation-identity-unavailable");
    const standing = await observeAccount(props, id, user);
    // Refuse to complete cessation if access or entitlement evidence could not be read.
    if (standing.entitlementEvidenceUnavailable)
      throw new Error("google-workspace-deallocation-standing-unavailable");
    for (const group of standing.groupMemberships)
      await googleRequest(props, ACCOUNT_OPERATION_SCOPES, "membership-delete", membershipUrl(group, id), { method: "DELETE" }, [404]);
    for (const sku of standing.licenseAssignments)
      await googleRequest(props, ACCOUNT_OPERATION_SCOPES, "license-delete", licenseUrl(sku, email), { method: "DELETE" }, [404]);
    await googleRequest(props, ACCOUNT_OPERATION_SCOPES, "user-suspend", userUrl(id), { method: "PATCH", body: JSON.stringify({ suspended: true }) }, [404]);
  }
}

export class GoogleWorkspaceDomainResource extends pulumi.dynamic.Resource {
  public readonly convergenceStanding!: pulumi.Output<"converged" | "pending">;
  public readonly convergenceReason!: pulumi.Output<string | null>;
  public readonly externalCustomerId!: pulumi.Output<string>; public readonly externalGroupIds!: pulumi.Output<Record<string, string>>;
  public readonly orgUnitBase!: pulumi.Output<string>;
  constructor(name: string, args: {
    domain: pulumi.Input<string>; customerId: pulumi.Input<string>;
    orgUnitBase: pulumi.Input<string>; ownedGroups: pulumi.Input<OwnedGroup[]>;
    serviceAccountKey: pulumi.Input<string>; adminSubject: pulumi.Input<string>;
  }, opts?: pulumi.CustomResourceOptions) {
    super(new GoogleWorkspaceDomainProvider(), name, { ...args, serviceAccountKey: pulumi.secret(args.serviceAccountKey),
      externalCustomerId: undefined, externalGroupIds: undefined, convergenceStanding: undefined, convergenceReason: undefined }, { ...opts,
      additionalSecretOutputs: [...(opts?.additionalSecretOutputs ?? []), "serviceAccountKey"] });
  }
}
export class GoogleWorkspaceAccountResource extends pulumi.dynamic.Resource {
  public readonly convergenceStanding!: pulumi.Output<"converged" | "pending">;
  public readonly convergenceReason!: pulumi.Output<string | null>;
  public readonly externalPrincipalId!: pulumi.Output<string>; public readonly externalPrimaryEmail!: pulumi.Output<string | null>;
  public readonly accountStanding!: pulumi.Output<"active" | "suspended" | null>;
  public readonly groupMemberships!: pulumi.Output<string[]>; public readonly licenseAssignments!: pulumi.Output<LicenseSku[]>;
  public readonly commercialStanding!: pulumi.Output<"seat" | null>;
  public readonly observedOrgUnitPath!: pulumi.Output<string | null>;
  constructor(name: string, args: {
    domain: pulumi.Input<string>; customerId: pulumi.Input<string>;
    orgUnitBase: pulumi.Input<string>; ownedGroupEmails: pulumi.Input<string[]>;
    primaryEmail: pulumi.Input<string>; givenName: pulumi.Input<string>;
    familyName: pulumi.Input<string>; orgUnitPath: pulumi.Input<string>;
    groups: pulumi.Input<string[]>; licenseSkus: pulumi.Input<LicenseSku[]>;
    suspended: pulumi.Input<boolean>; serviceAccountKey: pulumi.Input<string>;
    adminSubject: pulumi.Input<string>;
  }, opts?: pulumi.CustomResourceOptions) {
    super(new GoogleWorkspaceAccountProvider(), name, { ...args, serviceAccountKey: pulumi.secret(args.serviceAccountKey),
      externalPrincipalId: undefined, externalPrimaryEmail: undefined, accountStanding: undefined, groupMemberships: undefined,
      licenseAssignments: undefined, commercialStanding: undefined, observedOrgUnitPath: undefined,
      convergenceStanding: undefined, convergenceReason: undefined }, { ...opts,
      additionalSecretOutputs: [...(opts?.additionalSecretOutputs ?? []), "serviceAccountKey"] });
  }
}

const integration = new OrganizationIntegration({ metadata: { category: "productivity-suite", external_container: "verified-domain", member_allocation: "account-custody" },
  configurationSchema, memberScopeSchema, outputSchema });

integration.implement(declaration, { stateSchema,
  provision: async ({ $, configuration, state, provider }) => {
    const domainName = pulumi.output(configuration.domain).apply((domain) => domain.toLowerCase());
    const ownedGroups = pulumi.output(configuration.ownedGroups).apply((groups) =>
      groups.map((group) => ({ ...group, email: normalizeEmail(group.email) }))
        .sort((a, b) => a.email.localeCompare(b.email)));
    const customerId = pulumi.output(configuration.customerId).apply((id) => id ?? DEFAULT_CUSTOMER_ID);
    const domain = new GoogleWorkspaceDomainResource($`domain`, { domain: domainName, customerId,
      orgUnitBase: configuration.orgUnitBase, ownedGroups, serviceAccountKey: provider.GOOGLE_SA_KEY, adminSubject: provider.GOOGLE_ADMIN_SUBJECT });
    state.domain = pulumi.output(domainName); state.customerId = domain.externalCustomerId;
    state.orgUnitBase = pulumi.output(configuration.orgUnitBase); state.ownedGroupIds = domain.externalGroupIds;
    return { externalDomain: pulumi.output(domainName), externalCustomerId: domain.externalCustomerId, externalGroupIds: domain.externalGroupIds,
      externalPrincipalId: pulumi.output(null), externalPrimaryEmail: pulumi.output(null), accountStanding: pulumi.output(null),
      orgUnitPath: pulumi.output(null), groupMemberships: pulumi.output([]), licenseAssignments: pulumi.output([]), commercialStanding: pulumi.output(null),
      convergenceStanding: domain.convergenceStanding, convergenceReason: pulumi.output(domain.convergenceReason).apply((reason) => reason ?? undefined) };
  },
  provisionMember: async ({ $, memberScope: allocation, state, provider }) => {
    const account = new GoogleWorkspaceAccountResource($`member`, { domain: state.domain, customerId: state.customerId,
      orgUnitBase: state.orgUnitBase, ownedGroupEmails: pulumi.output(state.ownedGroupIds).apply((groupIds) => Object.keys(groupIds)),
      primaryEmail: pulumi.output(allocation.primaryEmail).apply(normalizeEmail),
      givenName: allocation.givenName, familyName: allocation.familyName, orgUnitPath: allocation.orgUnitPath,
      groups: pulumi.output(allocation.groups).apply(normalizeGroups),
      licenseSkus: pulumi.output(allocation.licenseSkus).apply(normalizeSkus), suspended: allocation.suspended,
      serviceAccountKey: provider.GOOGLE_SA_KEY, adminSubject: provider.GOOGLE_ADMIN_SUBJECT });
    return { externalDomain: pulumi.output(state.domain), externalCustomerId: pulumi.output(state.customerId), externalGroupIds: pulumi.output(state.ownedGroupIds),
      externalPrincipalId: account.externalPrincipalId, externalPrimaryEmail: account.externalPrimaryEmail, accountStanding: account.accountStanding,
      orgUnitPath: account.observedOrgUnitPath, groupMemberships: account.groupMemberships, licenseAssignments: account.licenseAssignments,
      commercialStanding: account.commercialStanding,
      convergenceStanding: account.convergenceStanding, convergenceReason: pulumi.output(account.convergenceReason).apply((reason) => reason ?? undefined) };
  },
}, ["account-custody", "access-group-stewardship", "entitlement-assignment"] as const);

export default integration;
