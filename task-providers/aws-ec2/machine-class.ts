import { taskProviderRefusal, type JSONValue, type TaskProviderRefusal } from "@sdlcworks/components/task";
import { overlaidRootVolume, type AwsEc2Configuration } from "./schemas";

export const MACHINE_CLASS_UNKNOWN = "ec2-machine-class-unknown";

export type MachineClassResolution =
  | { kind: "configured"; configuration: AwsEc2Configuration }
  | { kind: "refusal"; refusal: TaskProviderRefusal };

export function machineClassConfiguration(
  configuration: AwsEc2Configuration,
  computeConstraints: Record<string, JSONValue>,
): MachineClassResolution {
  const elected = computeConstraints.kind;
  const name = typeof elected === "string" ? elected : configuration.defaultMachineClass;
  if (!Object.hasOwn(configuration.machineClasses, name))
    return { kind: "refusal", refusal: taskProviderRefusal(MACHINE_CLASS_UNKNOWN, { kind: name }) };
  const overlay = configuration.machineClasses[name]!;
  const machine = configuration.machine;
  return {
    kind: "configured",
    configuration: {
      ...configuration,
      machine: {
        ...machine,
        instanceType: overlay.instanceType ?? machine.instanceType,
        ebsOptimized: overlay.ebsOptimized ?? machine.ebsOptimized,
        cpuCredits: overlay.cpuCredits ?? machine.cpuCredits,
        tenancy: overlay.tenancy ?? machine.tenancy,
        capacityReservationPreference: overlay.capacityReservationPreference ?? machine.capacityReservationPreference,
      },
      rootVolume: overlaidRootVolume(configuration.rootVolume, overlay),
    },
  };
}
