import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  ALL_INDEPENDENT_FEATURE_KEYS,
  isPersonalCoverageFeature,
  personalPlanCovers,
  schoolPlanCovers,
} from '../../modules/entitlements/school-entitlements.service.js';
import {
  SCHOOL_MODULE_KEY,
  SchoolFeatureModule,
} from '../decorators/school-module.decorator.js';

/**
 * Verifies that a School Tenant's active subscription plan OR an Independent Learner's
 * plan (when billing enforcement is enabled by SuperAdmin) includes the requested module(s),
 * and that neither the school nor the account is suspended.
 */
@Injectable()
export class SchoolModuleGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredModules = this.reflector.getAllAndOverride<
      SchoolFeatureModule[]
    >(SCHOOL_MODULE_KEY, [context.getHandler(), context.getClass()]);

    const request = context.switchToHttp().getRequest();
    const user = request.user;
    if (user?.role === 'SUPER_ADMIN') return true;

    const subscription = request.schoolSubscription;
    const indSubscription = request.independentSubscription;

    if (subscription?.isSuspended) {
      throw new ForbiddenException({
        code: 'SCHOOL_SUSPENDED',
        suspensionReason: subscription.suspensionReason || null,
        message: subscription.suspensionReason
          ? `${subscription.schoolName} has been suspended: ${subscription.suspensionReason}`
          : `${subscription.schoolName} has been suspended by StudentSpark Administration.`,
      });
    }

    if (!requiredModules || requiredModules.length === 0) return true;

    if (!subscription) {
      if (!indSubscription || !indSubscription.billingEnforced) {
        return true;
      }

      const applicableIndModules = requiredModules.filter((m) =>
        (ALL_INDEPENDENT_FEATURE_KEYS as string[]).includes(m),
      );

      if (applicableIndModules.length === 0) {
        return true;
      }

      const enabledIndModules: string[] = indSubscription.enabledModules || [];
      if (!applicableIndModules.every((mod) => enabledIndModules.includes(mod))) {
        const reasonPrefix = indSubscription.isPlanExpired
          ? `Your ${indSubscription.planName} plan has expired.`
          : `Your current plan (${indSubscription.planName}) does not include [${applicableIndModules.join(', ')}].`;

        throw new ForbiddenException({
          code: 'MODULE_LOCKED',
          requiredModules: applicableIndModules,
          isPlanExpired: Boolean(indSubscription.isPlanExpired),
          tierName: indSubscription.planName,
          message: `${reasonPrefix} Upgrade your plan to unlock full access.`,
        });
      }

      return true;
    }

    // School plan covers it, or (for personal features like chats, games, e-library, AI tools)
    // the user's own plan does. "Personal only" features ignore the school plan.
    const missing = requiredModules.filter((mod) => !schoolPlanCovers(subscription, mod));
    const personalMissing = missing.filter((mod) => isPersonalCoverageFeature(mod));
    if (missing.length > 0 && personalMissing.length === missing.length) {
      if (personalMissing.every((mod) => personalPlanCovers(indSubscription, mod))) return true;
      const personalOnly = personalMissing.some((mod) => subscription.personalCoverage?.[mod] === 'personal_only');
      throw new ForbiddenException({
        code: 'MODULE_LOCKED',
        requiredModules: personalMissing,
        personalUnlock: true,
        // Personal-only: same "upgrade your plan" sheet as independents. Otherwise: own plan or ask the school.
        isIndependent: personalOnly,
        canSubscribePersonally: !personalOnly,
        isPlanExpired: false,
        tierName: indSubscription?.planName || subscription.tierName,
        message: personalOnly
          ? 'This feature comes with a personal plan. Upgrade your own plan to unlock it.'
          : `Your school's plan (${subscription.tierName}) doesn't include this feature. Unlock it with your own plan, or ask your school to add it.`,
      });
    }

    if (missing.length > 0) {
      const reasonPrefix = subscription.isPlanExpired
        ? `Your institution's subscription plan (${subscription.tierName}) has expired.`
        : `Your institution's current plan (${subscription.tierName}) does not include [${requiredModules.join(', ')}].`;

      throw new ForbiddenException({
        code: 'MODULE_LOCKED',
        requiredModules,
        isPlanExpired: Boolean(subscription.isPlanExpired),
        tierName: subscription.tierName,
        message: `${reasonPrefix} Please contact your School Administrator to renew or upgrade.`,
      });
    }

    return true;
  }
}
