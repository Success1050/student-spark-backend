import { Injectable, NestMiddleware, Optional } from '@nestjs/common';
import { SchoolEntitlementsService } from '../../modules/entitlements/school-entitlements.service.js';
import { jwtVerify } from 'jose';
import { extractUserId, getJwtSecretKey } from '../utils/user-extractor.util.js';
import {
  AuthSessionsService,
  SESSION_REPLACED_MESSAGE,
} from '../../modules/auth/auth-sessions.service.js';

const EXEMPT_SUSPENSION_PATH_SEGMENTS = [
  '/auth/login',
  '/auth/institution-login',
  '/auth/verify-login-otp',
  '/auth/resend-login-otp',
  '/auth/entitlements',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/parent/register-with-code',
  '/schools/lookup',
];

/** Paths a signed-out (replaced) device may still call. */
const SESSION_EXEMPT_PATH_SEGMENTS = [
  '/auth/login',
  '/auth/institution-login',
  '/auth/verify-login-otp',
  '/auth/resend-login-otp',
  '/auth/register',
  '/auth/logout',
  '/auth/forgot-password',
  '/auth/reset-password',
  '/auth/parent/register-with-code',
  '/schools/lookup',
];

/**
 * Global UserContextMiddleware
 * Extracts authenticated JWT user & active tenant (`schoolId`) context,
 * resolves cached school or independent entitlement snapshot, and immediately
 * blocks suspended institutions AND suspended individual user accounts.
 */
@Injectable()
export class UserContextMiddleware implements NestMiddleware {
  constructor(
    @Optional()
    private readonly entitlements?: SchoolEntitlementsService,
    @Optional()
    private readonly sessions?: AuthSessionsService,
  ) {}

  async use(req: any, res: any, next: () => void) {
    const authHeader: string | undefined = req?.headers?.authorization;
    req.authVerified = false;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7).trim();
      try {
        // SECURITY: cryptographically verify signature + expiry. A forged or expired token
        // is treated as anonymous (never trusted for identity or role).
        const { payload } = await jwtVerify(token, getJwtSecretKey(), {
          algorithms: ['HS256'],
        });
        const anyPayload = payload as Record<string, any>;
        if (anyPayload.type === 'refresh') {
          throw new Error('Refresh tokens cannot be used as access tokens');
        }
        const tokenUserId = anyPayload.sub || anyPayload.id;
        const tokenSchoolId = anyPayload.activeTenantId || anyPayload.schoolId;
        // One device per account per tenant: a token from a device that has since been replaced
        // (same account signed in for the same school elsewhere) or signed out is rejected.
        const requestPath = String(req.originalUrl || req.url || '');
        if (
          tokenUserId &&
          this.sessions &&
          String(anyPayload.role || '').toUpperCase() !== 'SUPER_ADMIN' &&
          !SESSION_EXEMPT_PATH_SEGMENTS.some((seg) => requestPath.includes(seg))
        ) {
          let state: string = 'OK';
          try {
            state = await this.sessions.check(String(tokenUserId), anyPayload);
          } catch {
            state = 'OK'; // transient DB issue: don't sign everyone out
          }
          if (state !== 'OK') {
            return res.status(401).json({
              success: false,
              statusCode: 401,
              code: state === 'REPLACED' ? 'SESSION_REPLACED' : 'SESSION_REVOKED',
              message:
                state === 'REPLACED'
                  ? SESSION_REPLACED_MESSAGE
                  : 'You have been signed out. Please sign in again.',
            });
          }
        }
        if (tokenUserId) {
          req.authVerified = true;
          req.user = {
            id: tokenUserId,
            sub: tokenUserId,
            email: anyPayload.email,
            role: anyPayload.role || 'STUDENT',
            schoolId: tokenSchoolId,
            activeTenantId: tokenSchoolId,
            membershipId: anyPayload.membershipId,
            mustChangePassword: !!anyPayload.mustChangePassword,
          };
          req.userId = String(tokenUserId).trim();
        }
      } catch {
        req.authInvalid = true;
        req.user = undefined;
        req.userId = undefined;
      }
    }

    const userId = extractUserId(req);
    if (userId) {
      req.userId = userId;
      if (!req.user) {
        req.user = { id: userId, sub: userId };
      } else if (!req.user.id) {
        req.user.id = userId;
      }
    }

    const schoolId = req?.user?.schoolId ? String(req.user.schoolId).trim() : '';
    const userRole = String(req?.user?.role || '').toUpperCase();
    const requestUrl = String(req.originalUrl || req.url || '');
    const isExempt = EXEMPT_SUSPENSION_PATH_SEGMENTS.some((seg) =>
      requestUrl.includes(seg),
    );

    if (req.userId && userRole !== 'SUPER_ADMIN' && this.entitlements) {
      try {
        if (!isExempt) {
          const userSuspension =
            await this.entitlements.getUserSuspensionStatus(req.userId);
          if (userSuspension.isSuspended) {
            return res.status(403).json({
              success: false,
              statusCode: 403,
              code: 'ACCOUNT_SUSPENDED',
              suspensionReason: userSuspension.suspensionReason || null,
              message: userSuspension.suspensionReason
                ? `Your account has been suspended: ${userSuspension.suspensionReason}`
                : 'Your account has been suspended by StudentSpark Administration. You cannot access the app until reinstated.',
            });
          }
        }

        if (schoolId) {
          const snap =
            await this.entitlements.getSchoolEntitlementSnapshot(schoolId);
          if (snap) {
            req.schoolSubscription = snap;
            // The user's own plan can unlock personal features their school's plan doesn't.
            const indSnap = await this.entitlements
              .getIndependentEntitlementSnapshot(req.userId)
              .catch(() => null);
            if (indSnap) req.independentSubscription = indSnap;
          }

          if (!isExempt && snap?.isSuspended) {
            return res.status(403).json({
              success: false,
              statusCode: 403,
              code: 'SCHOOL_SUSPENDED',
              suspensionReason: snap.suspensionReason || null,
              message: snap.suspensionReason
                ? `This institution has been suspended: ${snap.suspensionReason}`
                : 'This institution has been suspended by StudentSpark Administration. Contact your School Administrator.',
            });
          }
        } else {
          const indSnap =
            await this.entitlements.getIndependentEntitlementSnapshot(
              req.userId,
            );
          if (indSnap) {
            req.independentSubscription = indSnap;
          }
        }
      } catch {
        // Allow request pipeline to proceed if transient DB lookup issue occurs
      }
    }

    next();
  }
}
