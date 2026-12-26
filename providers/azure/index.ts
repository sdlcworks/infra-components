import { defineProvider } from "@sdlcworks/components";
import type { ProviderCapabilityMap } from "@sdlcworks/providers";
import { z } from "zod";

const ENTRA_AUTHORIZATION_URL = "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize";
const ENTRA_TOKEN_URL = "https://login.microsoftonline.com/organizations/oauth2/v2.0/token";
const AZURE_DEVOPS_DELEGATED_SCOPE = "499b84ac-1321-427f-aa17-267ca6975798/.default";
const AZURE_DEVOPS_ACCOUNTS_URL = "https://app.vssps.visualstudio.com/_apis/accounts?memberId=me&api-version=7.1";
const AZURE_DEVOPS_PAT_URL_PREFIX = "https://vssps.dev.azure.com/";
const AZURE_DEVOPS_PAT_PATH = "/_apis/Tokens/Pats?api-version=7.1-preview.1";
const PAT_DISPLAY_NAME = "sdlcworks-package-publish";
const PAT_SCOPE = "vso.packaging_write vso.project";
const PAT_LIFETIME_DAYS = 364;
const DAY_MILLISECONDS = 86_400_000;
const PAT_TOKEN_ERROR_NONE = "none";
const CREDENTIAL_ACQUISITION_REFUSAL = "azure-credential-acquisition-refused";
const ORGANIZATION_DISCOVERY_REFUSAL = "azure-devops-organization-discovery-refused";
const ORGANIZATION_ABSENT = "azure-devops-organization-absent";
const ORGANIZATION_AMBIGUOUS = "azure-devops-organization-ambiguous";
const PAT_MINT_REFUSAL = "azure-devops-pat-mint-refused";
const PROOF_KEY_METHOD = "S256";

const entraTokenSchema = z.object({ access_token: z.string().trim().min(1) }).passthrough();
const accountsSchema = z.object({
  value: z.array(z.object({ accountName: z.string().trim().min(1) }).passthrough()),
}).passthrough();
const patSchema = z.object({
  patToken: z.object({ token: z.string().trim().min(1) }).passthrough(),
  patTokenError: z.literal(PAT_TOKEN_ERROR_NONE),
}).passthrough();

async function readStage<S extends z.ZodType>(
  input: string,
  init: RequestInit,
  shape: S,
): Promise<z.infer<S> | undefined> {
  try {
    const response = await fetch(input, init);
    if (!response.ok) return undefined;
    const parsed = shape.safeParse(await response.json());
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const schema = z.object({ AZURE_DEVOPS_ORG: z.string().min(1), AZURE_DEVOPS_PAT: z.string().min(1) }).passthrough();
export type AzureWorld = z.infer<typeof schema>;

const capabilities = { "package-publish": { description: "Publishes packages to Azure DevOps Artifacts.", validate: async ({ world }: { world: AzureWorld }) => {
    const authorization = btoa(Array.from(
      new TextEncoder().encode(`:${world.AZURE_DEVOPS_PAT}`),
      (byte) => String.fromCharCode(byte),
    ).join(""));
    const response = await fetch(`https://dev.azure.com/${encodeURIComponent(world.AZURE_DEVOPS_ORG)}/_apis/projects?api-version=7.1&$top=1`, { headers: { authorization: `Basic ${authorization}` } });
    return response.ok ? { outcome: "satisfied" } : { outcome: "refused", reason: `azure-devops-auth-${response.status}` };
  } } } satisfies ProviderCapabilityMap<AzureWorld>;

export default defineProvider<"azure", typeof schema, AzureWorld, typeof capabilities>({
  label: "azure",
  credentialRequirement: { schema, elements: {
    AZURE_DEVOPS_ORG: { description: "Azure DevOps organization name.", required: true, confidential: false },
    AZURE_DEVOPS_PAT: { description: "Azure DevOps personal access token.", required: true, confidential: true },
  } },
  initialize: async (material) => {
    const parsed = schema.safeParse(material);
    if (!parsed.success) {
      return { outcome: "refused", reason: "credential-material-nonconforming" };
    }
    return { outcome: "initialized", world: parsed.data };
  },
  capabilities,
  acquisition: {
    method: "authorization-code",
    clientShape: "confidential",
    scopes: { "package-publish": [AZURE_DEVOPS_DELEGATED_SCOPE] },
    constructAuthorizationAddress: (input) => {
      const url = new URL(ENTRA_AUTHORIZATION_URL);
      url.searchParams.set("client_id", input.clientId);
      url.searchParams.set("redirect_uri", input.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("response_mode", "query");
      url.searchParams.set("state", input.state);
      url.searchParams.set("scope", input.scopes.join(" "));
      url.searchParams.set("code_challenge", input.codeChallenge);
      url.searchParams.set("code_challenge_method", PROOF_KEY_METHOD);
      return { outcome: "constructed", authorizationAddress: url.toString() };
    },
    redeem: async (input) => {
      if (input.client.shape !== "confidential") {
        return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      }
      const entra = await readStage(ENTRA_TOKEN_URL, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: input.client.clientId,
          client_secret: input.client.clientSecret,
          grant_type: "authorization_code",
          code: input.code,
          redirect_uri: input.redirectUri,
          code_verifier: input.codeVerifier,
          scope: AZURE_DEVOPS_DELEGATED_SCOPE,
        }),
      }, entraTokenSchema);
      if (entra === undefined) return { outcome: "refused", reason: CREDENTIAL_ACQUISITION_REFUSAL };
      const bearer = `Bearer ${entra.access_token}`;
      const accounts = await readStage(AZURE_DEVOPS_ACCOUNTS_URL, {
        headers: { accept: "application/json", authorization: bearer },
      }, accountsSchema);
      if (accounts === undefined) return { outcome: "refused", reason: ORGANIZATION_DISCOVERY_REFUSAL };
      if (accounts.value.length === 0) return { outcome: "refused", reason: ORGANIZATION_ABSENT };
      if (accounts.value.length > 1) return { outcome: "refused", reason: ORGANIZATION_AMBIGUOUS };
      const organization = accounts.value[0]!.accountName;
      const pat = await readStage(
        `${AZURE_DEVOPS_PAT_URL_PREFIX}${encodeURIComponent(organization)}${AZURE_DEVOPS_PAT_PATH}`,
        {
          method: "POST",
          headers: { accept: "application/json", authorization: bearer, "content-type": "application/json" },
          body: JSON.stringify({
            displayName: PAT_DISPLAY_NAME,
            scope: PAT_SCOPE,
            validTo: new Date(Date.now() + PAT_LIFETIME_DAYS * DAY_MILLISECONDS).toISOString(),
            allOrgs: false,
          }),
        },
        patSchema,
      );
      if (pat === undefined) return { outcome: "refused", reason: PAT_MINT_REFUSAL };
      return {
        outcome: "redeemed",
        material: { AZURE_DEVOPS_ORG: organization, AZURE_DEVOPS_PAT: pat.patToken.token },
      };
    },
  },
});
