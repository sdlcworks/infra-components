import { FACET_COMMAND_KIND, SUPERVISOR_PROTOCOL_VERSION } from "../../../ade-compositions/t3-code/supervisor/protocol.ts";
import type { Action, CognitionDelivery } from "./model.ts";
import { sha256hex } from "./names.ts";
import { PortRefusal, type Ports } from "./ports.ts";

const UNPROVIDED = new Set([
  "provided_cognition_not_elected", "provided_binding_absent", "provided_component_absent",
  "provided_credential_material_absent", "allocation-absent", "conduction-absent",
]);

export async function conveyCognition(
  ports: Pick<Ports, "cognition" | "lane">, now: number,
  { taskId, address, environmentPublicKey }: Extract<Action, { kind: "ConveyCognition" }>,
): Promise<CognitionDelivery> {
  const commandId = sha256hex(["cognition", taskId, String(now)].join("\0"));
  try {
    const { sealed } = await ports.cognition.fetch({ conductionId: taskId, environmentPublicKey, commandId });
    await ports.lane.sendCommand(address, { version: SUPERVISOR_PROTOCOL_VERSION, kind: FACET_COMMAND_KIND, commandId, sealed });
    return { commandId, sentAt: now };
  } catch (error) {
    if (error instanceof PortRefusal && UNPROVIDED.has(error.kind)) return { commandId, sentAt: now, refused: error.kind };
    throw error;
  }
}
