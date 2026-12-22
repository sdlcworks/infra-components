import {
  ADMISSION_CODE_BYTES, ADMISSION_CODE_TTL_SECONDS, EDGE_SESSION_COOKIE, EDGE_SESSION_ID_BYTES, HANDOFF_TICKET_BYTES, HANDOFF_TICKET_TTL_SECONDS,
  OAUTH_TRANSACTION_TTL_SECONDS, RENEWAL_SKEW_SECONDS,
} from "./constants.ts";
import { GrantEnded, OAuthRefused, PlatformUnavailable, type TokenSet } from "./oauth.ts";
import { randomToken } from "./pkce.ts";

const RENEWAL_RETRY_MILLISECONDS = 5000;
const MAX_TIMER_DELAY = 2_147_483_647;

class ExpiringEntries<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();
  private readonly ttl: number;

  constructor(ttlSeconds: number) {
    this.ttl = ttlSeconds * 1000;
  }

  put(key: string, value: T, now: number): void {
    for (const [entryKey, entry] of this.entries) {
      if (entry.expiresAt > now) break;
      this.entries.delete(entryKey);
    }
    this.entries.set(key, { value, expiresAt: now + this.ttl });
  }

  consume(key: string, now: number, matches: (value: T) => boolean): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return;
    }
    if (!matches(entry.value)) return;
    this.entries.delete(key);
    return entry.value;
  }
}

type Handoff = { sessionId: string; machineName: string; returnPath: string };

type OAuthTransaction = { machineName: string; returnPath: string; verifier: string; clientId: string };

export class OAuthTransactions {
  private readonly entries = new ExpiringEntries<OAuthTransaction & { createdAt: number }>(OAUTH_TRANSACTION_TTL_SECONDS);

  start(state: string, transaction: OAuthTransaction, now: number): void {
    this.entries.put(state, { ...transaction, createdAt: now }, now);
  }

  consume(state: string, now: number): OAuthTransaction | undefined {
    return this.entries.consume(state, now, () => true);
  }
}

export class HandoffTickets {
  private readonly entries = new ExpiringEntries<Handoff>(HANDOFF_TICKET_TTL_SECONDS);

  issue(session: EdgeSession, returnPath: string, now: number): string {
    const ticket = randomToken(HANDOFF_TICKET_BYTES);
    this.entries.put(ticket, { sessionId: session.id, machineName: session.machineName, returnPath }, now);
    session.handoffTicket = ticket;
    return ticket;
  }

  consume(ticket: string, machineName: string, now: number): Handoff | undefined {
    return this.entries.consume(ticket, now, (entry) => entry.machineName === machineName);
  }
}

export type Admission = {
  sessionId: string;
  machineName: string;
  principalId: string;
  operation: string;
  intentDigest: string;
};

export class AdmissionCodes {
  private readonly entries = new ExpiringEntries<Admission>(ADMISSION_CODE_TTL_SECONDS);

  issue(admission: Admission, now: number): string {
    const code = randomToken(ADMISSION_CODE_BYTES);
    this.entries.put(code, admission, now);
    return code;
  }

  consume(code: string, machineName: string, now: number): Admission | undefined {
    return this.entries.consume(code, now, (entry) => entry.machineName === machineName);
  }
}

export type EdgeSession = {
  id: string;
  machineName: string;
  principalId: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  renewable: boolean;
  createdAt: number;
  handoffTicket?: string;
  renewal?: Promise<boolean>;
  renewalTimer?: NodeJS.Timeout;
  disconnects: Set<() => void>;
};

export class EdgeSessions {
  private readonly sessions = new Map<string, EdgeSession>();
  private readonly byMember = new Map<string, EdgeSession>();
  private readonly refresh: (clientId: string, token: string) => Promise<TokenSet>;
  private readonly now: () => number;

  constructor(refresh: (clientId: string, token: string) => Promise<TokenSet>, now: () => number) {
    this.refresh = refresh;
    this.now = now;
  }

  create(input: {
    machineName: string; principalId: string; clientId: string; tokens: TokenSet; requestedAt: number;
  }): EdgeSession {
    const { machineName, principalId, clientId, tokens, requestedAt } = input;
    return this.store({
      id: randomToken(EDGE_SESSION_ID_BYTES),
      machineName, principalId, clientId,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessExpiresAt: requestedAt + tokens.expiresIn * 1000,
      renewable: true,
      createdAt: this.now(),
      disconnects: new Set(),
    });
  }

  admit(machineName: string, principalId: string, expiresAt: number): EdgeSession {
    return this.store({
      id: randomToken(EDGE_SESSION_ID_BYTES),
      machineName, principalId, clientId: "", accessToken: "", refreshToken: "",
      accessExpiresAt: expiresAt,
      renewable: false,
      createdAt: this.now(),
      disconnects: new Set(),
    });
  }

  extend(session: EdgeSession, expiresAt: number): void {
    if (!session.renewable && expiresAt > session.accessExpiresAt) session.accessExpiresAt = expiresAt;
  }

  private store(session: EdgeSession): EdgeSession {
    const key = this.memberKey(session.machineName, session.principalId);
    const previous = this.byMember.get(key);
    if (previous) this.remove(previous);
    this.sessions.set(session.id, session);
    this.byMember.set(key, session);
    return session;
  }

  get(id: string | undefined, machineName: string): EdgeSession | undefined {
    const session = id ? this.sessions.get(id) : undefined;
    if (session?.machineName === machineName) return session;
  }

  renewIfDue(session: EdgeSession, now: number): Promise<boolean> {
    if (!this.sessions.has(session.id)) return Promise.resolve(false);
    if (session.renewal) return session.renewal;
    if (now < session.accessExpiresAt - RENEWAL_SKEW_SECONDS * 1000) return Promise.resolve(true);
    session.renewal = this.renew(session, now).finally(() => { session.renewal = undefined; });
    return session.renewal;
  }

  watch(session: EdgeSession, disconnect: () => void): () => void {
    session.disconnects.add(disconnect);
    this.scheduleRenewal(session);
    return () => {
      session.disconnects.delete(disconnect);
      if (!session.disconnects.size) {
        clearTimeout(session.renewalTimer);
        session.renewalTimer = undefined;
      }
    };
  }

  private async renew(session: EdgeSession, now: number): Promise<boolean> {
    if (!session.renewable) {
      const valid = this.sessions.has(session.id) && now < session.accessExpiresAt;
      if (!valid) this.remove(session);
      return valid;
    }
    try {
      const tokens = await this.refresh(session.clientId, session.refreshToken);
      if (!this.sessions.has(session.id)) return false;
      session.accessToken = tokens.accessToken;
      session.refreshToken = tokens.refreshToken;
      session.accessExpiresAt = now + tokens.expiresIn * 1000;
    } catch (error) {
      if (error instanceof GrantEnded) {
        this.remove(session);
        return false;
      }
      if (!(error instanceof PlatformUnavailable || error instanceof OAuthRefused)) throw error;
    }
    const valid = this.sessions.has(session.id) && this.now() < session.accessExpiresAt;
    if (!valid) this.disconnect(session);
    return valid;
  }

  private scheduleRenewal(session: EdgeSession): void {
    if (session.renewalTimer || !session.disconnects.size) return;
    const remaining = session.accessExpiresAt - this.now();
    if (remaining <= 0) {
      this.disconnect(session);
      return;
    }
    const skew = RENEWAL_SKEW_SECONDS * 1000;
    const delay = Math.min(remaining, Math.max(RENEWAL_RETRY_MILLISECONDS, remaining - skew), MAX_TIMER_DELAY);
    session.renewalTimer = setTimeout(() => { void this.renewUpgrade(session); }, delay).unref();
  }

  private async renewUpgrade(session: EdgeSession): Promise<void> {
    const now = this.now();
    const remaining = session.accessExpiresAt - now;
    if (remaining <= 0) {
      this.disconnect(session);
      return;
    }
    const deadline = setTimeout(() => {
      if (this.now() >= session.accessExpiresAt) this.disconnect(session);
    }, Math.min(remaining, MAX_TIMER_DELAY)).unref();
    try {
      if (!(await this.renewIfDue(session, now))) this.disconnect(session);
    } catch {
      this.disconnect(session);
    } finally {
      clearTimeout(deadline);
      session.renewalTimer = undefined;
      this.scheduleRenewal(session);
    }
  }

  private disconnect(session: EdgeSession): void {
    clearTimeout(session.renewalTimer);
    session.renewalTimer = undefined;
    for (const disconnect of session.disconnects) disconnect();
    session.disconnects.clear();
  }

  private memberKey(machineName: string, principalId: string): string {
    return JSON.stringify([machineName, principalId]);
  }

  private remove(session: EdgeSession): void {
    this.sessions.delete(session.id);
    const key = this.memberKey(session.machineName, session.principalId);
    if (this.byMember.get(key) === session) this.byMember.delete(key);
    this.disconnect(session);
  }
}

export function sessionCookie(id: string): string {
  return `${EDGE_SESSION_COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

export function sessionIdFromCookie(cookie: string | undefined): string | undefined {
  const matches = cookie?.split(";").map((pair) => pair.trim()).filter((pair) => pair.startsWith(EDGE_SESSION_COOKIE + "="));
  if (matches?.length === 1) return matches[0].slice(EDGE_SESSION_COOKIE.length + 1);
}
