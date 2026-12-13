import type { KeyObject } from "node:crypto";
import type { IdlenessWindow } from "./activity/idleness.ts";
import type { CommandDelivery } from "./channel/lane.ts";
import { FacetError, parseFacet, type ProviderInstanceSeeder } from "./cognition/seed.ts";
import { parseCodeHostFacet, type GitCredentialStore } from "./code-host/credentials.ts";
import { PairingOutputError } from "./pairing/mint.ts";
import { CODE_HOST_BOX_CONTEXT, FACET_BOX_CONTEXT, openEnvelope, sealPairing } from "./pairing/seal.ts";
import {
  CODE_HOST_FACET_COMMAND_KIND, FACET_COMMAND_KIND, RETIRE_CODE_HOST_COMMAND_KIND, SEAT_COMMAND_KIND,
  type Acknowledgement, type Command, type Lane,
} from "./protocol.ts";
import type { SeatKeeper } from "./seat/keeper.ts";
import type { TestimonyState } from "./testimony.ts";

export type CommandContext = {
  testimony: TestimonyState;
  idleness: IdlenessWindow;
  seeder: ProviderInstanceSeeder;
  codeHost?: Pick<GitCredentialStore, "replace" | "offerDefault" | "scopePairing" | "setIdentity">;
  seats?: Pick<SeatKeeper, "accept">;
  privateKey: KeyObject;
  now: () => number;
  setPaused: (paused: boolean) => boolean;
  sync: () => Promise<void>;
  writeTestimony: () => Promise<void>;
  resume: () => Promise<void>;
  startCancel: (graceMilliseconds: number) => void;
  stopService: () => Promise<void>;
  mint: (ttlSeconds: number, label: string) => Promise<Buffer>;
  writePairingObject: (commandId: string, body: Uint8Array) => Promise<void>;
};

function safeErrorName(error: unknown): string {
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof Error) return "Error";
  return "command-failed";
}

function acknowledgement(commandId: string, kind: Acknowledgement["kind"], lane: Lane, detail: string | null, now: number): Acknowledgement {
  return {
    commandId, kind, lane, detail, acknowledgedAt: new Date(now).toISOString(),
    outcome: detail === null ? "accepted" : "refused",
  };
}

async function pair(command: Extract<Command, { kind: "pairing-mint" }>, ctx: CommandContext): Promise<string | null> {
  let link: Buffer | undefined;
  let detail: string | null = null;
  const at = ctx.now();
  try {
    if (command.principalId) await ctx.codeHost?.scopePairing(command.principalId);
    link = await ctx.mint(command.ttlSeconds, command.label);
    const sealed = sealPairing(link, command.recipientPublicKey, command.commandId);
    await ctx.writePairingObject(command.commandId, sealed);
  } catch (error) {
    detail = error instanceof PairingOutputError
      ? error.message
      : "pairing-mint-failed: " + String(error instanceof Error ? error.message : error).slice(0, 200);
  } finally {
    link?.fill(0);
  }
  ctx.testimony.pairing.push({
    commandId: command.commandId,
    outcome: detail === null ? "minted" : "refused",
    at: new Date(at).toISOString(),
    expiresAt: detail === null ? new Date(at + command.ttlSeconds * 1000).toISOString() : null,
    detail,
    ...(command.principalId !== undefined && { principalId: command.principalId }),
  });
  return detail;
}

async function applyFacet(command: Extract<Command, { kind: typeof FACET_COMMAND_KIND }>, ctx: CommandContext): Promise<string | null> {
  let plaintext: Buffer;
  try {
    plaintext = openEnvelope(command.sealed, ctx.privateKey, command.commandId, FACET_BOX_CONTEXT);
  } catch {
    return "facet-envelope-refused";
  }
  try {
    const facet = parseFacet(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
    try {
      const instances = await ctx.seeder.apply(facet);
      ctx.testimony.recordInstances(instances);
      return instances.some(instance => instance.status === "failed") ? "facet-configuration-refused" : null;
    } finally {
      facet.facets.length = 0;
    }
  } catch (error) {
    return error instanceof FacetError ? error.message : "facet-configuration-refused";
  } finally {
    plaintext.fill(0);
  }
}

async function applyCodeHostFacet(
  command: Extract<Command, { kind: typeof CODE_HOST_FACET_COMMAND_KIND }>, ctx: CommandContext,
): Promise<string | null> {
  if (!ctx.codeHost) return "code-host-configuration-unavailable";
  let plaintext: Buffer;
  try {
    plaintext = openEnvelope(command.sealed, ctx.privateKey, command.commandId, CODE_HOST_BOX_CONTEXT);
  } catch {
    return "code-host-envelope-refused";
  }
  try {
    let facet;
    try {
      facet = parseCodeHostFacet(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plaintext));
    } catch {
      return "code-host-facet-malformed";
    }
    try {
      if (command.principalId !== undefined && command.principalId !== facet.principal) return "code-host-principal-mismatch";
      const connection = facet.connections[0];
      const expiresAt = connection.expires_at;
      const status = Date.parse(expiresAt) <= ctx.now() ? "expired" : "configured";
      await ctx.codeHost.replace(facet.principal, status === "expired" ? { status } : connection);
      if (command.defaultForMachineUser) {
        await ctx.codeHost.offerDefault(facet.principal);
        try {
          await ctx.codeHost.setIdentity(connection.account, connection.account + "@users.noreply.github.com");
          ctx.testimony.tooling = { ...ctx.testimony.tooling, gitIdentity: "set" };
        } catch {}
      }
      ctx.testimony.witnessCodeHost({ principalId: facet.principal, commandId: command.commandId, status, expiresAt });
      return status === "expired" ? "connection-expired" : null;
    } finally {
      facet.connections.length = 0;
    }
  } finally {
    plaintext.fill(0);
  }
}

async function handle(command: Command, ctx: CommandContext): Promise<string | null> {
  switch (command.kind) {
    case "pause": {
      const wasPaused = ctx.setPaused(true);
      try {
        await ctx.sync();
        await ctx.writeTestimony();
      } catch (error) {
        ctx.setPaused(wasPaused);
        throw error;
      }
      return null;
    }
    case "resume":
      ctx.idleness.reset();
      ctx.testimony.clearActivity();
      await ctx.resume();
      ctx.setPaused(false);
      return null;
    case "cancel":
      ctx.startCancel(command.graceMilliseconds);
      ctx.setPaused(true);
      try {
        await ctx.stopService();
      } finally {
        ctx.testimony.readiness = { ...ctx.testimony.readiness, state: "degraded", listen: null };
        ctx.idleness.setReady(false);
        ctx.testimony.clearActivity();
        try {
          await ctx.sync();
        } finally {
          await ctx.writeTestimony();
        }
      }
      return null;
    case "pairing-mint":
      return pair(command, ctx);
    case "retire-provider-instance": {
      const result = await ctx.seeder.retire(command.providerKey);
      if (!result.retired) return "instance-not-retired";
      ctx.testimony.retireInstance(command.providerKey, result.instanceId);
      return null;
    }
    case FACET_COMMAND_KIND:
      return applyFacet(command, ctx);
    case CODE_HOST_FACET_COMMAND_KIND:
      return applyCodeHostFacet(command, ctx);
    case RETIRE_CODE_HOST_COMMAND_KIND: {
      if (!ctx.codeHost) return "code-host-configuration-unavailable";
      const status = command.reason === "connection-expired" ? "expired" : "withdrawn";
      await ctx.codeHost.replace(command.principalId, { status });
      const expiresAt = status === "expired" ? new Date(ctx.now()).toISOString() : null;
      ctx.testimony.witnessCodeHost({ principalId: command.principalId, commandId: command.commandId, status, expiresAt });
      return null;
    }
    case SEAT_COMMAND_KIND:
      return ctx.seats ? ctx.seats.accept(command) : "workspace-seat-unavailable";
  }
}

export async function dispatch(command: Command, lane: Lane, ctx: CommandContext): Promise<Acknowledgement> {
  const codeHost = command.kind === CODE_HOST_FACET_COMMAND_KIND || command.kind === RETIRE_CODE_HOST_COMMAND_KIND;
  const detail = codeHost && lane !== "custodian" ? "code-host-command-lane-refused"
    : command.kind === SEAT_COMMAND_KIND && lane !== "custodian" ? "seat-command-lane-refused"
    : await handle(command, ctx).catch(safeErrorName);
  return acknowledgement(command.commandId, command.kind, lane, detail, ctx.now());
}

export class CommandConsumer {
  readonly afterSequence: Record<Lane, number> = { realization: 0, custodian: 0 };
  readonly #acknowledgements = new Map<string, Acknowledgement>();
  #pending: Promise<Acknowledgement | null> = Promise.resolve(null);

  consume(delivery: CommandDelivery, ctx: CommandContext): Promise<Acknowledgement | null> {
    const receipt = this.#pending.then(() => this.#consume(delivery, ctx));
    this.#pending = receipt.catch(() => null);
    return receipt;
  }

  async #consume(delivery: CommandDelivery, ctx: CommandContext): Promise<Acknowledgement | null> {
    const { lane, sequence } = delivery;
    const commandId = delivery.command === null ? delivery.commandId : delivery.command.commandId;
    const previous = this.#acknowledgements.get(commandId);
    if (sequence <= this.afterSequence[lane]) return previous ?? null;
    const ack = previous ?? (delivery.command === null
      ? acknowledgement(commandId, delivery.kind, lane, "command-malformed", ctx.now())
      : await dispatch(delivery.command, lane, ctx));
    this.afterSequence[lane] = sequence;
    this.#acknowledgements.set(commandId, ack);
    ctx.testimony.acknowledge(ack);
    return ack;
  }
}
