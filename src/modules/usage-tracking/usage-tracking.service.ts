import { ForbiddenException, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { SchoolEntitlementsService } from '../entitlements/school-entitlements.service.js';

export type TrackedAction =
  | 'note_upload'
  | 'study_plan_generate'
  | 'pq_generate'
  | 'quiz_generate'
  | 'past_question_upload';

const PLAN_LIMITS: Record<
  TrackedAction,
  Record<'free' | 'premium' | 'pro', number>
> = {
  note_upload: { free: 2, premium: 5, pro: Infinity },
  study_plan_generate: { free: 1, premium: 3, pro: Infinity },
  pq_generate: { free: 2, premium: 5, pro: Infinity },
  quiz_generate: { free: 2, premium: 5, pro: Infinity },
  past_question_upload: { free: 2, premium: 5, pro: Infinity },
};

@Injectable()
export class UsageTrackingService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    private readonly entitlements?: SchoolEntitlementsService,
  ) {}

  /**
   * True when the user is on a PAID plan: an active non-free school tier (school members)
   * or an active non-free independent plan. Used for premium-only features such as
   * summarizing full textbooks / scanned (OCR) documents.
   */
  async hasPaidAccess(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        plan: true,
        role: true,
        schoolId: true,
        subscriptionEnd: true,
        memberships: { orderBy: { isDefault: 'desc' }, take: 1, select: { schoolId: true } },
      },
    });
    if (!user) return false;
    if (String(user.role).toUpperCase() === 'SUPER_ADMIN') return true;

    const schoolId = user.memberships?.[0]?.schoolId || user.schoolId || null;
    if (schoolId && this.entitlements) {
      const snap = await this.entitlements.getSchoolEntitlementSnapshot(schoolId);
      if (snap && !snap.isPlanExpired && !snap.isFreeTier) return true;
    }

    if (this.entitlements) {
      const ind = await this.entitlements.getIndependentEntitlementSnapshot(userId);
      if (ind && !ind.isPlanExpired && !ind.isFreeTier) return true;
    }

    const notExpired = !user.subscriptionEnd || user.subscriptionEnd.getTime() > Date.now();
    return user.plan !== 'free' && notExpired;
  }

  async verifyQuota(
    userId: string,
    actionType: TrackedAction,
  ): Promise<{ plan: 'free' | 'premium' | 'pro'; limit: number; usedToday: number }> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        plan: true,
        schoolId: true,
        role: true,
        memberships: {
          orderBy: { isDefault: 'desc' },
          take: 1,
          select: { schoolId: true },
        },
      },
    });

    const userPlan = (user?.plan ?? 'free') as 'free' | 'premium' | 'pro';

    if (String(user?.role || '').toUpperCase() === 'SUPER_ADMIN') {
      return { plan: userPlan, limit: Infinity, usedToday: 0 };
    }

    const resolvedSchoolId =
      user?.memberships?.[0]?.schoolId || user?.schoolId || null;

    if (this.entitlements) {
      const flags = await this.entitlements.getBillingEnforcementFlags();

      if (resolvedSchoolId) {
        if (!flags.enforceInstitutionSubscriptions) {
          return { plan: userPlan, limit: Infinity, usedToday: 0 };
        }
        const schoolSnap =
          await this.entitlements.getSchoolEntitlementSnapshot(resolvedSchoolId);
        if (
          schoolSnap &&
          !schoolSnap.enabledModules.includes('AI_STUDY_TOOLS')
        ) {
          // The school doesn't cover AI tools (plan ended or not included). A student's OWN paid
          // plan still counts: "whichever covers you wins" for personal learning features.
          const personal = await this.entitlements.getIndependentEntitlementSnapshot(userId);
          const hasOwnPlan = Boolean(personal && !personal.isFreeTier && !personal.isPlanExpired);
          if (!hasOwnPlan) {
            throw new ForbiddenException({
              code: 'MODULE_LOCKED',
              requiredModules: ['AI_STUDY_TOOLS'],
              isPlanExpired: Boolean(schoolSnap.isPlanExpired),
              tierName: schoolSnap.tierName,
              // Lets the app offer "Ask my school to renew" + "Continue with my own plan".
              schoolCoverageEnded: true,
              canSubscribePersonally: true,
              message: schoolSnap.isPlanExpired
                ? `Your school's plan (${schoolSnap.tierName}) has ended. Ask your school to renew, or get your own plan to keep using AI Study Tools.`
                : `AI Study Tools isn't included in your school's plan (${schoolSnap.tierName}). Ask your school to upgrade, or get your own plan.`,
            });
          }
          // Fall through to the student's own plan limits below.
        } else {
          return { plan: userPlan, limit: Infinity, usedToday: 0 };
        }
      }

      // Independent learner, or a school student using their own plan
      if (!flags.enforceIndependentSubscriptions) {
        return { plan: userPlan, limit: Infinity, usedToday: 0 };
      }

      const indSnap =
        await this.entitlements.getIndependentEntitlementSnapshot(userId);

      let limit = PLAN_LIMITS[actionType][userPlan] ?? PLAN_LIMITS[actionType].free;
      if (indSnap) {
        if (
          (actionType === 'pq_generate' ||
            actionType === 'past_question_upload') &&
          !indSnap.enabledModules.includes('PQ_PREDICTOR')
        ) {
          throw new ForbiddenException({
            code: 'MODULE_LOCKED',
            requiredModules: ['PQ_PREDICTOR'],
            isPlanExpired: Boolean(indSnap.isPlanExpired),
            tierName: indSnap.planName,
            message: `Past Question Predictor is locked on your ${indSnap.planName} plan. Upgrade to Premium Scholar or Unlimited Pro to unlock it.`,
          });
        }

        const mappedLimit =
          actionType === 'note_upload'
            ? indSnap.dailyLimits.noteUpload
            : actionType === 'study_plan_generate'
              ? indSnap.dailyLimits.studyPlan
              : actionType === 'quiz_generate'
                ? indSnap.dailyLimits.quizGenerate
                : indSnap.dailyLimits.pqGenerate;

        limit = mappedLimit < 0 ? Infinity : mappedLimit;
      }

      if (limit === Infinity) {
        return {
          plan: (indSnap?.planCode || userPlan) as 'free' | 'premium' | 'pro',
          limit: Infinity,
          usedToday: 0,
        };
      }

      const today = new Date().toISOString().split('T')[0];
      const records = await this.prisma.usageTracking.findMany({
        where: { userId, actionType, actionDate: today },
      });
      const usedToday = records.reduce((sum, r) => sum + (r.count || 1), 0);

      if (usedToday >= limit) {
        throw new ForbiddenException({
          error: `Daily limit reached for ${indSnap?.planName || userPlan} (${limit} per day). Upgrade your plan for more access.`,
          limitReached: true,
        });
      }

      return {
        plan: (indSnap?.planCode || userPlan) as 'free' | 'premium' | 'pro',
        limit,
        usedToday,
      };
    }

    const limit =
      PLAN_LIMITS[actionType][userPlan] ?? PLAN_LIMITS[actionType].free;
    if (limit === Infinity) {
      return { plan: userPlan, limit, usedToday: 0 };
    }

    const today = new Date().toISOString().split('T')[0];
    const records = await this.prisma.usageTracking.findMany({
      where: { userId, actionType, actionDate: today },
    });
    const usedToday = records.reduce((sum, r) => sum + (r.count || 1), 0);

    if (usedToday >= limit) {
      throw new ForbiddenException({
        error: `Daily limit reached for ${userPlan} plan (${limit} per day). Upgrade your plan for more access.`,
        limitReached: true,
      });
    }

    return { plan: userPlan, limit, usedToday };
  }

  async recordUsage(userId: string, actionType: TrackedAction): Promise<string> {
    const today = new Date().toISOString().split('T')[0];
    const created = await this.prisma.usageTracking.create({
      data: {
        userId,
        actionType,
        actionDate: today,
        count: 1,
      },
    });
    return created.id;
  }

  async rollbackUsage(usageRecordId: string | null): Promise<void> {
    if (!usageRecordId) return;
    await this.prisma.usageTracking
      .delete({ where: { id: usageRecordId } })
      .catch(() => undefined);
  }
}
