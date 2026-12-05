import { ForbiddenException, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { personalPlanCovers, schoolPlanCovers, SchoolEntitlementsService } from '../entitlements/school-entitlements.service.js';
import { SparkCreditsService } from '../credits/spark-credits.service.js';

/** verifyQuota let this use go past the daily limit because credits will pay for it. */
const PENDING_CREDIT_MS = 15 * 60 * 1000;

export type TrackedAction =
  | 'note_upload'
  | 'study_plan_generate'
  | 'pq_generate'
  | 'quiz_generate'
  | 'past_question_upload'
  | 'ai_tutor';

const PLAN_LIMITS: Record<
  TrackedAction,
  Record<'free' | 'premium' | 'pro', number>
> = {
  note_upload: { free: 2, premium: 5, pro: Infinity },
  study_plan_generate: { free: 1, premium: 3, pro: Infinity },
  pq_generate: { free: 2, premium: 5, pro: Infinity },
  quiz_generate: { free: 2, premium: 5, pro: Infinity },
  past_question_upload: { free: 2, premium: 5, pro: Infinity },
  ai_tutor: { free: 10, premium: 50, pro: Infinity },
};

@Injectable()
export class UsageTrackingService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    private readonly entitlements?: SchoolEntitlementsService,
    @Optional()
    private readonly credits?: SparkCreditsService,
  ) {}

  /** userId|action -> FIFO queue of credits to charge when recordUsage runs (set when over the daily limit). */
  private readonly pendingCredit = new Map<string, Array<{ cost: number; at: number }>>();

  /**
   * Daily limit reached: pay with Spark Credits if the user has enough (and auto-use is on),
   * otherwise refuse with everything the app needs to offer "Buy credits" / "Upgrade".
   */
  private async overLimit(
    userId: string,
    actionType: TrackedAction,
    limit: number,
    usedToday: number,
    planLabel: string,
  ): Promise<{ creditCost: number }> {
    const cover = this.credits ? await this.credits.canCover(userId, actionType).catch(() => null) : null;
    if (cover?.covered) {
      const key = `${userId}|${actionType}`;
      const now = Date.now();
      const fresh = (this.pendingCredit.get(key) || []).filter(
        (entry) => now - entry.at < PENDING_CREDIT_MS,
      );
      fresh.push({ cost: cover.cost, at: now });
      this.pendingCredit.set(key, fresh);
      return { creditCost: cover.cost };
    }
    const creditsOn = Boolean(cover?.enabled);
    throw new ForbiddenException({
      code: 'DAILY_LIMIT_REACHED',
      limitReached: true,
      action: actionType,
      limit,
      usedToday,
      creditCost: cover?.cost ?? null,
      creditBalance: cover?.balance ?? 0,
      canBuyCredits: creditsOn,
      autoUseCredits: cover?.autoUse ?? true,
      error: `Daily limit reached for ${planLabel} (${limit} per day).`,
      message: creditsOn
        ? cover && cover.balance >= cover.cost && !cover.autoUse
          ? `You've used all ${limit} for today on ${planLabel}. Turn on "Use credits automatically" to continue with ${cover.cost} credit${cover.cost === 1 ? '' : 's'}, or upgrade your plan.`
          : `You've used all ${limit} for today on ${planLabel}. Continue with ${cover?.cost} Spark Credit${cover?.cost === 1 ? '' : 's'} (you have ${cover?.balance ?? 0}) or upgrade your plan.`
        : `Daily limit reached for ${planLabel} (${limit} per day). Upgrade your plan for more access.`,
    });
  }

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
      // School Free Launch Mode unlocks everything for the school's members.
      // "Personal only" AI tools: the school's plan doesn't count.
      const personalOnly = snap?.personalCoverage?.AI_STUDY_TOOLS === 'personal_only';
      if (snap && !personalOnly && (!snap.billingEnforced || (!snap.isPlanExpired && !snap.isFreeTier))) return true;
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
  ): Promise<{ plan: 'free' | 'premium' | 'pro'; limit: number; usedToday: number; paidWithCredits?: number }> {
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
        const schoolSnap =
          await this.entitlements.getSchoolEntitlementSnapshot(resolvedSchoolId);
        if (!schoolSnap || schoolPlanCovers(schoolSnap, 'AI_STUDY_TOOLS')) {
          return { plan: userPlan, limit: Infinity, usedToday: 0 };
        }
        // The school doesn't cover AI tools (not in its plan, plan ended, or the super admin made
        // them "personal only"). The student's OWN plan applies: its daily limits, then credits.
        const personal = await this.entitlements.getIndependentEntitlementSnapshot(userId);
        if (!personalPlanCovers(personal, 'AI_STUDY_TOOLS')) {
          const personalOnly = schoolSnap.personalCoverage?.AI_STUDY_TOOLS === 'personal_only';
          throw new ForbiddenException({
            code: 'MODULE_LOCKED',
            requiredModules: ['AI_STUDY_TOOLS'],
            isPlanExpired: Boolean(schoolSnap.isPlanExpired),
            tierName: schoolSnap.tierName,
            // Lets the app offer "Ask my school to renew" + "Continue with my own plan".
            schoolCoverageEnded: !personalOnly,
            personalUnlock: true,
            canSubscribePersonally: !personalOnly,
            isIndependent: personalOnly,
            message: personalOnly
              ? 'AI Study Tools come with a personal plan. Upgrade your own plan to unlock them.'
              : schoolSnap.isPlanExpired
                ? `Your school's plan (${schoolSnap.tierName}) has ended. Ask your school to renew, or get your own plan to keep using AI Study Tools.`
                : `AI Study Tools isn't included in your school's plan (${schoolSnap.tierName}). Ask your school to upgrade, or get your own plan.`,
          });
        }
        // Fall through to the student's own plan limits below.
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
          const cover = this.credits
            ? await this.credits.canCover(userId, actionType).catch(() => null)
            : null;
          if (cover?.covered) {
            const { creditCost } = await this.overLimit(
              userId,
              actionType,
              0,
              0,
              indSnap.planName,
            );
            return {
              plan: (indSnap.planCode || userPlan) as 'free' | 'premium' | 'pro',
              limit: 0,
              usedToday: 0,
              paidWithCredits: creditCost,
            };
          }
          const pqMsg =
            cover && cover.enabled && cover.balance >= cover.cost && !cover.autoUse
              ? `Past Question Predictor isn't included in your ${indSnap.planName} plan. Turn on "Auto-Use Spark Credits" to continue with ${cover.cost} Spark Credit${cover.cost === 1 ? '' : 's'} (you have ${cover.balance}), or upgrade your plan.`
              : cover?.enabled
                ? `Past Question Predictor isn't included in your ${indSnap.planName} plan. Continue with ${cover.cost} Spark Credit${cover.cost === 1 ? '' : 's'} (you have ${cover.balance}) or upgrade your plan.`
                : `Past Question Predictor is locked on your ${indSnap.planName} plan. Upgrade to Premium Scholar or Unlimited Pro to unlock it.`;
          throw new ForbiddenException({
            code: 'MODULE_LOCKED',
            requiredModules: ['PQ_PREDICTOR'],
            isPlanExpired: Boolean(indSnap.isPlanExpired),
            tierName: indSnap.planName,
            creditCost: cover?.cost ?? null,
            creditBalance: cover?.balance ?? 0,
            autoUseCredits: cover?.autoUse ?? true,
            canBuyCredits: Boolean(cover?.enabled),
            message: pqMsg,
          });
        }

        const mappedLimit =
          actionType === 'note_upload'
            ? indSnap.dailyLimits.noteUpload
            : actionType === 'study_plan_generate'
              ? indSnap.dailyLimits.studyPlan
              : actionType === 'quiz_generate'
                ? indSnap.dailyLimits.quizGenerate
                : actionType === 'ai_tutor'
                  ? indSnap.dailyLimits.aiTutor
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
        const { creditCost } = await this.overLimit(userId, actionType, limit, usedToday, indSnap?.planName || userPlan);
        return {
          plan: (indSnap?.planCode || userPlan) as 'free' | 'premium' | 'pro',
          limit,
          usedToday,
          paidWithCredits: creditCost,
        };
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
      const { creditCost } = await this.overLimit(userId, actionType, limit, usedToday, `the ${userPlan} plan`);
      return { plan: userPlan, limit, usedToday, paidWithCredits: creditCost };
    }

    return { plan: userPlan, limit, usedToday };
  }

  async recordUsage(userId: string, actionType: TrackedAction): Promise<string> {
    const today = new Date().toISOString().split('T')[0];
    // Over the daily limit and verifyQuota approved paying with credits: charge them now.
    let creditsSpent = 0;
    const key = `${userId}|${actionType}`;
    const queue = this.pendingCredit.get(key);
    const now = Date.now();
    const pending = queue?.find((entry) => now - entry.at < PENDING_CREDIT_MS);
    if (queue) {
      const idx = pending ? queue.indexOf(pending) : -1;
      const remaining = queue.filter((entry, i) => i > idx && now - entry.at < PENDING_CREDIT_MS);
      if (remaining.length > 0) this.pendingCredit.set(key, remaining);
      else this.pendingCredit.delete(key);
    }
    if (pending && this.credits) {
      const paid = await this.credits.spend(userId, actionType, pending.cost);
      if (!paid) {
        // Balance changed since the check (credits spent elsewhere in the meantime).
        throw new ForbiddenException({
          code: 'DAILY_LIMIT_REACHED',
          limitReached: true,
          canBuyCredits: true,
          message: "You've reached today's limit and don't have enough Spark Credits left. Top up or upgrade to continue.",
        });
      }
      creditsSpent = paid.spent;
    }
    const created = await this.prisma.usageTracking.create({
      data: {
        userId,
        actionType,
        actionDate: today,
        count: 1,
        creditsSpent,
      },
    });
    return created.id;
  }

  /** Undo a recorded use (the action failed). Credits paid for it are refunded. */
  async rollbackUsage(usageRecordId: string | null): Promise<void> {
    if (!usageRecordId) return;
    const row = await this.prisma.usageTracking
      .findUnique({ where: { id: usageRecordId }, select: { userId: true, actionType: true, creditsSpent: true } })
      .catch(() => null);
    await this.prisma.usageTracking
      .delete({ where: { id: usageRecordId } })
      .catch(() => undefined);
    if (row && row.creditsSpent > 0 && this.credits) {
      await this.credits.refund(row.userId, row.creditsSpent, row.actionType).catch(() => undefined);
    }
  }
}
