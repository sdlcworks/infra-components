import { StartInstancesCommand, type Instance } from "@aws-sdk/client-ec2";
import { taskProviderLostAnswer, taskProviderRefusal } from "@sdlcworks/components/task";
import { classifyAwsError } from "./aws-common";
import { SETTLE_POLL_MILLISECONDS } from "./machine-input";
import { describeMember, type StockWorld } from "./stock-member";
import { isEnding } from "./stock-marks";

const WAKE_WAIT_MILLISECONDS = 90_000;

export async function awaitRunning(world: StockWorld, instanceId: string): Promise<Instance> {
  const { ec2, now, sleep } = world.dependencies;
  const deadline = now().getTime() + WAKE_WAIT_MILLISECONDS;
  for (;;) {
    const instance = await describeMember(world.dependencies, instanceId);
    if (instance === null || isEnding(instance)) throw taskProviderRefusal("ec2-claimed-machine-gone", { instanceId });
    const state = instance.State?.Name;
    if (state === "running" || state === "pending") return instance;
    if (state === "stopped") {
      try {
        await ec2.send(new StartInstancesCommand({ InstanceIds: [instanceId] }));
      } catch (error) {
        throw classifyAwsError("StartInstances", "mutation", error);
      }
    }
    if (now().getTime() >= deadline) throw taskProviderLostAnswer("StartInstances", { instanceId });
    await sleep(SETTLE_POLL_MILLISECONDS);
  }
}
