import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { SchoolEntitlementsService } from '../entitlements/school-entitlements.service.js';
import { SparkCreditsService } from '../credits/spark-credits.service.js';

/** Features that read photos with Vision OCR (need the plan's VISION_OCR module, or credits). */
const VISION_FEATURES = new Set<string>(['pq_scan']);

/**
 * Premium study features. They are NEVER covered by a school's plan: a student needs their own
 * plan (Premium Scholar / Pro Scholar), or Spark Credits once the plan's daily allowance is used.
 * Free users (including school students without a personal plan) get a small daily taste.
 */
export const PREMIUM_STUDY_FEATURES = [
  'exam_practice',
  'timed_exam',
  'spark_drill',
  'topic_fix',
  'ask_note',
  'study_pack',
  'model_answer',
  'pq_scan',
  'smart_reschedule',
  'pq_find',
  'focus_check',
  'smart_plan',
] as const;
export type PremiumStudyFeature = (typeof PREMIUM_STUDY_FEATURES)[number];

export const PREMIUM_STUDY_LABELS: Record<PremiumStudyFeature, string> = {
  exam_practice: 'Exam track practice',
  timed_exam: 'Timed mock exam',
  spark_drill: 'Daily Spark Drill',
  topic_fix: '"Fix it" weak-topic drill',
  ask_note: 'Ask this note',
  study_pack: 'Study pack (flashcards, formula sheet, formats)',
  model_answer: 'Past question model answers',
  pq_scan: 'Scan a past question paper',
  smart_reschedule: 'Smart study-plan reschedule',
  pq_find: 'Find a past paper online',
  focus_check: 'Post-focus 5-question check',
  smart_plan: 'Smart plan rebuild (weak topics + exam date)',
};

/** Daily uses per tier. -1 = unlimited. Free applies to anyone without a personal paid plan. */
export interface PremiumStudyRule {
  freeDaily: number;
  premiumDaily: number;
  proDaily: number;
}

export const DEFAULT_PREMIUM_STUDY_RULES: Record<PremiumStudyFeature, PremiumStudyRule> = {
  exam_practice: { freeDaily: 2, premiumDaily: 20, proDaily: 60 },
  timed_exam: { freeDaily: 0, premiumDaily: 2, proDaily: 5 },
  spark_drill: { freeDaily: 1, premiumDaily: 5, proDaily: -1 },
  topic_fix: { freeDaily: 1, premiumDaily: 10, proDaily: 30 },
  ask_note: { freeDaily: 3, premiumDaily: 30, proDaily: 100 },
  study_pack: { freeDaily: 1, premiumDaily: 10, proDaily: 30 },
  model_answer: { freeDaily: 1, premiumDaily: 15, proDaily: 50 },
  pq_scan: { freeDaily: 0, premiumDaily: 5, proDaily: 15 },
  smart_reschedule: { freeDaily: 1, premiumDaily: -1, proDaily: -1 },
  pq_find: { freeDaily: 1, premiumDaily: 10, proDaily: 30 },
  focus_check: { freeDaily: 1, premiumDaily: 10, proDaily: 30 },
  smart_plan: { freeDaily: 0, premiumDaily: 3, proDaily: 10 },
};

export function normalizePremiumStudyRules(raw: unknown): Record<PremiumStudyFeature, PremiumStudyRule> {
  const out = {} as Record<PremiumStudyFeature, PremiumStudyRule>;
  for (const key of PREMIUM_STUDY_FEATURES) {
    const d = DEFAULT_PREMIUM_STUDY_RULES[key];
    const r = raw && typeof raw === 'object' ? (raw as any)[key] : null;
    const num = (v: unknown, fallback: number) => {
      const n = Math.round(Number(v));
      return Number.isFinite(n) && n >= -1 && n <= 10_000 ? n : fallback;
    };
    out[key] = {
      freeDaily: num(r?.freeDaily, d.freeDaily),
      premiumDaily: num(r?.premiumDaily, d.premiumDaily),
      proDaily: num(r?.proDaily, d.proDaily),
    };
  }
  return out;
}

export type PremiumTier = 'free' | 'premium' | 'pro';

export interface PremiumFeatureAccess {
  key: PremiumStudyFeature;
  label: string;
  /** null = unlimited */
  dailyLimit: number | null;
  usedToday: number;
  leftToday: number | null;
  creditCost: number;
  /** Allowance used up but Spark Credits will pay (auto-use on, enough balance). */
  payWithCredits: boolean;
  canUse: boolean;
}

const usageKey = (f: PremiumStudyFeature) => `ps:${f}`;
const today = () => new Date().toISOString().split('T')[0];
const RULES_CACHE_MS = 30_000;

@Injectable()
export class PremiumStudyService {
  private readonly logger = new Logger(PremiumStudyService.name);
  private cache: { at: number; rules: Record<PremiumStudyFeature, PremiumStudyRule> } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: SchoolEntitlementsService,
    private readonly credits: SparkCreditsService,
  ) {}

  invalidate() {
    this.cache = null;
  }

  async getRules() {
    if (this.cache && Date.now() - this.cache.at < RULES_CACHE_MS) return this.cache.rules;
    const cfg = await this.prisma.platformConfig
      .findUnique({ where: { key: 'GLOBAL' }, select: { premiumStudyJson: true } })
      .catch(() => null);
    const rules = normalizePremiumStudyRules(cfg?.premiumStudyJson);
    this.cache = { at: Date.now(), rules };
    return rules;
  }

  async saveRules(raw: unknown) {
    const rules = normalizePremiumStudyRules(raw);
    await this.prisma.platformConfig.upsert({
      where: { key: 'GLOBAL' },
      update: { premiumStudyJson: rules as any },
      create: { key: 'GLOBAL', premiumStudyJson: rules as any },
    });
    this.invalidate();
    return rules;
  }

  /**
   * The student's PERSONAL tier. A school plan never counts here. While FREE LAUNCH MODE is on
   * for independent learners, everyone is treated as unlimited.
   */
  async tierOf(userId: string): Promise<{
    tier: PremiumTier;
    unlimited: boolean;
    planName: string;
    isSchoolStudent: boolean;
    /** Independent learner whose plan doesn't include the Vision OCR module. */
    visionLocked?: boolean;
  }> {
    const [flags, user] = await Promise.all([
      this.entitlements.getBillingEnforcementFlags(),
      this.prisma.user.findUnique({ where: { id: userId }, select: { role: true, plan: true, subscriptionEnd: true, schoolId: true } }),
    ]);
    const isSchoolStudent = Boolean(user?.schoolId);
    if (String(user?.role || '').toUpperCase() === 'SUPER_ADMIN') return { tier: 'pro', unlimited: true, planName: 'Admin', isSchoolStudent };
    if (!flags.enforceIndependentSubscriptions) return { tier: 'pro', unlimited: true, planName: 'Free launch', isSchoolStudent };
    const snap = await this.entitlements.getIndependentEntitlementSnapshot(userId);
    const visionLocked = !isSchoolStudent && Boolean(snap) && !(snap!.enabledModules || []).includes('VISION_OCR');
    if (!snap || snap.isFreeTier || snap.isPlanExpired) {
      return { tier: 'free', unlimited: false, planName: snap?.planName || 'Free', isSchoolStudent, visionLocked };
    }
    const code = String(snap.planCode || '').toLowerCase();
    return { tier: code === 'pro' ? 'pro' : 'premium', unlimited: false, planName: snap.planName, isSchoolStudent, visionLocked };
  }

  /**
   * Daily free uses. Photo scanning needs the plan's Vision OCR module: without it there are no
   * free scans, but Spark Credits can still pay for each one.
   */
  private limitFor(rule: PremiumStudyRule, tier: PremiumTier, feature?: PremiumStudyFeature, visionLocked?: boolean): number | null {
    if (feature && VISION_FEATURES.has(feature) && visionLocked) return 0;
    const n = tier === 'pro' ? rule.proDaily : tier === 'premium' ? rule.premiumDaily : rule.freeDaily;
    return n < 0 ? null : n;
  }

  private async usedToday(userId: string, features: PremiumStudyFeature[]) {
    const rows = await this.prisma.usageTracking.groupBy({
      by: ['actionType'],
      where: { userId, actionDate: today(), actionType: { in: features.map(usageKey) } },
      _sum: { count: true },
    });
    const out: Record<string, number> = {};
    for (const r of rows) out[r.actionType] = r._sum.count || 0;
    return out;
  }

  /** Everything the app needs to show lock badges / "uses N credits" for every feature. */
  async getAccess(userId: string) {
    const [rules, tierInfo, used, settings, user] = await Promise.all([
      this.getRules(),
      this.tierOf(userId),
      this.usedToday(userId, [...PREMIUM_STUDY_FEATURES]),
      this.credits.getSettings(),
      this.prisma.user.findUnique({ where: { id: userId }, select: { sparkCredits: true, autoUseCredits: true } }),
    ]);
    const balance = user?.sparkCredits ?? 0;
    const autoUse = user?.autoUseCredits ?? true;
    const features: PremiumFeatureAccess[] = PREMIUM_STUDY_FEATURES.map((key) => {
      const limit = tierInfo.unlimited ? null : this.limitFor(rules[key], tierInfo.tier, key, tierInfo.visionLocked);
      const usedCount = used[usageKey(key)] || 0;
      const left = limit === null ? null : Math.max(0, limit - usedCount);
      const creditCost = settings.costs[key] ?? 1;
      const payWithCredits = left === 0 && settings.enabled && autoUse && balance >= creditCost;
      return {
        key,
        label: PREMIUM_STUDY_LABELS[key],
        dailyLimit: limit,
        usedToday: usedCount,
        leftToday: left,
        creditCost,
        payWithCredits,
        canUse: left === null || left > 0 || payWithCredits,
      };
    });
    return {
      success: true,
      tier: tierInfo.tier,
      planName: tierInfo.planName,
      unlimited: tierInfo.unlimited,
      coveredBySchool: false,
      creditsEnabled: settings.enabled,
      creditBalance: balance,
      autoUseCredits: autoUse,
      features,
    };
  }

  /**
   * Use one premium feature: within the daily allowance it's free; beyond it Spark Credits pay;
   * otherwise 403 PREMIUM_STUDY_LIMIT. Returns a usage id to pass to `rollback` if the action fails.
   */
  async consume(userId: string, feature: PremiumStudyFeature): Promise<{ usageId: string; creditsSpent: number; balanceAfter?: number }> {
    if (!userId) throw new ForbiddenException({ code: 'AUTH', message: 'Please sign in.' });
    const [rules, tierInfo] = await Promise.all([this.getRules(), this.tierOf(userId)]);
    const limit = tierInfo.unlimited ? null : this.limitFor(rules[feature], tierInfo.tier, feature, tierInfo.visionLocked);
    const visionBlock = Boolean(VISION_FEATURES.has(feature) && tierInfo.visionLocked && !tierInfo.unlimited);
    let creditsSpent = 0;
    let balanceAfter: number | undefined;
    if (limit !== null) {
      const used = (await this.usedToday(userId, [feature]))[usageKey(feature)] || 0;
      if (used >= limit) {
        const cover = await this.credits.canCover(userId, feature);
        if (!cover.covered) {
          throw new ForbiddenException({
            code: 'PREMIUM_STUDY_LIMIT',
            feature,
            label: PREMIUM_STUDY_LABELS[feature],
            tier: tierInfo.tier,
            limit,
            usedToday: used,
            creditCost: cover.cost,
            creditBalance: cover.balance,
            autoUseCredits: cover.autoUse,
            canBuyCredits: cover.enabled,
            canSubscribe: tierInfo.tier !== 'pro',
            limitReached: true,
            ...(visionBlock ? { requiredModules: ['VISION_OCR'] } : {}),
            message: visionBlock
              ? this.visionMessage(tierInfo.planName, cover)
              : this.limitMessage(feature, tierInfo.tier, limit, cover, tierInfo.isSchoolStudent),
          });
        }
        const paid = await this.credits.spend(userId, feature, cover.cost);
        if (!paid) {
          throw new ForbiddenException({
            code: 'PREMIUM_STUDY_LIMIT',
            feature,
            canBuyCredits: true,
            limitReached: true,
            message: "You don't have enough Spark Credits left for this. Top up or get a personal plan.",
          });
        }
        creditsSpent = paid.spent;
        balanceAfter = paid.balance;
      }
    }
    const row = await this.prisma.usageTracking.create({
      data: { userId, actionType: usageKey(feature), actionDate: today(), count: 1, creditsSpent },
      select: { id: true },
    });
    return { usageId: row.id, creditsSpent, balanceAfter };
  }

  /** The action failed: undo the use and refund any credits. */
  async rollback(usageId: string | null | undefined) {
    if (!usageId) return;
    const row = await this.prisma.usageTracking
      .findUnique({ where: { id: usageId }, select: { userId: true, actionType: true, creditsSpent: true } })
      .catch(() => null);
    await this.prisma.usageTracking.delete({ where: { id: usageId } }).catch(() => undefined);
    if (row && row.creditsSpent > 0) {
      await this.credits.refund(row.userId, row.creditsSpent, row.actionType.replace(/^ps:/, '')).catch(() => undefined);
    }
  }

  private visionMessage(planName: string, cover: { enabled: boolean; cost: number; balance: number; autoUse: boolean }) {
    const head = `Photo scanning (Vision OCR) isn't included in your ${planName || 'current'} plan.`;
    if (!cover.enabled) return `${head} Upgrade to Premium Scholar or Pro Scholar to unlock it.`;
    if (cover.balance >= cover.cost && !cover.autoUse) {
      return `${head} Turn on "Use credits automatically" to scan for ${cover.cost} Spark Credit${cover.cost === 1 ? '' : 's'}, or upgrade.`;
    }
    return `${head} Scan for ${cover.cost} Spark Credit${cover.cost === 1 ? '' : 's'} (you have ${cover.balance}) or upgrade to Premium Scholar or Pro Scholar.`;
  }

  private limitMessage(
    feature: PremiumStudyFeature,
    tier: PremiumTier,
    limit: number,
    cover: { enabled: boolean; cost: number; balance: number; autoUse: boolean },
    isSchoolStudent = false,
  ) {
    const label = PREMIUM_STUDY_LABELS[feature];
    const schoolSuffix = isSchoolStudent ? " (school plans don't include it)" : '';
    const head =
      limit === 0
        ? `${label} is part of a personal plan${schoolSuffix}.`
        : tier === 'free'
          ? `You've used your ${limit} free ${label} for today${schoolSuffix}.`
          : `You've used today's ${limit} for ${label} on your ${tier === 'pro' ? 'Pro' : 'Premium'} plan.`;
    if (!cover.enabled) return `${head} Get a personal plan to continue.`;
    if (cover.balance >= cover.cost && !cover.autoUse) {
      return `${head} Turn on "Use credits automatically" to continue with ${cover.cost} Spark Credit${cover.cost === 1 ? '' : 's'}.`;
    }
    return `${head} Continue with ${cover.cost} Spark Credit${cover.cost === 1 ? '' : 's'} (you have ${cover.balance}) or get a personal plan.`;
  }
}
