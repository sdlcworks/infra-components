import type { KeyObject } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { HarnessObserver } from "./activity/harness.ts";
import { IdlenessWindow } from "./activity/idleness.ts";
import { observeTerminal } from "./activity/terminal.ts";
import type { SupervisorChannel } from "./channel/lane.ts";
import { createS3Channel } from "./channel/s3-lane.ts";
import { GitCredentialStore } from "./code-host/credentials.ts";
import { UnavailableConsumption, type ConsumptionReader } from "./cognition/consumption.ts";
import { type ProviderInstanceSeeder } from "./cognition/seed.ts";
import { ServiceEnvSeeder } from "./cognition/env-seeder.ts";
import { CommandConsumer, dispatch, type CommandContext } from "./commands.ts";
import { CALLBACK_TARGET_DIR, COMMAND_POLL_MILLISECONDS, loadConfig, ORCHESTRATION_TOKEN_TIMEOUT_MS, STATE_DIR, type SupervisorConfig } from "./config.ts";
import { mintPairing } from "./pairing/mint.ts";
import { bindEnvironmentKey, obtainEnvironmentKey } from "./pairing/seal.ts";
import type { Signal } from "./protocol.ts";
import { startCallbackRelay } from "./relay/callback.ts";
import { SeatKeeper } from "./seat/keeper.ts";
import { readOrchestration } from "./t3/orchestration.ts";
import { deployPolicy, policyServed, recordPolicyServed } from "./t3/policy.ts";
import {
  configureAndStart, ensureInstalled, findUser, healthy, privateAddress, READINESS_TIMEOUT_SECONDS, region, runAsUser,
  runExecutable, runExecutableBytes, runT3, runUserScript, seedFoundingThread, seedMemberHarnessDefaults,
  startFoundingThread, stopService, type InstalledTooling,
} from "./t3/service.ts";
import { TestimonyState } from "./testimony.ts";

const SIGTERM_GRACE_MILLISECONDS = 30_000;

type SupervisorDependencies = {
  bootId: string;
  environmentKey: { publicKey: string; privateKey: KeyObject };
  channel: SupervisorChannel;
  seeder: ProviderInstanceSeeder;
  codeHost?: GitCredentialStore;
  seats?: (testimony: TestimonyState) => Pick<SeatKeeper, "accept">;
  consumption: ConsumptionReader;
  install: () => Promise<InstalledTooling | void>;
  installMcp?: () => Promise<void>;
  address: () => Promise<string>;
  serve: (host: string) => Promise<void>;
  stopService: () => Promise<void>;
  startRelay: (host: string) => Promise<() => Promise<void>>;
  readOrchestration: (host: string, now: number) => Promise<Signal>;
  observeTerminal: (now: number) => Promise<Signal>;
  observeHarness: (now: number) => Promise<Signal>;
  mint: CommandContext["mint"];
  sync: () => Promise<void>;
  startCancel: (graceMilliseconds: number) => void;
  now: () => number;
  wait: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  report: (reason: string) => void;
};

export async function runSupervisor(config: SupervisorConfig, deps: SupervisorDependencies): Promise<void> {
  const { channel, now, wait, signal } = deps;
  const testimony = new TestimonyState(deps.bootId, config.t3Version, deps.environmentKey.publicKey);
  const idleness = new IdlenessWindow(config.restHorizonSeconds, config.activityPollSeconds);
  const inbox = new CommandConsumer();
  let host: string | null = null;
  let closeRelay: (() => Promise<void>) | undefined;
  let installed = false;
  let paused = false;
  let cancelling = false;
  let lastSignature: string | undefined;
  let lastReportedAt = -Infinity;
  let nextSample = -Infinity;
  let nextEstablish = -Infinity;
  let sampling: Promise<void> | undefined;
  let sampleEpoch = 0;
  let mcpInstalled = false;
  let nextMcp = -Infinity;
  let mcpAttempt: Promise<void> | undefined;
  let adeUnavailable = 0;
  const ADE_UNAVAILABLE_TICKS = 2;
  let running = true;
  let publishing: Promise<void> = Promise.resolve();
  const ESTABLISH_RETRY_MILLISECONDS = 30_000;

  const publish = (force = true): Promise<void> => {
    const write = publishing.then(() => publishNow(force));
    publishing = write.catch(() => {});
    return write;
  };

  const publishNow = async (force: boolean): Promise<void> => {
    const time = now();
    testimony.expireCodeHost(time);
    const signature = testimony.signature();
    if (!force && signature === lastSignature && time >= lastReportedAt &&
        time - lastReportedAt < config.heartbeatSeconds * 1000) return;
    await channel.writeTestimony(testimony.snapshot(time));
    lastSignature = signature;
    lastReportedAt = time;
  };

  const establish = async (): Promise<void> => {
    try {
      if (!installed) {
        const tooling = await deps.install();
        testimony.tooling = { ...testimony.tooling, sdlcCli: tooling?.sdlcCli ?? "absent" };
        installed = true;
      }
      const address = await deps.address();
      if (address !== host || testimony.readiness.state !== "ready") {
        await deps.serve(address);
        if (address !== host || !closeRelay) {
          const close = await deps.startRelay(address);
          await closeRelay?.();
          closeRelay = close;
        }
        host = address;
        testimony.readiness = {
          ...testimony.readiness, state: "ready", listen: { host, adePort: config.adePort, relayPort: config.relayPort },
        };
        idleness.setReady(true);
        adeUnavailable = 0;
      }
    } catch (error) {
      sampleEpoch++;
      testimony.readiness = { ...testimony.readiness, state: "degraded", listen: null };
      idleness.setReady(false);
      testimony.clearActivity();
      throw error;
    }
  };

  const ctx: CommandContext = {
    testimony, idleness, seeder: deps.seeder, codeHost: deps.codeHost, seats: deps.seats?.(testimony), now,
    privateKey: deps.environmentKey.privateKey,
    setPaused(next) {
      const previous = paused;
      paused = next;
      return previous;
    },
    sync: deps.sync, writeTestimony: publish,
    resume: async () => { sampleEpoch++; await establish(); nextSample = -Infinity; },
    startCancel(graceMilliseconds) {
      if (!cancelling) deps.startCancel(graceMilliseconds);
      cancelling = true;
    },
    stopService: deps.stopService,
    mint: deps.mint,
    writePairingObject: (commandId, body) => channel.writePairingObject(commandId, body),
  };

  const publishWithRetry = async (until?: AbortSignal): Promise<void> => {
    while (!until?.aborted) {
      try {
        await publish();
        return;
      } catch {
        deps.report("testimony-unavailable");
        await wait(COMMAND_POLL_MILLISECONDS, until);
      }
    }
  };

  const sample = async (address: string): Promise<void> => {
    const epoch = sampleEpoch;
    const observationTime = now();
    const [orchestration, terminal, harness] = await Promise.all([
      deps.readOrchestration(address, observationTime), deps.observeTerminal(observationTime), deps.observeHarness(observationTime),
    ]);
    const instanceIds = testimony.cognition.instances.filter(instance => instance.status === "configured").map(instance => instance.instanceId);
    const usage = await deps.consumption.read(instanceIds).catch(() => ({ observability: "unavailable" as const, byInstance: {} }));
    if (!running || cancelling || paused || epoch !== sampleEpoch || host !== address || testimony.readiness.state !== "ready") return;
    adeUnavailable = orchestration.reason === "t3-unavailable" ? adeUnavailable + 1 : 0;
    if (adeUnavailable >= ADE_UNAVAILABLE_TICKS) {
      adeUnavailable = 0;
      sampleEpoch++;
      testimony.readiness = { ...testimony.readiness, state: "degraded", listen: null };
      idleness.setReady(false);
      testimony.clearActivity();
      nextEstablish = -Infinity;
      deps.report("ade-unavailable");
      await publish().catch(() => deps.report("testimony-unavailable"));
      return;
    }
    testimony.activity = { orchestration, terminal, harness, ...idleness.observe(observationTime, orchestration, terminal, harness) };
    testimony.restElection = idleness.election(observationTime);
    testimony.recordConsumption(usage, observationTime);
    nextSample = observationTime + config.activityPollSeconds * 1000;
    await publish(false).catch(() => deps.report("testimony-unavailable"));
  };

  const startSample = (address: string): void => {
    sampling = sample(address)
      .catch(() => {
        deps.report("activity-unavailable");
        nextSample = now() + config.activityPollSeconds * 1000;
      })
      .finally(() => { sampling = undefined; });
  };

  try {
    await publishWithRetry(signal);
    if (!signal?.aborted) {
      try {
        await establish();
      } catch {
        deps.report("ade-start-unavailable");
      }
      try {
        await publish(false);
      } catch {
        deps.report("testimony-unavailable");
      }
    }

    while (!cancelling) {
      if (signal?.aborted) {
        const ack = await dispatch({
          version: 1, commandId: "signal-sigterm", kind: "cancel", graceMilliseconds: SIGTERM_GRACE_MILLISECONDS,
        }, "realization", ctx);
        testimony.acknowledge(ack);
        break;
      }
      try {
        const deliveries = await channel.readCommands(inbox.afterSequence);
        for (const delivery of deliveries) {
          if (signal?.aborted) break;
          const ack = await inbox.consume(delivery, ctx);
          if (cancelling) break;
          if (ack) await publish().catch(() => deps.report("testimony-unavailable"));
        }
      } catch {
        deps.report("commands-unavailable");
      }
      if (cancelling) break;
      if (signal?.aborted) continue;
      if (!paused && testimony.readiness.state !== "ready" && now() >= nextEstablish) {
        try {
          await establish();
        } catch {
          deps.report("ade-start-unavailable");
        }
        nextEstablish = now() + ESTABLISH_RETRY_MILLISECONDS;
      }
      if (!sampling && !paused && host !== null && testimony.readiness.state === "ready" && now() >= nextSample) {
        startSample(host);
      }
      if (deps.installMcp && !mcpInstalled && !mcpAttempt && !paused && testimony.readiness.state === "ready" && now() >= nextMcp) {
        mcpAttempt = deps.installMcp()
          .then(() => {
            mcpInstalled = true;
            testimony.tooling = { ...testimony.tooling, session: "active", mcp: "installed" };
          }, () => { nextMcp = now() + config.heartbeatSeconds * 1000; })
          .finally(() => { mcpAttempt = undefined; });
      }
      try {
        await publish(false);
      } catch {
        deps.report("testimony-unavailable");
      }
      await wait(COMMAND_POLL_MILLISECONDS, signal);
    }

    await publishWithRetry();
  } finally {
    running = false;
    await closeRelay?.();
  }
}

async function main(): Promise<void> {
  const config = loadConfig(process.env, path => readFileSync(path, "utf8"));
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const user = findUser(config.devboxUser);
  if (!user.uid) throw new Error("supervisor-user-privileged");
  const environmentKey = await obtainEnvironmentKey(STATE_DIR, process.env.SDLC_TASK_RUN_ID ?? "");
  await bindEnvironmentKey(STATE_DIR, process.env.SDLC_TASK_RUN_ID ?? "", environmentKey.publicKey);

  const termination = new AbortController();
  let deadline: NodeJS.Timeout | undefined;
  const startCancel = (grace: number): void => { deadline ??= setTimeout(() => process.exit(0), grace); };
  const term = (): void => { startCancel(SIGTERM_GRACE_MILLISECONDS); termination.abort(); };
  process.once("SIGTERM", term);
  const wait = async (ms: number, signal?: AbortSignal): Promise<void> => {
    await delay(ms, undefined, { signal }).catch((error: unknown) => {
      if (!signal?.aborted) throw error;
    });
  };
  const report = (reason: string): void => { process.stderr.write("ade-supervisor " + reason + "\n"); };
  try {
    let awsRegion: string | undefined;
    while (!awsRegion && !termination.signal.aborted) {
      try {
        awsRegion = await region(fetch);
      } catch {
        report("carriage-region-unavailable");
        await wait(COMMAND_POLL_MILLISECONDS, termination.signal);
      }
    }
    if (!awsRegion) return;
    const codeHost = new GitCredentialStore(await mkdtemp("/run/sdlc-code-host-"), user.uid);
    const harnessObserver = new HarnessObserver({ uid: user.uid, activityPollSeconds: config.activityPollSeconds });
    try {
      await codeHost.install(args => runAsUser(config, user, runExecutable, config.binGit, args));
      await runSupervisor(config, {
        bootId, environmentKey, channel: createS3Channel(config, awsRegion),
        seeder: new ServiceEnvSeeder(config, user, runExecutable, async () => {
          await runAsUser(config, user, runExecutable, config.binSystemctl, ["--user", "restart", "t3code.service"], 90_000);
          const address = await privateAddress(fetch);
          const deadline = Date.now() + READINESS_TIMEOUT_SECONDS * 1000;
          while (!await healthy(address, config.adePort, fetch)) {
            if (Date.now() >= deadline) throw new Error("t3-readiness-timeout");
            await wait(1000);
          }
        }), codeHost, consumption: new UnavailableConsumption(),
        seats: testimony => new SeatKeeper({
          stateDir: STATE_DIR, environmentPublicKey: environmentKey.publicKey, now: Date.now,
          witness: witness => testimony.witnessSeat(witness), report,
          machine: {
            home: user.home,
            userScript: (script, args, timeout) => runUserScript(config, user, runExecutable, script, args, timeout),
            git: (args, timeout, principal) => runAsUser(config, user, runExecutable, "/usr/bin/env", [
              "GIT_TERMINAL_PROMPT=0", ...(principal === undefined ? [] : ["SDLC_CODE_HOST_PRINCIPAL=" + principal]), config.binGit, ...args,
            ], timeout),
            credential: principal => codeHost.standing(principal, Date.now()),
          },
          editor: {
            origin() {
              const listen = testimony.readiness.state === "ready" ? testimony.readiness.listen : null;
              return listen ? "http://" + listen.host + ":" + listen.adePort : null;
            },
            healthy: origin => healthy(new URL(origin).hostname, Number(new URL(origin).port), fetch),
            t3: (args, timeout) => runT3(config, user, runExecutable, args, timeout),
            fetch,
            socket: url => new WebSocket(url),
          },
        }),
        install: async () => {
          const tooling = await ensureInstalled(config, user, { run: runExecutable });
          await seedMemberHarnessDefaults(config, user, runExecutable).catch(() => report("harness-defaults-unseeded"));
          return tooling;
        },
        installMcp: async () => {
          await runAsUser(config, user, runExecutable, "/usr/bin/env", ["sdlc", "mcp", "install", "--harness", "all"], 120_000);
        },
        address: () => privateAddress(fetch),
        async serve(host) {
          const policy = await deployPolicy({
            check: async staged => { await runT3(config, user, runExecutable, ["policy", "check", staged], 30_000); },
          }).catch(() => {
            report("t3-policy-unavailable");
            return null;
          });
          const restart = policy !== null && !await policyServed(STATE_DIR, policy);
          await configureAndStart(config, user, host, { run: runExecutable, fetch }, restart);
          if (restart && policy !== null) await recordPolicyServed(STATE_DIR, policy);
          await seedFoundingThread(config.foundingBrief, STATE_DIR, brief => startFoundingThread(config, user, runExecutable, brief))
            .catch(() => report("founding-thread-seed-unavailable"));
        },
        stopService: () => stopService(config, user, runExecutable).finally(() => codeHost.clear()),
        async startRelay(host) {
          const targetDir = user.name === "devbox" && user.home === "/home/devbox"
            ? CALLBACK_TARGET_DIR : join(user.home, ".sdlc/conveyed-callbacks");
          await runAsUser(config, user, runExecutable, "/usr/bin/install", ["-d", "-m", "0700", targetDir], 30_000)
            .catch(() => report("callback-target-unprepared"));
          const server = await startCallbackRelay({ host, port: config.relayPort, targetUid: user.uid, targetDir });
          server.on("error", () => report("callback-relay-unavailable"));
          return () => new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
            server.closeAllConnections();
          });
        },
        readOrchestration: (host, now) => readOrchestration({ host, port: config.adePort, fetch, runT3: args => runT3(config, user, runExecutable, args, ORCHESTRATION_TOKEN_TIMEOUT_MS) }, now),
        observeTerminal: now => observeTerminal({
          bootId,
          async listClients(uid, socket) {
            const list = await runAsUser(config, findUser(uid), runExecutable, "/usr/bin/tmux", ["-S", socket, "list-clients", "-F", "#{client_activity}"]);
            return list.trim() ? list.trim().split("\n").map(line => Number(line) * 1000) : [];
          },
        }, now),
        observeHarness: now => harnessObserver.observe(now),
        mint: (ttl, label) => mintPairing(ttl, label, args => runT3(config, user, runExecutableBytes, args, 60_000)),
        sync: async () => { await runExecutable(config.binSync, [], 30_000); },
        startCancel, now: Date.now, wait, signal: termination.signal, report,
      });
    } finally {
      await codeHost.clear();
    }
  } finally {
    clearTimeout(deadline);
    process.removeListener("SIGTERM", term);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    const reason = error instanceof Error && error.message === "environment-key-conflict" ? error.message : "startup-failed";
    const outputPath = process.env.SDLC_TASK_OUTPUT_PATH;
    if (outputPath) {
      try {
        writeFileSync(outputPath, JSON.stringify({
          fatal: String(error instanceof Error ? error.stack ?? error.message : error).slice(0, 4000),
        }));
      } catch {}
    }
    process.stderr.write("ade-supervisor " + reason + "\n");
    process.exitCode = 1;
  });
}
