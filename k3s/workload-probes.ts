import { z } from "zod";
import type * as k8s from "@pulumi/kubernetes";

// Lives beside index.ts so the probe vocabulary can be tested without Pulumi.

export const HttpProbeSchema = z.object({
  type: z.literal("http"),
  path: z.string().default("/"),
  port: z.number().default(8080),
  initialDelaySeconds: z.number().default(10),
  periodSeconds: z.number().default(10),
  timeoutSeconds: z.number().default(5),
  failureThreshold: z.number().default(3),
});

export const TcpProbeSchema = z.object({
  type: z.literal("tcp"),
  port: z.number().int(),
  initialDelaySeconds: z.number().int().default(10),
  periodSeconds: z.number().int().default(10),
  timeoutSeconds: z.number().int().default(5),
  failureThreshold: z.number().int().default(3),
});

export const ProbeSchema = z.discriminatedUnion("type", [
  HttpProbeSchema,
  TcpProbeSchema,
]);

function buildHttpProbe(
  probe: z.infer<typeof HttpProbeSchema>,
): k8s.types.input.core.v1.Probe {
  return {
    httpGet: { path: probe.path, port: probe.port },
    initialDelaySeconds: probe.initialDelaySeconds,
    periodSeconds: probe.periodSeconds,
    timeoutSeconds: probe.timeoutSeconds,
    failureThreshold: probe.failureThreshold,
  };
}

function buildTcpProbe(
  probe: z.infer<typeof TcpProbeSchema>,
): k8s.types.input.core.v1.Probe {
  return {
    tcpSocket: { port: probe.port },
    initialDelaySeconds: probe.initialDelaySeconds,
    periodSeconds: probe.periodSeconds,
    timeoutSeconds: probe.timeoutSeconds,
    failureThreshold: probe.failureThreshold,
  };
}

export function buildProbe(
  probe: z.infer<typeof ProbeSchema>,
): k8s.types.input.core.v1.Probe {
  return probe.type === "tcp" ? buildTcpProbe(probe) : buildHttpProbe(probe);
}
