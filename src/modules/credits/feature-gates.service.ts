import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { SchoolEntitlementsService } from '../entitlements/school-entitlements.service.js';
import { SparkCreditsService } from './spark-credits.service.js';

/**
 * Feature access rules the super admin controls: for each feature and each audience
 * (independent learners / school users), whether it is open, needs a plan, costs credits,
 * or plan-or-credits, with an optional number of free uses per day first.
 */
export const GATED_FEATURES = ['publish_public', 'publish_campus', 'publish_class', 'opportunity_apply', 'partner_invite'] as const;
export type GatedFeature = (typeof GATED_FEATURES)[number];

export const GATED_FEATURE_LABELS: Record<GatedFeature, string> = {
  publish_public: 'Publish to the public marketplace',
  publish_campus: 'Publish campus-wide (whole school / department)',
  publish_class: 'Publish to a class or course',
  opportunity_apply: 'Apply / email for an opportunity',
  partner_invite: 'Send a study partner invite',
};

export const GATE_AUDIENCES = ['independent', 'institution'] as const;
export type GateAudience = (typeof GATE_AUDIENCES)[number];

/**
 * open: anyone can use it.
 * plan: free uses first, then a personal plan (minPlan or higher) is needed. Credits can't pay.
 * credits: free uses first, then every use costs credits (plans don't change this).
 * plan_or_credits: plan holders are unlimited; everyone else gets free uses, then pays credits.
 */
export const GATE_MODES = ['open', 'plan', 'credits', 'plan_or_credits'] as const;
export type GateMode = (typeof GATE_MODES)[number];

export interface GateRule {
  mode: GateMode;
  minPlan: 'premium' | 'pro';
  /** Free uses per day before the rule applies. */
  freeDaily: number;
  /** Credits per use once the free uses are gone (credits / plan_or_credits). */
  creditCost: number;
  /** School users only: an active school plan counts as having a plan. */
  schoolPlanCounts: boolean;
}

export type FeatureGateConfig = Record<GatedFeature, Record<GateAudience, GateRule>>;

const rule = (r: Partial<GateRule>): GateRule => ({
  mode: 'open',
  minPlan: 'premium',
  freeDaily: 0,
  creditCost: 1,
  schoolPlanCounts: false,
  ...r,
});

/** Recommended starting point (see the super admin panel for the reasoning). */
export const DEFAULT_FEATURE_GATES: FeatureGateConfig = {
  publish_public: {
    independent: rule({ mode: 'plan', minPlan: 'premium', creditCost: 10 }),
    institution: rule({ mode: 'plan', minPlan: 'premium', creditCost: 10 }),
  },
  publish_campus: {
    independent: rule({ mode: 'open' }),
    institution: rule({ mode: 'plan_or_credits', creditCost: 5, schoolPlanCounts: true }),
  },
  publish_class: {
    independent: rule({ mode: 'open' }),
    institution: rule({ mode: 'open' }),
  },
  opportunity_apply: {
    independent: rule({ mode: 'plan_or_credits', freeDaily: 3, creditCost: 1 }),
    institution: rule({ mode: 'plan_or_credits', freeDaily: 3, creditCost: 1, schoolPlanCounts: true }),
  },
  partner_invite: {
    independent: rule({ mode: 'plan_or_credits', freeDaily: 3, creditCost: 1 }),
    institution: rule({ mode: 'plan_or_credits', freeDaily: 3, creditCost: 1, schoolPlanCounts: true }),
  },
};

export function normalizeFeatureGates(raw: unknown): FeatureGateConfig {
  const out = {} as FeatureGateConfig;
  const num = (v: unknown, fallback: number, min: number, max: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  for (const f of GATED_FEATURES) {
    out[f] = {} as Record<GateAudience, GateRule>;
    for (const a of GATE_AUDIENCES) {
      const d = DEFAULT_FEATURE_GATES[f][a];
      const r = raw && typeof raw === 'object' ? (raw as any)[f]?.[a] : null;
      const mode: GateMode = (GATE_MODES as readonly string[]).includes(r?.mode) ? r.mode : d.mode;
      out[f][a] = {
        mode,
        minPlan: r?.minPlan === 'pro' ? 'pro' : r?.minPlan === 'premium' ? 'premium' : d.minPlan,
        freeDaily: num(r?.freeDaily, d.freeDaily, 0, 1000),
        creditCost: num(r?.creditCost, d.creditCost, 1, 1000),
        schoolPlanCounts: typeof r?.schoolPlanCounts === 'boolean' ? r.schoolPlanCounts : d.schoolPlanCounts,
      };
    }
  }
  return out;
}

const STAFF_ROLES = new Set(['TEACHER', 'SCHOOL_ADMIN', 'SCHOOL_FINANCE']);
const CACHE_MS = 30_000;
const lagosDay = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
const gateKey = (f: GatedFeature, ref?: string) => (ref ? `gate:${f}:${ref}` : `gate:${f}`);

export interface GateCheck {
  feature: GatedFeature;
  label: string;
  audience: GateAudience;
  mode: GateMode;
  allowed: boolean;
  /** How the next use is paid: free use, plan, credits, already unlocked, or blocked. */
  via: 'open' | 'free' | 'plan' | 'credits' | 'unlocked' | 'blocked';
  freeDaily: number;
  usedToday: number;
  freeLeft: number;
  creditCost: number;
  creditBalance: number;
  hasPlan: boolean;
  minPlan: 'premium' | 'pro';
  message?: string;
}

@Injectable()
export class FeatureGatesService {
  private cache: { at: number; config: FeatureGateConfig } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: SchoolEntitlementsService,
    private readonly credits: SparkCreditsService,
  ) {}

  invalidate() {
    this.cache = null;
  }

  async getConfig(): Promise<FeatureGateConfig> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.config;
    const cfg = await this.prisma.platformConfig
      .findUnique({ where: { key: 'GLOBAL' }, select: { featureGatesJson: true } })
      .catch(() => null);
    const config = normalizeFeatureGates(cfg?.featureGatesJson);
    this.cache = { at: Date.now(), config };
    return config;
  }

  async saveConfig(raw: unknown) {
    const config = normalizeFeatureGates(raw);
    await this.prisma.platformConfig.upsert({
      where: { key: 'GLOBAL' },
      update: { featureGatesJson: config as any },
      create: { key: 'GLOBAL', featureGatesJson: config as any },
    });
    this.invalidate();
    return config;
  }

  /**
   * Price-list rows for the wallet ("What Spark Credits pay for"): the features this user can
   * pay for with credits under their audience's rules. Plan-only and open features are left out.
   */
  async creditPriceRows(userId: string) {
    const [config, user] = await Promise.all([
      this.getConfig(),
      this.prisma.user.findUnique({ where: { id: userId }, select: { role: true, schoolId: true } }),
    ]);
    const audience: GateAudience = user?.schoolId ? 'institution' : 'independent';
    const staff = STAFF_ROLES.has(String(user?.role || '').toUpperCase());
    const short: Record<GatedFeature, string> = {
      publish_public: 'Publish to the public marketplace',
      publish_campus: 'Publish campus-wide',
      publish_class: 'Publish to a class',
      opportunity_apply: 'Opportunity apply / email',
      partner_invite: 'Study partner invite',
    };
    return GATED_FEATURES.filter((f) => !(staff && (f === 'publish_class' || f === 'publish_campus')))
      .map((f) => ({ f, r: config[f][audience] }))
      .filter(({ r }) => (r.mode === 'credits' || r.mode === 'plan_or_credits') && r.creditCost > 0)
      .map(({ f, r }) => ({
        key: f as string, // matches the action saved on the credit transaction
        label: r.freeDaily > 0 ? `${short[f]} (after ${r.freeDaily} free a day)` : short[f],
        credits: r.creditCost,
      }));
  }

  /** Who is asking and what plan they effectively have for this rule. */
  private async context(userId: string, rule: (a: GateAudience) => GateRule) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, schoolId: true, sparkCredits: true, autoUseCredits: true },
    });
    const role = String(user?.role || '').toUpperCase();
    const audience: GateAudience = user?.schoolId ? 'institution' : 'independent';
    const r = rule(audience);
    const flags = await this.entitlements.getBillingEnforcementFlags();
    // Same meaning as premium study: free-launch mode (subscriptions not enforced) = unlimited.
    const unlimited = role === 'SUPER_ADMIN' || !flags.enforceIndependentSubscriptions;
    let tier: 'free' | 'premium' | 'pro' = 'free';
    if (!unlimited) {
      const snap = await this.entitlements.getIndependentEntitlementSnapshot(userId).catch(() => null);
      if (snap && !snap.isFreeTier && !snap.isPlanExpired) {
        tier = String(snap.planCode || '').toLowerCase() === 'pro' ? 'pro' : 'premium';
      }
    }
    let hasPlan = tier === 'pro' || (tier === 'premium' && r.minPlan === 'premium');
    if (!hasPlan && audience === 'institution' && r.schoolPlanCounts && user?.schoolId) {
      const school = await this.entitlements.getSchoolEntitlementSnapshot(user.schoolId).catch(() => null);
      hasPlan = Boolean(school && !school.isFreeTier && !school.isPlanExpired);
    }
    return { user, role, audience, rule: r, unlimited, hasPlan };
  }

  /** Check without charging (for showing "3 free applies left today" etc.). */
  async check(userId: string, feature: GatedFeature, ref?: string): Promise<GateCheck> {
    const config = await this.getConfig();
    const ctx = await this.context(userId, (a) => config[feature][a]);
    const { rule: r, audience } = ctx;
    const [settings, usedToday, unlockedBefore] = await Promise.all([
      this.credits.getSettings(),
      this.prisma.usageTracking.count({
        where: { userId, actionDate: lagosDay(), actionType: { startsWith: gateKey(feature) } },
      }),
      ref
        ? this.prisma.usageTracking.findFirst({ where: { userId, actionType: gateKey(feature, ref) }, select: { id: true } })
        : Promise.resolve(null),
    ]);
    const balance = ctx.user?.sparkCredits ?? 0;
    const freeLeft = Math.max(0, r.freeDaily - usedToday);
    const base: Omit<GateCheck, 'allowed' | 'via'> = {
      feature,
      label: GATED_FEATURE_LABELS[feature],
      audience,
      mode: r.mode,
      freeDaily: r.freeDaily,
      usedToday,
      freeLeft,
      creditCost: r.creditCost,
      creditBalance: balance,
      hasPlan: ctx.hasPlan,
      minPlan: r.minPlan,
    };
    const ok = (via: GateCheck['via']): GateCheck => ({ ...base, allowed: true, via });

    if (r.mode === 'open' || ctx.unlimited) return ok('open');
    // School staff publishing inside their own school is part of running the school.
    if ((feature === 'publish_class' || feature === 'publish_campus') && STAFF_ROLES.has(ctx.role)) return ok('open');
    if (unlockedBefore) return ok('unlocked');
    if ((r.mode === 'plan' || r.mode === 'plan_or_credits') && ctx.hasPlan) return ok('plan');
    if (freeLeft > 0) return ok('free');
    if ((r.mode === 'credits' || r.mode === 'plan_or_credits') && settings.enabled && balance >= r.creditCost) {
      return ok('credits');
    }
    return { ...base, allowed: false, via: 'blocked', message: this.blockedMessage(base, settings.enabled) };
  }

  /**
   * Use the feature once: free use, plan, or credits. Throws 403 (SUBSCRIPTION_REQUIRED /
   * DAILY_LIMIT_REACHED) that the app and web show as the upgrade / credits prompt.
   * `ref` (e.g. an opportunity id): once paid for, using the same item again is free.
   */
  async consume(userId: string, feature: GatedFeature, ref?: string) {
    if (!userId) throw new ForbiddenException({ code: 'AUTH', message: 'Please sign in.' });
    const c = await this.check(userId, feature, ref);
    if (!c.allowed) {
      const planOnly = c.mode === 'plan';
      throw new ForbiddenException({
        code: planOnly ? 'SUBSCRIPTION_REQUIRED' : 'DAILY_LIMIT_REACHED',
        action: feature,
        feature,
        label: c.label,
        limitReached: true,
        limit: c.freeDaily,
        usedToday: c.usedToday,
        creditCost: planOnly ? undefined : c.creditCost,
        creditBalance: c.creditBalance,
        canBuyCredits: !planOnly && (await this.credits.getSettings()).enabled,
        canSubscribe: true,
        autoUseCredits: true,
        message: c.message,
      });
    }
    if (c.via === 'open' || c.via === 'unlocked') return { via: c.via, creditsSpent: 0, usageId: null as string | null };
    let creditsSpent = 0;
    let balanceAfter: number | undefined;
    if (c.via === 'credits') {
      const paid = await this.credits.spend(userId, feature, c.creditCost, c.label);
      if (!paid) {
        throw new ForbiddenException({
          code: 'DAILY_LIMIT_REACHED',
          action: feature,
          limitReached: true,
          canBuyCredits: true,
          creditCost: c.creditCost,
          message: "You don't have enough Spark Credits left for this. Top up or get a plan.",
        });
      }
      creditsSpent = paid.spent;
      balanceAfter = paid.balance;
    }
    const row = await this.prisma.usageTracking.create({
      data: { userId, actionType: gateKey(feature, ref), actionDate: lagosDay(), count: 1, creditsSpent },
      select: { id: true },
    });
    return { via: c.via, creditsSpent, balanceAfter, usageId: row.id as string | null };
  }

  /** The action failed after `consume`: give the use (and credits) back. */
  async rollback(usageId: string | null | undefined) {
    if (!usageId) return;
    const row = await this.prisma.usageTracking
      .findUnique({ where: { id: usageId }, select: { userId: true, actionType: true, creditsSpent: true } })
      .catch(() => null);
    await this.prisma.usageTracking.delete({ where: { id: usageId } }).catch(() => undefined);
    if (row && row.creditsSpent > 0) {
      await this.credits.refund(row.userId, row.creditsSpent, row.actionType).catch(() => undefined);
    }
  }

  private blockedMessage(c: Omit<GateCheck, 'allowed' | 'via'>, creditsEnabled: boolean) {
    const plan = c.minPlan === 'pro' ? 'Pro' : 'Premium';
    const used = c.freeDaily > 0 ? `You've used your ${c.freeDaily} free for today. ` : '';
    const what = c.label;
    if (c.mode === 'plan') return `${used}${what} is part of the ${plan} plan. Upgrade to continue.`;
    const credit = `${c.creditCost} Spark Credit${c.creditCost === 1 ? '' : 's'}`;
    if (!creditsEnabled) return `${used}${what} needs a ${plan} plan.`;
    if (c.mode === 'credits') return `${used}${what} costs ${credit} (you have ${c.creditBalance}). Top up to continue.`;
    return `${used}Continue with ${credit} (you have ${c.creditBalance}) or get the ${plan} plan for unlimited use.`;
  }
}
