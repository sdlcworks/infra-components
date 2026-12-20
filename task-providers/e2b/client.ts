import { CommandExitError, FileNotFoundError, NotFoundError, Sandbox, Template } from "e2b";
import type { E2bConfiguration, E2bCredentials } from "./schemas";

export type E2bTemplateFacts = {
  templateId: string;
  names: string[];
  buildStatus: string;
  buildId: string | null;
  cpuCount: number | null;
  memoryMB: number | null;
  diskSizeMB: number | null;
  envdVersion: string | null;
};

export type E2bSandboxFacts = {
  sandboxId: string;
  templateId: string;
  state: "running" | "paused";
  metadata: Record<string, string>;
  startedAt: string;
  endAt: string;
  cpuCount: number;
  memoryMB: number;
};

export type E2bCreateDemand = {
  template: string;
  idempotencyKey: string;
  metadata: Record<string, string>;
  timeoutMs: number;
  onTimeout: "pause" | "kill";
};

export type E2bExecution = { exitCode: number; stdout: string; stderr: string };

export type E2bPort = {
  template(name: string): Promise<E2bTemplateFacts | null>;
  create(demand: E2bCreateDemand): Promise<string>;
  find(metadata: Record<string, string>): Promise<E2bSandboxFacts[]>;
  info(sandboxId: string): Promise<E2bSandboxFacts | null>;
  setTimeout(sandboxId: string, timeoutMs: number): Promise<void>;
  pause(sandboxId: string): Promise<void>;
  resume(sandboxId: string, timeoutMs: number): Promise<void>;
  kill(sandboxId: string): Promise<boolean>;
  write(sandboxId: string, files: Array<{ path: string; data: Uint8Array }>): Promise<void>;
  read(sandboxId: string, path: string): Promise<Uint8Array | null>;
  exec(sandboxId: string, command: string): Promise<E2bExecution>;
};

const facts = (info: any): E2bSandboxFacts => ({
  sandboxId: String(info.sandboxId),
  templateId: String(info.templateId),
  state: info.state === "paused" ? "paused" : "running",
  metadata: { ...(info.metadata ?? {}) },
  startedAt: new Date(info.startedAt).toISOString(),
  endAt: new Date(info.endAt).toISOString(),
  cpuCount: Number(info.cpuCount),
  memoryMB: Number(info.memoryMB),
});

const ROOT = "root";

export function createE2bPort(configuration: E2bConfiguration, credentials: E2bCredentials): E2bPort {
  const connection = {
    apiKey: credentials.api_key,
    domain: configuration.api.domain,
    requestTimeoutMs: configuration.api.requestTimeoutMilliseconds,
  };
  const handles = new Map<string, Promise<Sandbox>>();
  const handle = (sandboxId: string) => {
    let opened = handles.get(sandboxId);
    if (!opened) {
      opened = Sandbox.connect(sandboxId, connection);
      opened.catch(() => handles.delete(sandboxId));
      handles.set(sandboxId, opened);
    }
    return opened;
  };
  return {
    async template(name) {
      try {
        const detail = await Template.getInfo(name, connection);
        const build = detail.defaultBuild;
        return {
          templateId: detail.templateId,
          names: detail.names,
          buildStatus: String(build?.status ?? detail.buildStatus),
          buildId: build?.buildId ?? null,
          cpuCount: build?.cpuCount ?? null,
          memoryMB: build?.memoryMB ?? null,
          diskSizeMB: build?.diskSizeMB ?? null,
          envdVersion: build?.envdVersion ?? null,
        };
      } catch (error) {
        if (error instanceof NotFoundError) return null;
        throw error;
      }
    },
    async create(demand) {
      const sandbox = await Sandbox.create(demand.template, {
        ...connection,
        idempotencyKey: demand.idempotencyKey,
        metadata: demand.metadata,
        timeoutMs: demand.timeoutMs,
        allowInternetAccess: true,
        lifecycle: { onTimeout: demand.onTimeout },
      });
      handles.set(sandbox.sandboxId, Promise.resolve(sandbox));
      return sandbox.sandboxId;
    },
    async find(metadata) {
      const paginator = Sandbox.list({ ...connection, query: { metadata, state: ["running", "paused"] } });
      const found: E2bSandboxFacts[] = [];
      while (paginator.hasNext) found.push(...(await paginator.nextItems()).map(facts));
      return found;
    },
    async info(sandboxId) {
      try {
        return facts(await Sandbox.getInfo(sandboxId, connection));
      } catch (error) {
        if (error instanceof NotFoundError) return null;
        throw error;
      }
    },
    async setTimeout(sandboxId, timeoutMs) {
      await Sandbox.setTimeout(sandboxId, timeoutMs, connection);
    },
    async pause(sandboxId) {
      handles.delete(sandboxId);
      await Sandbox.pause(sandboxId, connection);
    },
    async resume(sandboxId, timeoutMs) {
      const sandbox = Sandbox.connect(sandboxId, { ...connection, timeoutMs });
      handles.set(sandboxId, sandbox);
      await sandbox;
    },
    async kill(sandboxId) {
      handles.delete(sandboxId);
      return Sandbox.kill(sandboxId, connection);
    },
    async write(sandboxId, files) {
      const sandbox = await handle(sandboxId);
      await sandbox.files.write(files.map(({ path, data }) => ({ path, data: new Uint8Array(data).buffer as ArrayBuffer })), { user: ROOT });
    },
    async read(sandboxId, path) {
      const sandbox = await handle(sandboxId);
      try {
        return await sandbox.files.read(path, { format: "bytes", user: ROOT });
      } catch (error) {
        if (error instanceof FileNotFoundError) return null;
        throw error;
      }
    },
    async exec(sandboxId, command) {
      const sandbox = await handle(sandboxId);
      try {
        const result = await sandbox.commands.run(command, { user: ROOT, timeoutMs: configuration.api.requestTimeoutMilliseconds });
        return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        if (error instanceof CommandExitError) return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
        throw error;
      }
    },
  };
}
