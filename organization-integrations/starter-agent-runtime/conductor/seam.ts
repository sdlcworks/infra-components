import { randomUUID } from "node:crypto";
import { ScopeProvisionAnswer } from "./allocation.ts";
import type { InteriorStore } from "./interior.ts";
import { IDENTITY_EXPIRED, jwtExpiry, jwtSubject, type ActOutcome, type Answer, type IntentName, type PlatformClient } from "./platform.ts";
import {
  AttachAnswer,
  AttestAnswer,
  ClaimAnswer,
  DiscloseAnswer,
  FilterDeclareAnswer,
  PendingAnswer,
  type ExecutionEnvelope,
  type PendingDemand,
} from "./wire.ts";
import { MESSAGE_ACCEPTED_TYPE, PARTICIPANT_ENROLLED_TYPE } from "./telling.ts";

export { IDENTITY_EXPIRED };
export const INVALID_GRANT = "invalid_grant";
export const ACT_NOT_GRANTED = "act-not-granted";
export const ACT_SURFACE_LACKS_ATTENTION = "act-surface-lacks-attention";
export const EMBODIMENT_CREDENTIAL_ABSENT = "embodiment-credential-absent";
const RENEWAL_MARGIN_MS = 60_000;
const AGENT_OCCURRENCES = [
  "agent.admitted",
  "agent.claimed",
  "agent.unwitnessed",
  "agent.concluded",
  "agent.faulted",
  "agent.revoked",
  "agent.conclusion-demanded",
  "agent.custody-withdrawn",
] as const;

type Witness = "heartbeat" | "concluded" | "faulted";
type Held = { access: string; expiresAt: number };

const fresh = (held: Held | undefined) =>
  held !== undefined && held.expiresAt - Date.now() > RENEWAL_MARGIN_MS;

async function canonicalResource(client: PlatformClient, store: InteriorStore): Promise<string> {
  const stored = store.read().resource;
  if (stored !== undefined) return stored;
  const resource = await client.discoverResource();
  await store.update((draft) => {
    draft.resource = resource;
  });
  return resource;
}

async function retryOnExpiry<T>(
  act: () => Promise<Answer<T>>,
  invalidate: () => void,
): Promise<Answer<T>> {
  const first = await act();
  if (first.ok || first.refusal.kind !== IDENTITY_EXPIRED) return first;
  invalidate();
  return act();
}

export class Standing {
  private held: Held | undefined;

  constructor(
    private readonly client: PlatformClient,
    private readonly store: InteriorStore,
    private readonly runtime: string,
  ) {}

  private redeeming: Promise<string> | undefined;

  bearer(): Promise<string> {
    if (fresh(this.held)) return Promise.resolve(this.held!.access);
    this.redeeming ??= this.redeem().finally(() => {
      this.redeeming = undefined;
    });
    return this.redeeming;
  }

  private async redeem(): Promise<string> {
    const resource = await canonicalResource(this.client, this.store);
    const { refresh_token, client_id } = this.store.read().standing;
    const redeemed = await this.client.redeem(refresh_token, client_id, resource);
    if (!redeemed.ok) throw new StandingRefused(redeemed.refusal.kind);
    const rotated = redeemed.value.refresh_token ?? refresh_token;
    await this.store.update((draft) => {
      draft.standing.refresh_token = rotated;
    });
    this.held = { access: redeemed.value.access_token, expiresAt: jwtExpiry(redeemed.value.access_token) };
    return this.held.access;
  }

  invalidate(): void {
    this.held = undefined;
  }

  private act<T>(intent: IntentName, body: Record<string, unknown>, schema: Parameters<PlatformClient["invoke"]>[3]) {
    return retryOnExpiry(
      async () => this.client.invoke(intent, { body: { runtime: this.runtime, ...body } }, await this.bearer(), schema) as Promise<Answer<T>>,
      () => this.invalidate(),
    );
  }

  async pending(): Promise<Answer<PendingDemand[]>> {
    const answer = await this.act<PendingAnswer>("agent.conduction.pending", {}, PendingAnswer);
    return answer.ok ? { ok: true, value: answer.value.demands ?? [] } : answer;
  }

  scopeProvisions(): Promise<Answer<ScopeProvisionAnswer>> {
    return this.act<ScopeProvisionAnswer>("agent.scope_provision.read", {}, ScopeProvisionAnswer);
  }

  claim(agentId: string): Promise<Answer<ClaimAnswer>> {
    return this.act<ClaimAnswer>("agent.conduction.claim", { agent_id: agentId }, ClaimAnswer);
  }

  attest(
    agentId: string,
    witness: Witness,
    extra?: { outcome?: object; fact?: string; consumption?: object; allocation?: object },
  ): Promise<Answer<AttestAnswer>> {
    return this.act<AttestAnswer>(
      "agent.conduction.attest",
      { agent_id: agentId, act_id: randomUUID(), witness, ...extra },
      AttestAnswer,
    );
  }

  disclose(agentId: string): Promise<Answer<DiscloseAnswer>> {
    return this.act<DiscloseAnswer>("agent.custody.disclose", { agent_id: agentId }, DiscloseAnswer);
  }
}

export class StandingRefused extends Error {
  constructor(readonly kind: string) {
    super(`standing-credential-refused:${kind}`);
  }
}

export class Embodiment {
  private held: Held | undefined;
  private readonly granted: Set<string>;

  private constructor(
    private readonly client: PlatformClient,
    private readonly store: InteriorStore,
    private readonly agentId: string,
    readonly heldIdentityId: string,
    envelope: ExecutionEnvelope,
    held: Held,
  ) {
    this.held = held;
    this.granted = new Set((envelope.available_acts ?? []).map((act) => act.name));
  }

  static async redeem(
    client: PlatformClient,
    store: InteriorStore,
    envelope: ExecutionEnvelope,
    admittedAt: string,
  ): Promise<Answer<Embodiment>> {
    const agentId = envelope.agent_id;
    const prior = store.read().agents[agentId];
    const refreshToken = prior?.embodiment.refresh_token || envelope.credential.refresh_token;
    const clientId = prior?.embodiment.client_id || envelope.credential.client_id;
    if (!refreshToken || !clientId) {
      return { ok: false, refusal: { kind: EMBODIMENT_CREDENTIAL_ABSENT, message: agentId, status: 0 } };
    }
    const redeemed = await Embodiment.exchange(client, store, agentId, refreshToken, clientId, admittedAt, envelope);
    if (!redeemed.ok) return redeemed;
    const { access, heldIdentityId } = redeemed.value;
    return {
      ok: true,
      value: new Embodiment(client, store, agentId, heldIdentityId, envelope, {
        access,
        expiresAt: jwtExpiry(access),
      }),
    };
  }

  private static async exchange(
    client: PlatformClient,
    store: InteriorStore,
    agentId: string,
    refreshToken: string,
    clientId: string,
    admittedAt: string,
    envelope: ExecutionEnvelope,
  ): Promise<Answer<{ access: string; heldIdentityId: string }>> {
    const resource = await canonicalResource(client, store);
    const redeemed = await client.redeem(refreshToken, clientId, resource);
    if (!redeemed.ok) return redeemed;
    const access = redeemed.value.access_token;
    const heldIdentityId = jwtSubject(access);
    const rotated = redeemed.value.refresh_token ?? refreshToken;
    await store.update((draft) => {
      const existing = draft.agents[agentId];
      const stored = {
        ...envelope,
        credential: { refresh_token: rotated, client_id: clientId, chain_root_id: envelope.credential.chain_root_id },
      };
      draft.agents[agentId] = {
        agent_id: agentId,
        admitted_at: existing?.admitted_at ?? admittedAt,
        claimed_at: existing?.claimed_at ?? new Date().toISOString(),
        envelope: stored,
        embodiment: { refresh_token: rotated, client_id: clientId, held_identity_id: heldIdentityId },
        attention_attached: existing?.attention_attached ?? false,
        cursor: existing?.cursor,
        frontier: existing?.frontier ?? {},
      };
    });
    return { ok: true, value: { access, heldIdentityId } };
  }

  private redeeming: Promise<string> | undefined;

  bearer(): Promise<string> {
    if (fresh(this.held)) return Promise.resolve(this.held!.access);
    this.redeeming ??= this.renew().finally(() => {
      this.redeeming = undefined;
    });
    return this.redeeming;
  }

  private async renew(): Promise<string> {
    const agent = this.store.read().agents[this.agentId];
    if (agent === undefined) throw new EmbodimentRefused(EMBODIMENT_CREDENTIAL_ABSENT);
    const redeemed = await Embodiment.exchange(
      this.client,
      this.store,
      this.agentId,
      agent.embodiment.refresh_token,
      agent.embodiment.client_id,
      agent.admitted_at,
      agent.envelope,
    );
    if (!redeemed.ok) throw new EmbodimentRefused(redeemed.refusal.kind);
    this.held = { access: redeemed.value.access, expiresAt: jwtExpiry(redeemed.value.access) };
    return this.held.access;
  }

  invalidate(): void {
    this.held = undefined;
  }

  carry<T>(send: (bearer: string) => Promise<Answer<T>>): Promise<Answer<T>> {
    return retryOnExpiry(async () => send(await this.bearer()), () => this.invalidate());
  }

  allows(intent: IntentName | "conversation.subscribe"): boolean {
    return this.granted.has(intent);
  }

  act<T>(
    intent: IntentName,
    input: Record<string, unknown>,
    schema: Parameters<PlatformClient["invoke"]>[3],
  ): Promise<Answer<T>> {
    return retryOnExpiry(
      async () => this.client.invoke(intent, input, await this.bearer(), schema) as Promise<Answer<T>>,
      () => this.invalidate(),
    );
  }

  perform(act: string, input: unknown): Promise<Answer<ActOutcome>> {
    if (!this.granted.has(act)) {
      return Promise.resolve({ ok: false, refusal: { kind: ACT_NOT_GRANTED, message: act, status: 0 } });
    }
    return retryOnExpiry(
      async () => this.client.perform(act, input, await this.bearer()),
      () => this.invalidate(),
    );
  }
}

export class EmbodimentRefused extends Error {
  constructor(readonly kind: string) {
    super(`embodiment-credential-refused:${kind}`);
  }
}

export const attentionFilterName = (agentId: string) => `starter-agent-${agentId}`;

export function attentionCriteria(envelope: ExecutionEnvelope) {
  return {
    clauses: [
      { pattern: MESSAGE_ACCEPTED_TYPE, subjects: [{ reference: "project" as const, in: [envelope.project_id] }] },
      { pattern: PARTICIPANT_ENROLLED_TYPE, subjects: [{ reference: "participant" as const, attached_identity: true }] },
      ...AGENT_OCCURRENCES.map((pattern) => ({
        pattern,
        subjects: [{ reference: "agent" as const, in: [envelope.agent_id] }],
      })),
    ],
  };
}

export async function performAttentionDuty(
  client: PlatformClient,
  embodiment: Embodiment,
  envelope: ExecutionEnvelope,
): Promise<Answer<void>> {
  if (!embodiment.allows("notification.filter_declare") || !embodiment.allows("notification.attach")) {
    return { ok: false, refusal: { kind: ACT_SURFACE_LACKS_ATTENTION, message: envelope.agent_id, status: 0 } };
  }
  const name = attentionFilterName(envelope.agent_id);
  const declared = await embodiment.act(
    "notification.filter_declare",
    { name, criteria: attentionCriteria(envelope) },
    FilterDeclareAnswer,
  );
  if (!declared.ok) return declared;
  const attached = await embodiment.act(
    "notification.attach",
    { filter: name, identity: embodiment.heldIdentityId },
    AttachAnswer,
  );
  return attached.ok ? { ok: true, value: undefined } : attached;
}

export const heartbeatSeconds = (attestBoundSeconds: number) => Math.max(1, Math.floor(attestBoundSeconds / 3));
