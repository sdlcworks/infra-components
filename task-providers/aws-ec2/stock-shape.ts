import type { RunnerArtifactCatalogue, TaskDefinitionRuntime } from "@sdlcworks/components/task";
import { canonical, selectRunner, sha256 } from "./aws-common";
import { MACHINE_CLASS_UNKNOWN, machineClassConfiguration } from "./machine-class";
import type { AwsEc2Configuration } from "./schemas";
import { awsStockGuestProgram } from "./stock-guest";

const ATTACHED_VOLUME_CREATED_PER_RUN = "attached-volume-created-per-run";

export type StockShape = { digest: string } & (
  | { kind: "fillable"; configuration: AwsEc2Configuration }
  | { kind: "unfillable"; reason: string }
);

export function stockShape(
  configuration: AwsEc2Configuration,
  definition: Pick<TaskDefinitionRuntime, "entry" | "program" | "meta">,
  runners: RunnerArtifactCatalogue,
): StockShape {
  const elected = definition.meta.computeConstraints.kind;
  const digest = sha256(canonical({
    configuration,
    machineClass: typeof elected === "string" ? elected : configuration.defaultMachineClass,
    entry: definition.entry,
    program: definition.program,
    runnerSha256: selectRunner(configuration.machine.architecture, runners).sha256,
    guestSha256: sha256(awsStockGuestProgram(configuration)),
  }));
  const classed = machineClassConfiguration(configuration, definition.meta.computeConstraints);
  if (classed.kind === "refusal") return { digest, kind: "unfillable", reason: MACHINE_CLASS_UNKNOWN };
  if (configuration.attachedVolume.mode === "create-per-run")
    return { digest, kind: "unfillable", reason: ATTACHED_VOLUME_CREATED_PER_RUN };
  return { digest, kind: "fillable", configuration: classed.configuration };
}
