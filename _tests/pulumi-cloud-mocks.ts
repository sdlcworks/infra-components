import { mock } from "bun:test";

// Bun's mock.module registry is process-global and last-registration-wins, so
// every suite that stubs @pulumi/* must share ONE registration with the union
// of the classes its members construct — competing per-suite mocks starve each
// other depending on file order. Bun also lacks the V8 closure-serialization
// intrinsics the real @pulumi/pulumi touches at import time, which is why the
// modules are stubbed at all; lifecycle functions are invoked directly with
// fabricated contexts.

export type CapturedResource = {
  name: string;
  args: Record<string, unknown>;
  opts?: Record<string, unknown>;
};

export type CapturedCall = {
  args: Record<string, unknown>;
  opts?: Record<string, unknown>;
};

export const captured: {
  r2Buckets: CapturedResource[];
  r2Domains: CapturedResource[];
  workersScripts: CapturedResource[];
  workersSubdomains: CapturedResource[];
  cloudRunServices: CapturedResource[];
  cloudflareProviders: CapturedResource[];
  dnsRecords: CapturedResource[];
  workerCustomDomains: CapturedResource[];
  gcpResources: (CapturedResource & { kind: string })[];
  dynamicResources: (CapturedResource & { kind: string })[];
  githubProviders: CapturedResource[];
  githubOrganizationSettings: CapturedResource[];
  githubMemberships: CapturedResource[];
  githubRepositoryCollaborators: CapturedResource[];
  gitlabResources: (CapturedResource & { kind: string })[];
  gitlabGroupLookups: CapturedCall[];
  tailscaleResources: (CapturedResource & { kind: string })[];
} = {
  r2Buckets: [],
  r2Domains: [],
  workersScripts: [],
  workersSubdomains: [],
  cloudRunServices: [],
  cloudflareProviders: [],
  dnsRecords: [],
  workerCustomDomains: [],
  gcpResources: [],
  dynamicResources: [],
  githubProviders: [],
  githubOrganizationSettings: [],
  githubMemberships: [],
  githubRepositoryCollaborators: [],
  gitlabResources: [],
  gitlabGroupLookups: [],
  tailscaleResources: [],
};

export function resetCaptured(): void {
  for (const key of Object.keys(captured) as Array<keyof typeof captured>) {
    captured[key] = [];
  }
}

class MockOutput<T = unknown> {
  constructor(readonly value: T) {}

  apply<U>(f: (value: Awaited<T>) => U) {
    if (this.value instanceof Promise) return output(this.value.then(f));
    return output(f(this.value as Awaited<T>));
  }

  async promise(): Promise<T> {
    return this.value;
  }
}

function output<T>(value: T | MockOutput<T>): MockOutput<T> {
  return value instanceof MockOutput ? value : new MockOutput(value);
}

function resolveOutputValue(value: unknown): unknown {
  if (value instanceof MockOutput) return resolveOutputValue(value.value);
  if (Array.isArray(value)) return value.map(resolveOutputValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, resolveOutputValue(entry)]),
    );
  }
  return value;
}

export function resolveOutput<T>(value: T): T {
  return resolveOutputValue(value) as T;
}

class DynamicResource {
  constructor(
    _provider: unknown,
    name: string,
    inputs: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ) {
    captured.dynamicResources.push({
      kind: this.constructor.name,
      name,
      args: inputs,
      opts,
    });
  }
}

mock.module("@pulumi/pulumi", () => ({
  output,
  Output: {
    isInstance: (value: unknown) => value instanceof MockOutput,
    create: output,
  },
  interpolate: (strings: TemplateStringsArray, ...values: unknown[]) =>
    String.raw({ raw: strings }, ...values),
  all: (values: unknown) => output(resolveOutputValue(values)),
  secret: (v: unknown) => v,
  Provider: class {},
  runtime: { isDryRun: () => false },
  dynamic: { Resource: DynamicResource },
}));

class GithubResource {
  id: MockOutput<string>;

  constructor(
    collection: CapturedResource[],
    name: string,
    args: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ) {
    this.id = output(`${name}-external-id`);
    collection.push({ name, args, opts });
  }
}

mock.module("@pulumi/github", () => ({
  Provider: class extends GithubResource {
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      super(captured.githubProviders, name, args, opts);
    }
  },
  OrganizationSettings: class extends GithubResource {
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      super(captured.githubOrganizationSettings, name, args, opts);
    }
  },
  Membership: class extends GithubResource {
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      super(captured.githubMemberships, name, args, opts);
    }
  },
  RepositoryCollaborator: class extends GithubResource {
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      super(captured.githubRepositoryCollaborators, name, args, opts);
    }
  },
}));

class GitlabResource {
  id: MockOutput<string>;

  constructor(
    kind: string,
    name: string,
    args: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ) {
    this.id = output(`${name}-external-id`);
    captured.gitlabResources.push({ kind, name, args, opts });
  }
}

mock.module("@pulumi/gitlab", () => ({
  Provider: class extends GitlabResource {
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      super("Provider", name, args, opts);
    }
  },
  GroupMembership: class extends GitlabResource {
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      super("GroupMembership", name, args, opts);
    }
  },
  ProjectMembership: class extends GitlabResource {
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      super("ProjectMembership", name, args, opts);
    }
  },
  getGroupOutput: (
    args: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ) => {
    captured.gitlabGroupLookups.push({ args, opts });
    return {
      groupId: output(321),
      fullPath: output(String(args.fullPath)),
    };
  },
}));

class TailscaleResource {
  id: MockOutput<string>;

  constructor(
    kind: string,
    name: string,
    args: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ) {
    this.id = output(`${name}-external-id`);
    captured.tailscaleResources.push({ kind, name, args, opts });
  }
}

mock.module("@pulumi/tailscale", () => ({
  Provider: class extends TailscaleResource {
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      super("Provider", name, args, opts);
    }
  },
  TailnetSettings: class extends TailscaleResource {
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      super("TailnetSettings", name, args, opts);
    }
  },
}));

mock.module("@pulumi/cloudflare", () => ({
  Provider: class {
    constructor(name: string, args: Record<string, unknown>) {
      captured.cloudflareProviders.push({ name, args });
    }
  },
  R2Bucket: class { constructor(name: string, args: Record<string,unknown>, opts?: Record<string,unknown>) { captured.r2Buckets.push({name,args,opts}); } },
  R2ManagedDomain: class { domain="public.example.test"; constructor(name: string, args: Record<string,unknown>, opts?: Record<string,unknown>) { captured.r2Domains.push({name,args,opts}); } },
  getZoneOutput: () => ({ zoneId: "zone-1" }),
  DnsRecord: class {
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      captured.dnsRecords.push({ name, args, opts });
    }
  },
  WorkersScript: class {
    id = "worker-id";
    scriptName: unknown;
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      this.scriptName = args.scriptName;
      captured.workersScripts.push({ name, args, opts });
    }
  },
  WorkersScriptSubdomain: class {
    constructor(name: string, args: Record<string, unknown>) {
      captured.workersSubdomains.push({ name, args });
    }
  },
  WorkersRoute: class {},
  WorkersCustomDomain: class {
    constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
      captured.workerCustomDomains.push({ name, args, opts });
    }
  },
}));

class GcpResource {
  id = "gcp-id";
  name: string;
  email = "sa@example.iam.gserviceaccount.com";
  uri = "https://service.example.run.app";
  latestReadyRevision = "rev-1";
  location = "us-central1";
  selfLink = "https://gcp.example/self-link";
  privateKey = "key-json";
  constructor(name: string, args: Record<string, unknown>, opts?: Record<string, unknown>) {
    this.name = name;
    captured.gcpResources.push({ kind: new.target.name, name, args, opts });
    if (name.includes("service")) {
      captured.cloudRunServices.push({ name, args, opts });
    }
  }
}

const gcpKind = (kind: string) => ({ [kind]: class extends GcpResource {} })[kind];

mock.module("@pulumi/gcp", () => ({
  serviceaccount: { Account: gcpKind("Account"), Key: gcpKind("Key") },
  cloudrunv2: { Service: gcpKind("Service"), ServiceIamMember: gcpKind("ServiceIamMember") },
  compute: {
    RegionNetworkEndpointGroup: gcpKind("RegionNetworkEndpointGroup"),
    BackendService: gcpKind("BackendService"),
  },
  projects: { IAMMember: gcpKind("IAMMember") },
  secretmanager: { SecretIamMember: gcpKind("SecretIamMember") },
}));

mock.module("../_internal/gcp-helpers", () => ({
  mintGcpAccessToken: async () => "access-token",
  waitForCloudRunOperation: async () => undefined,
}));

// Permissively typed: the component framework's naming tag carries an
// overloaded signature these tests never exercise beyond template-tag use.
export const namingTag = ((
  strings: TemplateStringsArray,
  ...values: unknown[]
): string => String.raw({ raw: strings }, ...values)) as any;
