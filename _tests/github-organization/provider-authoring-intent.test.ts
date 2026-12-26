// sdlc:claim rel:env:code-host=provider-authoring-intent=providers
import { expect, test } from "bun:test";
import { loadGithubProvider } from "./load-github-organization";

test("admits the authored github acquisition dialect", async () => {
  const declaration = (await loadGithubProvider()).default;
  expect(declaration.label).toBe("github");
  expect([...declaration.declaredCapabilities].sort()).toEqual([
    "organization-membership-invitations",
    "organization-settings",
    "release-publish",
    "repository-collaborator-administration",
  ]);
  expect(declaration.acquisition).toMatchObject({
    method: "authorization-code",
    clientShape: "confidential",
    scopes: {
      "organization-membership-invitations": ["admin:org"],
      "organization-settings": ["admin:org"],
      "release-publish": ["repo"],
      "repository-collaborator-administration": ["repo"],
    },
  });
});
