import { Injectable, NestMiddleware, Optional } from '@nestjs/common';
import { SchoolEntitlementsService } from '../../modules/entitlements/school-entitlements.service.js';
import { jwtVerify } from 'jose';
import { extractUserId, getJwtSecretKey } from '../utils/user-extractor.util.js';

const EXEMPT_SUSPENSION_PATH_SEGMENTS = [
  '/auth/login',
  '/auth/institution-login',
  '/auth/verify-login-otp',
  '/auth/resend-login-otp',
  '/auth/entitlements',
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
