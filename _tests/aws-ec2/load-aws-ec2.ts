import { mock } from "bun:test";
import { join } from "node:path";

const taskSpecifier = "@sdlcworks/components/task";
const taskModule = Bun.resolveSync(taskSpecifier, join(import.meta.dir, "..", "..", ".js"));
mock.module(taskSpecifier, () => import(taskModule));

function realization(member: string) {
  return import(join(import.meta.dir, "..", "..", "task-providers", "aws-ec2", member));
}

export function loadAwsCommon(): Promise<typeof import("../../task-providers/aws-ec2/aws-common")> {
  return realization("aws-common.ts");
}

export function loadClient(): Promise<typeof import("../../task-providers/aws-ec2/client")> {
  return realization("client.ts");
}

export function loadGuest(): Promise<typeof import("../../task-providers/aws-ec2/guest")> {
  return realization("guest.ts");
}

export function loadLifecycle(): Promise<typeof import("../../task-providers/aws-ec2/lifecycle")> {
  return realization("lifecycle.ts");
}

export function loadSupervisorLane(): Promise<typeof import("../../task-providers/aws-ec2/supervisor-lane")> {
  return realization("supervisor-lane.ts");
}

export function loadLaunch(): Promise<typeof import("../../task-providers/aws-ec2/launch")> {
  return realization("launch.ts");
}

export function loadProvision(): Promise<typeof import("../../task-providers/aws-ec2/provision")> {
  return realization("provision.ts");
}

export function loadMachineClass(): Promise<typeof import("../../task-providers/aws-ec2/machine-class")> {
  return realization("machine-class.ts");
}

export function loadKeyedVolumes(): Promise<typeof import("../../task-providers/aws-ec2/keyed-volumes")> {
  return realization("keyed-volumes.ts");
}

export function loadSchemas(): Promise<typeof import("../../task-providers/aws-ec2/schemas")> {
  return realization("schemas.ts");
}

export function loadIndex(): Promise<typeof import("../../task-providers/aws-ec2/index")> {
  return realization("index.ts");
}

export function loadRetireAllocations(): Promise<typeof import("../../task-providers/aws-ec2/retire-allocations")> {
  return realization("retire-allocations.ts");
}

export function loadE2b(): Promise<typeof import("../../task-providers/e2b/index")> {
  return import(join(import.meta.dir, "..", "..", "task-providers", "e2b", "index.ts"));
}

export function loadKubernetes(): Promise<typeof import("../../task-providers/kubernetes/index")> {
  return import(join(import.meta.dir, "..", "..", "task-providers", "kubernetes", "index.ts"));
}

export function loadLaunchDecision(): Promise<typeof import("../../task-providers/aws-ec2/launch-decision")> {
  return realization("launch-decision.ts");
}

export function loadImageElection(): Promise<typeof import("../../task-providers/aws-ec2/image-election")> {
  return realization("image-election.ts");
}

export function loadStockMarks(): Promise<typeof import("../../task-providers/aws-ec2/stock-marks")> {
  return realization("stock-marks.ts");
}

export function loadStockShape(): Promise<typeof import("../../task-providers/aws-ec2/stock-shape")> {
  return realization("stock-shape.ts");
}

export function loadStockMember(): Promise<typeof import("../../task-providers/aws-ec2/stock-member")> {
  return realization("stock-member.ts");
}

export function loadStockGuest(): Promise<typeof import("../../task-providers/aws-ec2/stock-guest")> {
  return realization("stock-guest.ts");
}

export function loadStock(): Promise<typeof import("../../task-providers/aws-ec2/stock")> {
  return realization("stock.ts");
}

export function loadClaim(): Promise<typeof import("../../task-providers/aws-ec2/claim")> {
  return realization("claim.ts");
}

export function loadImage(): Promise<typeof import("../../task-providers/aws-ec2/image")> {
  return realization("image.ts");
}
