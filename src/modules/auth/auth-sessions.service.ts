import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';

export const PERSONAL_TENANT = 'personal';

/** Tenant a token belongs to: the school it was issued for, or "personal" (independent use). */
export function tenantKeyOf(schoolId?: string | null): string {
  const id = typeof schoolId === 'string' ? schoolId.trim() : '';
  return id || PERSONAL_TENANT;
}

/** Tenant key from a verified access-token payload. */
export function tenantKeyFromPayload(payload: Record<string, any>): string {
  return tenantKeyOf(payload?.activeTenantId || payload?.schoolId || null);
}

export type SessionCheck = 'OK' | 'REPLACED' | 'REVOKED';

/** Called when sessions are revoked so live sockets on the old device can be told / dropped. */
export type SessionKickListener = (event: {
  userId: string;
  tenantKey: string;
  /** The session that is still valid (the new device), or null when everything was signed out. */
  keepSessionId: string | null;
  reason: string;
}) => void;

const CACHE_MS = 30_000; // entries are cleared on sign-in/sign-out/revoke in this process

/**
 * Rule: an account can be signed in on only ONE device per tenant at a time. The same account
 * may be signed in on different devices for DIFFERENT tenants (e.g. teacher at school A on one
 * phone, parent at school B on another). Signing in again for the same tenant signs the older
 * device out ("newest device wins", so a lost phone never locks anyone out).
 *
 * Tokens carry `sid`. Tokens issued before this existed (no `sid`) keep working only until the
 * account signs in for that tenant again (any session row for the tenant invalidates them).
 */
@Injectable()
export class AuthSessionsService {
  private readonly logger = new Logger(AuthSessionsService.name);
  private readonly cache = new Map<string, { latestId: string | null; revoked: boolean; reason?: string | null; at: number }>();
  private readonly listeners: SessionKickListener[] = [];

  constructor(private readonly prisma: PrismaService) {}

  onKick(listener: SessionKickListener) {
    this.listeners.push(listener);
  }

  private emitKick(event: Parameters<SessionKickListener>[0]) {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err: any) {
        this.logger.warn(`Session kick listener failed: ${err?.message}`);
      }
    }
  }

  private key(userId: string, tenantKey: string) {
    return `${userId}|${tenantKey}`;
  }

  /** New sign-in: revoke every other session of this account in this tenant, return the new id. */
  async startSession(userId: string, schoolId: string | null | undefined, deviceLabel?: string | null): Promise<string> {
    const tenantKey = tenantKeyOf(schoolId);
    const now = new Date();
    const [revoked, created] = await this.prisma.$transaction([
      this.prisma.authSession.updateMany({
        where: { userId, tenantKey, revokedAt: null },
        data: { revokedAt: now, revokedReason: 'REPLACED' },
      }),
      this.prisma.authSession.create({
        data: { userId, tenantKey, deviceLabel: deviceLabel ? String(deviceLabel).slice(0, 120) : null },
        select: { id: true },
      }),
    ]);
    this.cache.set(this.key(userId, tenantKey), { latestId: created.id, revoked: false, at: Date.now() });
    // Always kick: an older device may hold a pre-session token (no sid) even when nothing was revoked.
    this.emitKick({ userId, tenantKey, keepSessionId: created.id, reason: 'REPLACED' });
    if (revoked.count > 0) this.logger.log(`User ${userId} signed in on a new device (${tenantKey}); ${revoked.count} older session(s) signed out.`);
    return created.id;
  }

  /** Sign out of one session (logout button). */
  async endSession(sessionId: string, userId: string) {
    const s = await this.prisma.authSession.findFirst({ where: { id: sessionId, userId }, select: { tenantKey: true } });
    if (!s) return;
    await this.prisma.authSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'LOGOUT' },
    });
    this.cache.delete(this.key(userId, s.tenantKey));
  }

  /**
   * Sign the account out everywhere (password reset, removed from school, etc.). Writes a revoked
   * marker for every tenant the account belongs to so old tokens without `sid` stop working too.
   */
  async revokeAll(userId: string, reason = 'RESET') {
    const now = new Date();
    const [user, memberships, seen] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { schoolId: true } }),
      this.prisma.membership.findMany({ where: { userId }, select: { schoolId: true } }),
      this.prisma.authSession.findMany({ where: { userId }, distinct: ['tenantKey'], select: { tenantKey: true } }),
    ]);
    const tenants = new Set<string>([
      PERSONAL_TENANT,
      ...memberships.map((m) => m.schoolId),
      ...seen.map((r) => r.tenantKey),
    ]);
    if (user?.schoolId) tenants.add(user.schoolId);
    await this.prisma.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now, revokedReason: reason } });
    // A password reset also forgets remembered devices (the next sign-in asks for a code again where required).
    await this.prisma.trustedDevice.deleteMany({ where: { userId } }).catch(() => undefined);
    await this.prisma.authSession.createMany({
      data: [...tenants].map((tenantKey) => ({ userId, tenantKey, revokedAt: now, revokedReason: reason, deviceLabel: 'marker' })),
    });
    for (const tenantKey of tenants) {
      this.cache.delete(this.key(userId, tenantKey));
      this.emitKick({ userId, tenantKey, keepSessionId: null, reason });
    }
  }

  /** Is this token still the account's active session for its tenant? */
  async check(userId: string, payload: Record<string, any>): Promise<SessionCheck> {
    const tenantKey = tenantKeyFromPayload(payload);
    const sid = typeof payload?.sid === 'string' ? payload.sid : null;
    const k = this.key(userId, tenantKey);
    let entry = this.cache.get(k);
    if (!entry || Date.now() - entry.at > CACHE_MS) {
      const latest = await this.prisma.authSession.findFirst({
        where: { userId, tenantKey },
        orderBy: { createdAt: 'desc' },
        select: { id: true, revokedAt: true, revokedReason: true },
      });
      entry = { latestId: latest?.id ?? null, revoked: Boolean(latest?.revokedAt), reason: latest?.revokedReason, at: Date.now() };
      this.cache.set(k, entry);
      if (this.cache.size > 20_000) this.cache.clear();
    }
    // Signed out everywhere (password reset / removed) rather than by a newer device.
    const wipedOut = entry.revoked && entry.reason !== 'REPLACED' && entry.reason !== 'LOGOUT';
    if (!sid) {
      // Pre-session token: valid only while this tenant has never had a tracked session.
      if (!entry.latestId) return 'OK';
      return wipedOut ? 'REVOKED' : 'REPLACED';
    }
    if (entry.latestId === sid) return entry.revoked ? 'REVOKED' : 'OK';
    return wipedOut ? 'REVOKED' : 'REPLACED';
  }
}

export const SESSION_REPLACED_MESSAGE =
  'You were signed out because your account was signed in on another device.';

@Global()
@Module({
  providers: [AuthSessionsService],
  exports: [AuthSessionsService],
})
export class AuthSessionsModule {}
