// sdlc:claim rel:providers=world-capability-account=env:deployment
import { expect, test } from "bun:test";
import { getPortableAccount } from "../../.js/node_modules/.bun/node_modules/@sdlcworks/providers";
import { loadGithubProvider } from "./load-github-organization";

test("projects github acquisition data while leaving aws hand-supplied", async () => {
  const github = (await loadGithubProvider()).default;
  const aws = (await import("../../providers/aws")).default;
  expect(getPortableAccount(github).acquisition).toEqual({
    method: "authorization-code",
    client_shape: "confidential",
    scopes_by_capability: {
      "organization-membership-invitations": ["admin:org"],
      "organization-settings": ["admin:org"],
      "release-publish": ["repo"],
      "repository-collaborator-administration": ["repo"],
    },
  });
  expect(getPortableAccount(aws)).not.toHaveProperty("acquisition");
});

test("projects every authored acquisition dialect into the portable account", async () => {
  await loadGithubProvider();
  const [slack, gitlab, cloudflare, azure] = await Promise.all([
    import("../../providers/slack"),
    import("../../providers/gitlab"),
    import("../../providers/cloudflare"),
    import("../../providers/azure"),
  ]);
  const confidential = { method: "authorization-code", client_shape: "confidential" } as const;
  expect(getPortableAccount(slack.default).acquisition).toEqual({
    ...confidential,
    scopes_by_capability: {
      "channel-placement": [
        "channels:manage", "channels:read", "groups:read", "groups:write", "users:read", "users:read.email",
      ],
      "mention-group-stewardship": ["usergroups:read", "usergroups:write", "users:read", "users:read.email"],
      "workspace-membership-provisioning": [],
    },
  });
  expect(getPortableAccount(gitlab.default).acquisition).toEqual({
    ...confidential,
    scopes_by_capability: {
      "group-membership-administration": ["api"],
      "project-access-administration": ["api"],
    },
  });
  expect(getPortableAccount(cloudflare.default).acquisition).toEqual({
    ...confidential,
    scopes_by_capability: {
      "d1-database": ["d1.write"],
      "name-registration": ["dns.write", "zone.read"],
      "object-store": ["workers-r2.write"],
      workers: ["workers-routes.write", "workers-scripts.write", "zone.read"],
    },
  });
  expect(getPortableAccount(azure.default).acquisition).toEqual({
    ...confidential,
    scopes_by_capability: { "package-publish": ["499b84ac-1321-427f-aa17-267ca6975798/.default"] },
  });
});
