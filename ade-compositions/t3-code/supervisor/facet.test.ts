// sdlc:claim node:ade-resident-supervisor
import assert from "node:assert/strict";
import { createCipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { commandKey, createFilesystemChannel } from "./channel/lane.ts";
import { UnavailableConsumption } from "./cognition/consumption.ts";
import { parseFacet, UndiscoveredSeeder } from "./cognition/seed.ts";
import { loadConfig } from "./config.ts";
import { runSupervisor } from "./main.ts";
import { IdlenessWindow } from "./activity/idleness.ts";
import { CommandConsumer, dispatch, type CommandContext } from "./commands.ts";
import { TestimonyState } from "./testimony.ts";
import { GitCredentialStore, parseCodeHostFacet } from "./code-host/credentials.ts";
import { bindEnvironmentKey, FACET_BOX_CONTEXT, generateEnvironmentKey, openEnvelope } from "./pairing/seal.ts";
import { FACET_COMMAND_KIND, parseCommand, parseTestimony, type Signal, type SupervisorTestimony } from "./protocol.ts";
import { configureAndStart, ensureInstalled, stopService, type Runner } from "./t3/service.ts";

const qaGoFixture = {
  "privateKey": "MC4CAQAwBQYDK2VuBCIEIGwfoZ3En5PPnqUAymLC1D0qci6LhsMvRP3v7vVfXL48",
  "wrongKey": "MC4CAQAwBQYDK2VuBCIEIFMV7ExPLTKS60K/GwuzX0hg1z//GHoXK84j18qIEnCp",
  "envelopes": [
    {
      "version": 1,
      "commandId": "go-e2-facet",
      "ephemeralPublicKey": "MCowBQYDK2VuAyEAvCF4FU6siEHUaqVgJaN9mBWi+gr/PvbGQqBqtUGrcio=",
      "nonce": "PrRUwjJw0pq4DYA4",
      "ciphertext": "UZpMOqdOgsNTxh1q7rhQ/wSYLEf6cm94R0BGY+YNOhUt2mPUL3k6Qe/t9+d1k3MWlJ/lPg7KFBZt1EFgS1bNp5kH",
      "tag": "aPgHZXGk0/W4MnBXnjOpKg=="
    },
    {
      "version": 1,
      "commandId": "go-e2-facet",
      "ephemeralPublicKey": "MCowBQYDK2VuAyEAdcQNbFJZPsYO3gbmmUKPDK41brYuDNi+Du2Uao/XO20=",
      "nonce": "X0kOGQRMYj3jqLnw",
      "ciphertext": "QKkTzOkSSm4KzXgZ0VUio5sWoY0+NCHKB5+M1EOa9Cm8lLG3L6xVPbXzM2ysx4p2LxEgsT7635OfyypgW1t0WyG+",
      "tag": "rb2UALNlj4yBhxFymLnDIw=="
    }
  ]
};

const expected = [
  { facets: [{ provider: "openrouter", api_key: "test-openrouter" }] },
  { facets: [{ provider: "openrouter", api_key: "test-openrouter" }] },
];
const key = (encoded: string) => createPrivateKey({ key: Buffer.from(encoded, "base64"), format: "der", type: "pkcs8" });
const environmentKey = {
  privateKey: key(qaGoFixture.privateKey),
  publicKey: createPublicKey(key(qaGoFixture.privateKey)).export({ format: "der", type: "spki" }).toString("base64"),
};

test("the QA providedcustody cross-fixture opens both Go envelopes and refuses a wrong key or command ID", () => {
  for (const [index, envelope] of qaGoFixture.envelopes.entries()) {
    const command = parseCommand({ version: 1, kind: FACET_COMMAND_KIND, commandId: envelope.commandId, sealed: envelope });
    assert.equal(command.kind, FACET_COMMAND_KIND);
    const plaintext = openEnvelope(command.sealed, environmentKey.privateKey, command.commandId, FACET_BOX_CONTEXT);
    try {
      assert.equal(plaintext.toString("utf8"), JSON.stringify(expected[index]));
      assert.deepEqual(parseFacet(plaintext.toString("utf8")), expected[index]);
    } finally {
      plaintext.fill(0);
    }
    assert.throws(() => openEnvelope(envelope, key(qaGoFixture.wrongKey), envelope.commandId, FACET_BOX_CONTEXT));
    assert.throws(() => openEnvelope(envelope, environmentKey.privateKey, "wrong", FACET_BOX_CONTEXT));
    assert.throws(() => openEnvelope({ ...envelope, commandId: "wrong" }, environmentKey.privateKey, "wrong", FACET_BOX_CONTEXT));
  }
});

test("facet parsing refuses unknown or duplicate providers, empty keys and unknown fields", () => {
  assert.deepEqual(parseFacet('{"facets":[]}'), { facets: [] });
  assert.throws(() => parseFacet('{"facets":[{"provider":"anthropic_api","api_key":"sensitive"}]}'), /facet-provider-unsupported/);
  assert.throws(() => parseFacet('{"facets":[{"provider":"openrouter","api_key":" "}]}'), /facet-key-absent:openrouter/);
  assert.throws(() => parseFacet('{"facets":[{"provider":"openrouter","api_key":"x","extra":"ordinary"}]}'), /facet-malformed/);
  assert.throws(() => parseFacet('{"facets":[{"provider":"openrouter","api_key":"x"},{"provider":"openrouter","api_key":"y"}]}'), /facet-provider-duplicate:openrouter/);
});

test("the boot window refuses a conflicting span key and admits fresh keys in new spans", async t => {
  const root = await mkdtemp(join(tmpdir(), "span-key-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await bindEnvironmentKey(root, "run-one", environmentKey.publicKey);
  await bindEnvironmentKey(root, "run-one", environmentKey.publicKey);
  const other = generateEnvironmentKey();
  await assert.rejects(bindEnvironmentKey(root, "run-one", other.publicKey), /environment-key-conflict/);
  await bindEnvironmentKey(root, "run-two", other.publicKey);
});

test("a supervisor boots and consumes a sealed facet without putting material in testimony, executables or carriage", async t => {
  const root = await mkdtemp(join(tmpdir(), "sealed-boot-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const config = loadConfig({
    SDLC_TASK_INPUT_PATH: "/fixture/input.json",
    SUPERVISOR_T3_VERSION: "1.2.3",
    SUPERVISOR_BIN_T3_ARCHIVE: "/fixture/t3.tar.gz",
    SUPERVISOR_BIN_RUNUSER: "/fixture/runuser",
    SUPERVISOR_BIN_SYSTEMCTL: "/fixture/systemctl",
    SUPERVISOR_BIN_LOGINCTL: "/fixture/loginctl",
    SUPERVISOR_BIN_TAR: "/fixture/tar",
    SUPERVISOR_BIN_SYNC: "/fixture/sync",
  }, () => '{"machine_key":"machine","rest_horizon_seconds":60}');
  const user = { name: "devbox", home: "/home/devbox", uid: 1001 };
  const address = "10.0.1.23";
  const commandArgs: string[][] = [];
  const run: Runner = async (file, args) => {
    commandArgs.push([file, ...args]);
    if (args.includes("--version")) return "t3 1.2.3";
    return "T3CODE_HOST=" + address;
  };
  const request: typeof fetch = async () => Response.json({ environmentId: "fixture-environment" });
  const envelope = qaGoFixture.envelopes[0];
  const writeCommand = async (relativePath: string, command: object) => {
    const path = join(root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(command), { flag: "wx" });
  };
  const filesystem = createFilesystemChannel(root);
  const writes: SupervisorTestimony[] = [];
  const channel = {
    ...filesystem,
    async writeTestimony(testimony: SupervisorTestimony) {
      writes.push(parseTestimony(testimony, writes.at(-1)?.sequence));
      await filesystem.writeTestimony(testimony);
      if (testimony.sequence === 1) {
        await writeCommand(commandKey("custodian", 1), {
          version: 1, commandId: envelope.commandId, kind: FACET_COMMAND_KIND, sealed: envelope,
        });
      }
      if (testimony.acknowledgements.some(ack => ack.commandId === envelope.commandId) &&
          testimony.acknowledgements.every(ack => ack.commandId !== "cancel") &&
          !writes.slice(0, -1).some(write => write.acknowledgements.some(ack => ack.commandId === envelope.commandId))) {
        await writeCommand(commandKey("realization", 1), { version: 1, commandId: "cancel", kind: "cancel", graceMilliseconds: 1000 });
      }
    },
  };
  let now = Date.parse("2026-11-30T12:00:00.000Z");
  let ticks = 0;
  const signal = { state: "inactive", reason: "fixture-idle", lastActivityAt: null } as const;
  await runSupervisor(config, {
    bootId: "fixture-boot", environmentKey, channel,
    seeder: new UndiscoveredSeeder(), consumption: new UnavailableConsumption(),
    install: () => ensureInstalled(config, user, { run }),
    address: async () => address,
    serve: host => configureAndStart(config, user, host, { run, fetch: request }),
    stopService: () => stopService(config, user, run),
    startRelay: async () => async () => {},
    readOrchestration: async () => signal,
    observeTerminal: async () => signal,
    observeHarness: async () => signal,
    mint: async () => { throw new Error("unexpected pairing"); },
    sync: async () => { await run(config.binSync, []); },
    startCancel: () => {},
    now: () => now,
    wait: async ms => { assert(++ticks < 5, "supervisor must settle the cancel"); now += ms; },
    report: reason => assert.fail(reason),
  });
  assert.equal(writes[0].readiness.state, "starting");
  assert(writes.some(write => write.readiness.state === "ready"));
  assert(writes.every(write => write.environmentPublicKey === environmentKey.publicKey));
  const final = writes.at(-1)!;
  assert.equal(final.cognition.observability, "unavailable");
  assert.deepEqual(final.cognition.instances.map(({ providerKey, status, detail }) => [providerKey, status, detail]), [
    ["openrouter", "failed", "seeding-surface-undiscovered"],
  ]);
  assert.equal(final.acknowledgements.find(ack => ack.commandId === envelope.commandId)?.detail, "facet-configuration-refused");
  assert.equal(final.acknowledgements.at(-1)?.commandId, "cancel");
  const files = await readdir(root, { recursive: true });
  const filesystemText: string[] = [];
  for (const name of files) {
    const path = join(root, name);
    if ((await stat(path)).isFile()) filesystemText.push(await readFile(path, "utf8"));
  }
  for (const sentinel of ["test-openrouter"]) {
    assert(!JSON.stringify(writes).includes(sentinel));
    assert(commandArgs.every(args => args.every(arg => !arg.includes(sentinel))));
    assert(filesystemText.every(file => !file.includes(sentinel)));
  }
});

test("a pairing acknowledgement is published at once while a slow activity sample runs beside command intake", async t => {
  const root = await mkdtemp(join(tmpdir(), "intake-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const config = loadConfig({
    SDLC_TASK_INPUT_PATH: "/fixture/input.json",
    SUPERVISOR_T3_VERSION: "1.2.3",
    SUPERVISOR_BIN_T3_ARCHIVE: "/fixture/t3.tar.gz",
    SUPERVISOR_BIN_RUNUSER: "/fixture/runuser",
    SUPERVISOR_BIN_SYSTEMCTL: "/fixture/systemctl",
    SUPERVISOR_BIN_LOGINCTL: "/fixture/loginctl",
    SUPERVISOR_BIN_TAR: "/fixture/tar",
    SUPERVISOR_BIN_SYNC: "/fixture/sync",
  }, () => '{"machine_key":"machine","rest_horizon_seconds":60}');
  const writeCommand = async (lane: "realization" | "custodian", sequence: number, command: object) => {
    const path = join(root, commandKey(lane, sequence));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(command), { flag: "wx" });
  };
  const recipient = generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const filesystem = createFilesystemChannel(root);
  const writes: Array<{ tick: number; testimony: SupervisorTestimony }> = [];
  let ticks = 0;
  let pairingReadAt: number | undefined;
  let release: ((signal: Signal) => void) | undefined;
  let inFlight = 0;
  let maxInFlight = 0;
  const idle: Signal = { state: "inactive", reason: "fixture-idle", lastActivityAt: null };
  const channel = {
    ...filesystem,
    async readCommands(after: Parameters<typeof filesystem.readCommands>[0]) {
      const deliveries = await filesystem.readCommands(after);
      if (deliveries.some(delivery => delivery.command?.commandId === "pair")) pairingReadAt = ticks;
      return deliveries;
    },
    async writeTestimony(testimony: SupervisorTestimony) {
      writes.push({ tick: ticks, testimony: parseTestimony(testimony, writes.at(-1)?.testimony.sequence) });
      await filesystem.writeTestimony(testimony);
      if (release && testimony.acknowledgements.some(ack => ack.commandId === "pair")) {
        assert.equal(inFlight, 1);
        release({ state: "active", reason: "fixture-work", lastActivityAt: new Date(Date.parse("2026-12-11T12:00:00Z")).toISOString() });
        release = undefined;
      }
      if (testimony.activity.orchestration.state === "active" && !writes.slice(0, -1).some(write => write.testimony.activity.orchestration.state === "active")) {
        await writeCommand("realization", 2, { version: 1, commandId: "cancel", kind: "cancel", graceMilliseconds: 1000 });
      }
    },
  };
  let now = Date.parse("2026-12-11T12:00:00.000Z");
  let orchestrationReads = 0;
  await runSupervisor(config, {
    bootId: "fixture-boot", environmentKey, channel,
    seeder: new UndiscoveredSeeder(), consumption: new UnavailableConsumption(),
    install: async () => {},
    address: async () => "10.0.1.23",
    serve: async () => {},
    stopService: async () => {},
    startRelay: async () => async () => {},
    async readOrchestration() {
      orchestrationReads++;
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      try {
        if (orchestrationReads > 1) return idle;
        await writeCommand("realization", 1, { version: 1, commandId: "pair", kind: "pairing-mint", recipientPublicKey: recipient, ttlSeconds: 60, label: "device" });
        return await new Promise<Signal>(resolve => { release = resolve; });
      } finally {
        inFlight--;
      }
    },
    observeTerminal: async () => idle,
    observeHarness: async () => idle,
    mint: async () => Buffer.from("pairing-link"),
    sync: async () => {},
    startCancel: () => {},
    now: () => now,
    wait: async ms => { assert(++ticks < 10, "supervisor must settle the cancel"); now += ms; await new Promise(setImmediate); },
    report: reason => assert.fail(reason),
  });
  const acknowledged = writes.find(write => write.testimony.acknowledgements.some(ack => ack.commandId === "pair"))!;
  assert.equal(acknowledged.tick, pairingReadAt);
  assert.equal(acknowledged.testimony.pairing[0]?.outcome, "minted");
  assert.equal(acknowledged.testimony.activity.orchestration.state, "unknown");
  assert(writes.some(write => write.testimony.activity.orchestration.state === "active"));
  assert.equal(maxInFlight, 1);
  assert.equal(writes.at(-1)!.testimony.acknowledgements.at(-1)?.commandId, "cancel");
});

test("the MCP install retries on a slow timer until the CLI session serves it and never blocks intake", async t => {
  const root = await mkdtemp(join(tmpdir(), "mcp-install-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const config = loadConfig({
    SDLC_TASK_INPUT_PATH: "/fixture/input.json",
    SUPERVISOR_T3_VERSION: "1.2.3",
    SUPERVISOR_BIN_T3_ARCHIVE: "/fixture/t3.tar.gz",
    SUPERVISOR_BIN_RUNUSER: "/fixture/runuser",
    SUPERVISOR_BIN_SYSTEMCTL: "/fixture/systemctl",
    SUPERVISOR_BIN_LOGINCTL: "/fixture/loginctl",
    SUPERVISOR_BIN_TAR: "/fixture/tar",
    SUPERVISOR_BIN_SYNC: "/fixture/sync",
  }, () => '{"machine_key":"machine","rest_horizon_seconds":60}');
  const idle: Signal = { state: "inactive", reason: "fixture-idle", lastActivityAt: null };
  let now = Date.parse("2026-12-13T12:00:00.000Z");
  let ticks = 0;
  const attempts: number[] = [];
  const writeCommand = async (sequence: number, command: object) => {
    const path = join(root, commandKey("realization", sequence));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(command), { flag: "wx" });
  };
  await runSupervisor(config, {
    bootId: "fixture-boot", environmentKey, channel: createFilesystemChannel(root),
    seeder: new UndiscoveredSeeder(), consumption: new UnavailableConsumption(),
    install: async () => {},
    async installMcp() {
      attempts.push(now);
      if (attempts.length === 1) throw new Error("supervisor-executable-failed");
      await writeCommand(1, { version: 1, commandId: "cancel", kind: "cancel", graceMilliseconds: 1000 });
    },
    address: async () => "10.0.1.23",
    serve: async () => {},
    stopService: async () => {},
    startRelay: async () => async () => {},
    readOrchestration: async () => idle,
    observeTerminal: async () => idle,
    observeHarness: async () => idle,
    mint: async () => Buffer.alloc(0),
    sync: async () => {},
    startCancel: () => {},
    now: () => now,
    wait: async ms => { assert(++ticks < 60, "supervisor must settle the cancel"); now += ms; await new Promise(setImmediate); },
    report: reason => assert.fail(reason),
  });
  assert.equal(attempts.length, 2);
  assert(attempts[1] - attempts[0] >= config.heartbeatSeconds * 1000);
});

test("two consecutive unavailable ADE polls degrade readiness and the supervisor re-establishes", async t => {
  const root = await mkdtemp(join(tmpdir(), "reprobe-test-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const config = loadConfig({
    SDLC_TASK_INPUT_PATH: "/fixture/input.json",
    SUPERVISOR_T3_VERSION: "1.2.3",
    SUPERVISOR_BIN_T3_ARCHIVE: "/fixture/t3.tar.gz",
    SUPERVISOR_BIN_RUNUSER: "/fixture/runuser",
    SUPERVISOR_BIN_SYSTEMCTL: "/fixture/systemctl",
    SUPERVISOR_BIN_LOGINCTL: "/fixture/loginctl",
    SUPERVISOR_BIN_TAR: "/fixture/tar",
    SUPERVISOR_BIN_SYNC: "/fixture/sync",
  }, () => '{"machine_key":"machine","rest_horizon_seconds":60}');
  const idle: Signal = { state: "inactive", reason: "fixture-idle", lastActivityAt: null };
  const down: Signal = { state: "unknown", reason: "t3-unavailable", lastActivityAt: null };
  let now = Date.parse("2026-12-13T12:00:00.000Z");
  let ticks = 0;
  let serves = 0;
  let reads = 0;
  const reports: string[] = [];
  const filesystem = createFilesystemChannel(root);
  const writes: SupervisorTestimony[] = [];
  const channel = {
    ...filesystem,
    async writeTestimony(testimony: SupervisorTestimony) {
      writes.push(parseTestimony(testimony, writes.at(-1)?.sequence));
      await filesystem.writeTestimony(testimony);
    },
  };
  const writeCancel = async () => {
    const path = join(root, commandKey("realization", 1));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ version: 1, commandId: "cancel", kind: "cancel", graceMilliseconds: 1000 }), { flag: "wx" });
  };
  await runSupervisor(config, {
    bootId: "fixture-boot", environmentKey, channel,
    seeder: new UndiscoveredSeeder(), consumption: new UnavailableConsumption(),
    install: async () => {},
    address: async () => "10.0.1.23",
    serve: async () => {
      serves++;
      if (serves === 2) await writeCancel();
    },
    stopService: async () => {},
    startRelay: async () => async () => {},
    readOrchestration: async () => {
      reads++;
      return reads <= 3 ? down : idle;
    },
    observeTerminal: async () => idle,
    observeHarness: async () => idle,
    mint: async () => Buffer.alloc(0),
    sync: async () => {},
    startCancel: () => {},
    now: () => now,
    wait: async ms => { assert(++ticks < 80, "supervisor must settle the cancel"); now += ms; await new Promise(setImmediate); },
    report: reason => reports.push(reason),
  });
  assert.equal(serves, 2);
  const degradedAt = writes.findIndex(write => write.readiness.state === "degraded");
  assert(degradedAt > 0);
  assert(writes.slice(0, degradedAt).some(write => write.readiness.state === "ready"));
  assert(writes.slice(degradedAt + 1).some(write => write.readiness.state === "ready"));
  assert(reports.includes("ade-unavailable"));
  assert(!reports.includes("testimony-unavailable"));
});

test("code-host commands replace and withdraw only the targeted Git credential", async t => {
  const directory = await mkdtemp(join(tmpdir(), "code-host-"));
  const home = await mkdtemp(join(tmpdir(), "code-host-home-"));
  t.after(async () => { await Promise.all([directory, home].map(path => rm(path, { recursive: true, force: true }))); });
  const store = new GitCredentialStore(directory, process.getuid()!);
  const git = (principal: string, args: string[], input?: string) => spawnSync("git", args, {
    input, encoding: "utf8", env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_TERMINAL_PROMPT: "0", SDLC_CODE_HOST_PRINCIPAL: principal },
  });
  const legacy = "!f() { printf 'username=legacy\npassword=legacy-password\n'; }; f";
  assert.equal(git("", ["config", "--global", "--add", "credential.helper", legacy]).status, 0);
  await store.install(async args => {
    assert.equal(git("", args).status, 0);
    assert(!args.join(" ").includes("fixture-token"));
  });

  const testimony = new TestimonyState("boot", "test-version", environmentKey.publicKey);
  const consumer = new CommandConsumer();
  const channel = createFilesystemChannel(home);
  const now = Date.parse("2026-12-01T00:00:00Z");
  const expires_at = "2099-12-01T00:00:00Z";
  const ctx: CommandContext = {
    testimony, codeHost: store, privateKey: environmentKey.privateKey, now: () => now,
    idleness: new IdlenessWindow(5), seeder: new UndiscoveredSeeder(), setPaused: () => false,
    sync: async () => {}, writeTestimony: async () => {}, resume: async () => {}, startCancel: () => {},
    stopService: async () => {}, mint: async () => Buffer.alloc(0), writePairingObject: async () => {},
  };
  let sequence = 0;
  const next = async (raw: object) => {
    const path = join(home, commandKey("custodian", ++sequence));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(raw));
    const [delivery] = await channel.readCommands(consumer.afterSequence);
    await consumer.consume(delivery, ctx);
    const snapshot = testimony.snapshot(now);
    assert(!JSON.stringify(snapshot).includes("fixture-token"));
    assert(!(await readFile(path, "utf8")).includes("fixture-token"));
    return snapshot.acknowledgements.at(-1)!;
  };
  const github = (principal: string, token: string, expiry = expires_at) => ({
    principal, connections: [{ host: "github", account: principal + "-github", token, expires_at: expiry }],
  });
  const command = (commandId: string, data: object, context = "sdlc-code-host-v1") => {
    const sender = generateKeyPairSync("x25519");
    const recipient = createPublicKey(environmentKey.privateKey);
    const key = Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey: sender.privateKey, publicKey: recipient }), commandId, context, 32));
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(commandId));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
    return {
      version: 1, commandId, kind: "member-code-host-facet",
      sealed: { version: 1, commandId, nonce: nonce.toString("base64"), ciphertext: ciphertext.toString("base64"),
        ephemeralPublicKey: sender.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
        tag: cipher.getAuthTag().toString("base64") },
    };
  };
  const fill = (principal: string, host = "github.com", protocol = "https") =>
    git(principal, ["credential", "fill"], "protocol=" + protocol + "\nhost=" + host + "\n\n");
  assert.equal((await next(command("wrong-context", github("holder", "fixture-token-wrong"), FACET_BOX_CONTEXT))).detail, "code-host-envelope-refused");
  const initial = parseCommand(command("holder-first", github("holder", "fixture-token-one")));
  assert.equal((await dispatch(initial, "realization", ctx)).detail, "code-host-command-lane-refused");
  assert.equal((await next({ ...initial, principalId: "co-worker" })).detail, "code-host-principal-mismatch");
  assert.equal(fill("holder").status, 128);
  assert.equal((await next(command("holder-credential", github("holder", "fixture-token-one")))).outcome, "accepted");
  assert.match(fill("holder").stdout, /username=holder-github\npassword=fixture-token-one\n/);
  assert.equal(fill("co-worker").status, 128);
  assert.equal(fill("").status, 128);
  assert(!fill("holder", "example.test").stdout.includes("fixture-token"));
  assert(!fill("holder", "github.com", "http").stdout.includes("fixture-token"));
  assert.equal((await next(command("co-worker", github("co-worker", "fixture-token-worker")))).outcome, "accepted");
  assert.equal((await next(command("holder-renewed", github("holder", "fixture-token-two")))).outcome, "accepted");
  assert.match(fill("holder").stdout, /password=fixture-token-two\n/);
  assert.match(fill("co-worker").stdout, /password=fixture-token-worker\n/);
  const expired = github("other", "fixture-token-expired", "2025-01-01T00:00:00Z");
  assert.equal((await next(command("expired", expired))).detail, "connection-expired");
  assert.match(fill("other").stderr, /connection-expired/);

  const retire = { version: 1, commandId: "retire-holder", kind: "retire-code-host-facet", principalId: "holder" };
  assert.equal((await next(retire)).outcome, "accepted");
  assert.equal((await next(retire)).outcome, "accepted");
  assert.match(fill("holder").stderr, /connection-withdrawn/);
  assert.match(fill("co-worker").stdout, /password=fixture-token-worker\n/);
  assert.equal(testimony.snapshot(now).codeHost?.find(entry => entry.principalId === "holder")?.status, "withdrawn");
  for (const entry of await readdir(directory)) {
    const path = join(directory, entry);
    assert.equal((await stat(path)).mode & 0o777, entry === "gitconfig" ? 0o644 : 0o600);
    assert.doesNotMatch(await readFile(path, "utf8"), /fixture-token-(one|two|wrong|expired)/);
  }
});

test("the code-host facet requires canonical JSON and exactly one supported connection per host", () => {
  const row = { host: "github", account: "handle", token: "fixture-token", expires_at: "2099-12-01T00:00:00Z" };
  const facet = { principal: "member", connections: [row] };
  assert.deepEqual(parseCodeHostFacet(JSON.stringify(facet)), facet);
  for (const malformed of [
    JSON.stringify(facet, null, 2),
    JSON.stringify({ ...facet, extra: true }),
    JSON.stringify({ ...facet, connections: [] }),
    JSON.stringify({ ...facet, connections: [row, row] }),
    JSON.stringify({ ...facet, connections: [{ ...row, host: "gitlab" }] }),
    JSON.stringify({ ...facet, connections: [{ ...row, token: "" }] }),
    JSON.stringify({ ...facet, connections: [{ ...row, token: "injected\npassword=other" }] }),
    JSON.stringify({ ...facet, connections: [{ ...row, expires_at: "yesterday" }] }),
    JSON.stringify({ ...facet, connections: [{ ...row, refresh_token: "refused" }] }),
  ]) assert.throws(() => parseCodeHostFacet(malformed), /code-host-facet-malformed/);
});

test("the member git identity lands in the included config as the account's noreply authorship", async t => {
  const directory = await mkdtemp(join(tmpdir(), "code-host-identity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new GitCredentialStore(directory, process.getuid()!);
  let config = "";
  await store.install(async args => { config = args[4]; });
  assert.equal(store.identityConfigured, false);
  const read = (key: string) => spawnSync("git", ["-c", "include.path=" + config, "config", "--get", key], {
    encoding: "utf8",
    env: { ...process.env, HOME: directory, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(directory, "unused-global") },
  });
  assert.equal(read("user.name").status, 1);
  await store.setIdentity("octocat", "octocat@users.noreply.github.com");
  assert.equal(store.identityConfigured, true);
  assert.equal(read("user.name").stdout.trim(), "octocat");
  assert.equal(read("user.email").stdout.trim(), "octocat@users.noreply.github.com");
  assert.equal((await stat(join(directory, "identity"))).mode & 0o777, 0o644);
});

test("an unserved principal declines and passes through to later helpers while a withdrawal still quits the chain", async t => {
  const directory = await mkdtemp(join(tmpdir(), "code-host-chain-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new GitCredentialStore(directory, process.getuid()!);
  let config = "";
  await store.install(async args => { config = args[4]; });
  assert.match(await readFile(config, "utf8"), /helper = "!f\(\)\{ command -v sdlc/);
  const fallback = "!f() { printf 'username=fallback\npassword=fallback-password\n'; }; f";
  const { SDLC_CODE_HOST_PRINCIPAL: _, ...env } = process.env;
  const fill = (principal?: string) => spawnSync("git",
    ["-c", "credential.helper=", "-c", "include.path=" + config, "-c", "credential.helper=" + fallback, "credential", "fill"], {
      input: "protocol=https\nhost=github.com\n\n", encoding: "utf8",
      env: { ...env, GIT_TERMINAL_PROMPT: "0", ...(principal === undefined ? {} : { SDLC_CODE_HOST_PRINCIPAL: principal }) },
    });
  assert.match(fill().stdout, /password=fallback-password/);
  assert.match(fill("stranger").stdout, /password=fallback-password/);
  await store.replace("holder", { status: "withdrawn" });
  const withdrawn = fill("holder");
  assert.equal(withdrawn.status, 128);
  assert.doesNotMatch(withdrawn.stdout, /fallback-password/);
});

test("a machine-user default stops serving once a different principal pairs", async t => {
  const directory = await mkdtemp(join(tmpdir(), "code-host-default-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new GitCredentialStore(directory, process.getuid()!);
  let helper = "";
  await store.install(async args => { helper = args[4]; });
  await store.replace("holder", { host: "github", account: "holder", token: "fixture-token", expires_at: "2099-01-01T00:00:00Z" });
  await store.offerDefault("holder");
  const { SDLC_CODE_HOST_PRINCIPAL: _, ...env } = process.env;
  const fill = () => spawnSync("git", ["-c", "credential.helper=", "-c", "include.path=" + helper, "credential", "fill"], {
    input: "protocol=https\nhost=github.com\n\n", encoding: "utf8", env: { ...env, GIT_TERMINAL_PROMPT: "0" },
  });
  assert.match(fill().stdout, /password=fixture-token/);
  await store.scopePairing("co-worker");
  await store.offerDefault("holder");
  const refused = fill();
  assert.equal(refused.status, 128);
  assert.doesNotMatch(refused.stdout, /fixture-token/);
});
