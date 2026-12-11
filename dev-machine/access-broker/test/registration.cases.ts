import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError, loadConfig } from "../src/config.ts";
import { createAdminServer, MachineRegistry, parseRegistration } from "../src/machines.ts";
import { brokerEnv, listen, send } from "./fixtures.ts";

export const registration = {
  version: 1,
  machineName: "alpha",
  organizationId: "org-private",
  memberPrincipalId: "member-private",
  epoch: "epoch-1",
  standing: "running",
  private: { host: "10.20.30.40", adePort: 3001, relayPort: 3002 },
} as const;

test("broker configuration requires every setting and validates origins, ports and trust networks", () => {
  for (const key of Object.keys(brokerEnv())) {
    assert.throws(() => loadConfig(brokerEnv({ [key]: undefined })), new ConfigError(key));
  }
  const invalid = {
    BROKER_APEX_ORIGIN: "http://broker.example.test",
    BROKER_MACHINE_DOMAIN: "x.example.test/path",
    PLATFORM_ORIGIN: "http://platform.example.test",
    BROKER_LISTEN_PORT: "65536",
    BROKER_ADMIN_LISTEN_PORT: "8080",
    BROKER_ADMIN_TOKEN: "wrong format",
    BROKER_TRUSTED_FRONT_CIDRS: "10.0.0.0/33",
    BROKER_CONSOLE_MACHINE_URL: "https://console.example.test/machines",
  };
  for (const [key, value] of [...Object.entries(invalid),
    ["BROKER_APEX_ORIGIN", "https:broker.example.test"],
    ["BROKER_CONSOLE_MACHINE_URL", "https://console.example.test/\n{machineName}"],
    ["BROKER_CLIENT_ID", "sdlc machine broker"],
  ]) {
    assert.throws(() => loadConfig(brokerEnv({ [key]: value })), new ConfigError(key));
  }
  assert.equal(loadConfig(brokerEnv()).clientId, undefined);
  assert.equal(loadConfig(brokerEnv({ BROKER_CLIENT_ID: " " })).clientId, undefined);
  assert.equal(loadConfig(brokerEnv({ BROKER_CLIENT_ID: "sdlc-machine-broker" })).clientId, "sdlc-machine-broker");
});

test("the broker recognizes configured IPv4 and IPv6 front addresses", () => {
  const config = loadConfig(brokerEnv());
  assert.equal(config.isTrustedFront("10.1.2.3"), true);
  assert.equal(config.isTrustedFront("::ffff:10.1.2.3"), true);
  assert.equal(config.isTrustedFront("2001:db8::123"), true);
  assert.equal(config.isTrustedFront("11.1.2.3"), false);
  assert.equal(config.isTrustedFront("2001:db9::123"), false);
});

test("registration is exact and only accepts private IPv4 addresses and TCP ports", () => {
  assert.deepEqual(parseRegistration(registration), registration);
  for (const host of ["172.16.0.1", "172.31.255.254", "192.168.1.2"]) {
    assert.equal(parseRegistration({ ...registration, private: { ...registration.private, host } }).private?.host, host);
  }
  for (const host of ["127.0.0.1", "172.15.0.1", "172.32.0.1", "192.169.1.2", "example.test", "::1", "010.2.3.4"]) {
    assert.throws(() => parseRegistration({ ...registration, private: { ...registration.private, host } }), /registration-host-not-private/);
  }
  for (const value of [
    { ...registration, owner: "other" },
    { ...registration, version: 2 },
    { ...registration, machineName: "-alpha" },
    { ...registration, private: { ...registration.private, other: 1 } },
    { ...registration, private: { ...registration.private, adePort: 0 } },
    { ...registration, private: { ...registration.private, relayPort: 65536 } },
  ]) {
    assert.throws(() => parseRegistration(value), /registration-invalid/);
  }
});

test("registration revisions order the full tuple and preserve reservation identity", () => {
  const registry = new MachineRegistry();
  registry.put(registration);
  registry.put({ ...registration, standing: "resting" });
  assert.equal(registry.get("alpha")?.standing, "resting");
  const shared = parseRegistration({ ...registration, epoch: 2, admittedPrincipalIds: ["member-private", "second"] });
  registry.put(shared);
  registry.put(parseRegistration({ ...shared, admittedPrincipalIds: ["second", "member-private"] }));
  assert.throws(() => registry.put({ ...shared, epoch: 1 }), /registration-epoch-stale/);
  assert.throws(() => registry.put(registration), /registration-epoch-stale/);
  assert.throws(() => registry.put({ ...shared, private: { ...shared.private!, adePort: 3005 } }), /registration-epoch-conflict/);
  assert.throws(() => registry.put({ ...shared, epoch: 3, memberPrincipalId: "second" }), /registration-reservation-changed/);
  assert.throws(() => registry.put({ ...shared, epoch: 3, organizationId: "second" }), /registration-reservation-changed/);
  assert.deepEqual(registry.get("alpha")?.admittedPrincipalIds, ["member-private", "second"]);
  registry.delete("alpha");
  assert.equal(registry.get("alpha"), undefined);
  assert.throws(() => registry.put(shared), /registration-epoch-stale/);
  registry.put({ ...shared, epoch: 3 });
});

test("an explicit admission set contains the holder and has unique principals", () => {
  for (const admittedPrincipalIds of [null, [], ["second"], ["member-private", "member-private"], ["member-private", " "]]) {
    assert.throws(() => parseRegistration({ ...registration, epoch: 1, admittedPrincipalIds }), /registration-invalid/);
  }
});

test("the admin listener authenticates reads and mutations and lists only names and standings", async (t) => {
  const registry = new MachineRegistry();
  const config = loadConfig(brokerEnv());
  const port = await listen(t, createAdminServer(config, registry));
  const headers = { authorization: "Bearer custodian-test-bearer" };
  const body = JSON.stringify(registration);
  for (const authorization of [undefined, "Bearer x", "Bearer custodian-test-bearei"]) {
    const reply = await send(port, "/registrations/alpha", { method: "PUT", headers: authorization ? { authorization } : {}, body });
    assert.equal(reply.status, 401);
    assert.equal(reply.body, "");
  }
  assert.equal(registry.get("alpha"), undefined);
  assert.equal((await send(port, "/registrations/other", { method: "PUT", headers, body })).status, 400);
  assert.equal((await send(port, "/registrations/alpha", { method: "PUT", headers, body })).status, 204);
  assert.equal((await send(port, "/registrations")).status, 401);
  const list = await send(port, "/registrations", { headers });
  assert.equal(list.status, 200);
  assert.deepEqual(JSON.parse(list.body), [{ machineName: "alpha", standing: "running" }]);
  assert.equal((await send(port, "/registrations/alpha", { method: "DELETE", headers })).status, 204);
  assert.equal(registry.get("alpha"), undefined);
});
