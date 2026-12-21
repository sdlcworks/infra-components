// sdlc:claim node:k3s
import { expect, test } from "bun:test";

import { ProbeSchema, buildProbe } from "../../k3s/workload-probes";

test("renders a declared startup probe", () => {
  expect(
    buildProbe(
      ProbeSchema.parse({
        type: "http",
        path: "/ping",
        port: 8080,
        periodSeconds: 10,
        failureThreshold: 180,
      }),
    ),
  ).toEqual({
    httpGet: { path: "/ping", port: 8080 },
    initialDelaySeconds: 10,
    periodSeconds: 10,
    timeoutSeconds: 5,
    failureThreshold: 180,
  });
});

test("renders a tcp startup probe", () => {
  expect(buildProbe(ProbeSchema.parse({ type: "tcp", port: 5432 }))).toEqual({
    tcpSocket: { port: 5432 },
    initialDelaySeconds: 10,
    periodSeconds: 10,
    timeoutSeconds: 5,
    failureThreshold: 3,
  });
});

test("renders liveness exactly as before", () => {
  expect(
    buildProbe(
      ProbeSchema.parse({
        type: "http",
        path: "/ping",
        port: 8080,
        initialDelaySeconds: 30,
      }),
    ),
  ).toEqual({
    httpGet: { path: "/ping", port: 8080 },
    initialDelaySeconds: 30,
    periodSeconds: 10,
    timeoutSeconds: 5,
    failureThreshold: 3,
  });
});

test("omits an undeclared startup probe", () => {
  expect(ProbeSchema.optional().parse(undefined)).toBeUndefined();
});

test("rejects an unknown probe type", () => {
  expect(ProbeSchema.safeParse({ type: "exec" }).success).toBe(false);
});
