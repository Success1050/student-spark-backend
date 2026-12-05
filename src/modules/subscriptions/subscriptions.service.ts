import { BadRequestException, ConflictException, Injectable, Logger, Optional } from '@nestjs/common';
import axios from 'axios';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { BillingCycle, SubscriptionPlanType } from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SchoolEntitlementsService } from '../entitlements/school-entitlements.service.js';

/**
 * Merged from studentspark_backend/AIRoutes/paystackRoute.js + plansActions.tsx
 * Provides GET /subscriptions/plans, POST /api/verify-paystack, and automatic Referral Commission credit.
 */
@Injectable()
export class SubscriptionsService {
  private readonly logger = new Logger(SubscriptionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    @Optional()
    private readonly entitlements?: SchoolEntitlementsService,
  ) {}

  async getSubscriptionPlans() {
    let plans = await this.prisma.subscriptionPlan.findMany({
      where: { isActive: true },
      include: { features: true },
      orderBy: { price: 'asc' },
    });

    if (plans.length === 0) {
      await this.seedDefaultPlans();
      plans = await this.prisma.subscriptionPlan.findMany({
        where: { isActive: true },
        include: { features: true },
        orderBy: { price: 'asc' },
      });
    }

    const flags = this.entitlements
      ? await this.entitlements.getBillingEnforcementFlags()
      : { enforceIndependentSubscriptions: false };

    const colorMap: Record<string, string> = {
      free: '#64748b',
      premium: '#6366f1',
      pro: '#f59e0b',
    };
    const iconMap: Record<string, string> = {
      free: 'leaf-outline',
      premium: 'sparkles',
      pro: 'rocket',
    };

    const formatted: Record<
      string,
      {
        name: string;
        description: string | null;
        color: string;
        icon: string;
        price: number;
        yearlyPrice: number;
        isDefaultFree: boolean;
        billingEnforced: boolean;
        enabledModules: string[];
        dailyLimits: {
          noteUpload: number;
          studyPlan: number;
          quizGenerate: number;
          pqGenerate: number;
          aiTutor: number;
        };
        features: string[];
      }
    > = {};

    let previous: (typeof plans)[number] | null = null;
    for (const plan of plans) {
      const autoLines = buildPlanLines(plan, previous);
      previous = plan;
      formatted[plan.code] = {
        name: plan.name,
        description: plan.description || null,
        color: colorMap[plan.code] || '#6366f1',
        icon: iconMap[plan.code] || 'sparkles',
        price: plan.price,
        yearlyPrice:
          plan.yearlyPriceNaira > 0 ? plan.yearlyPriceNaira : plan.price * 9,
        isDefaultFree: Boolean(plan.isDefaultFree),
        billingEnforced: Boolean(flags.enforceIndependentSubscriptions),
        enabledModules: plan.enabledModules || [],
        dailyLimits: {
          noteUpload: plan.dailyNoteLimit,
          studyPlan: plan.dailyStudyPlanLimit,
          quizGenerate: plan.dailyQuizLimit,
          pqGenerate: plan.dailyPqLimit,
          aiTutor: plan.dailyAiTutorLimit,
        },
        // Built from the plan's real limits/modules, then the super admin's own extra bullets.
        features: [...autoLines, ...extraBullets(plan, autoLines)],
      };
    }

    return formatted;
  }

  private async seedDefaultPlans() {
    const defaults = [
      {
        code: 'free',
        name: 'Free Starter',
        description: 'Essential study tools and national communities for independent learners.',
        price: 0,
        yearlyPriceNaira: 0,
        isDefaultFree: true,
        enabledModules: [
          'AI_STUDY_TOOLS',
          'STUDY_PLANNER',
          'STUDY_COMMUNITIES',
          'ELIBRARY_MARKETPLACE',
          'GAMES_ARCADE',
        ],
        dailyNoteLimit: 2,
        dailyStudyPlanLimit: 1,
        dailyQuizLimit: 2,
        dailyPqLimit: 2,
        dailyAiTutorLimit: 15,
        features: [
          '2 AI Note Summaries per day',
          '1 AI Study Plan per day',
          '2 AI Quiz & PQ Generations per day',
          'Access to Free E-Library Handouts',
          'Educative Brain Games Arcade',
        ],
      },
      {
        code: 'premium',
        name: 'Premium Scholar',
        description: 'Higher daily AI limits, Past Question Predictor, and Vision OCR.',
        price: 3000,
        yearlyPriceNaira: 27000,
        isDefaultFree: false,
        enabledModules: [
          'AI_STUDY_TOOLS',
          'STUDY_PLANNER',
          'PQ_PREDICTOR',
          'VISION_OCR',
          'STUDY_COMMUNITIES',
          'ELIBRARY_MARKETPLACE',
          'GAMES_ARCADE',
          'INTER_SCHOOL_OLYMPIADS',
        ],
        dailyNoteLimit: 5,
        dailyStudyPlanLimit: 3,
        dailyQuizLimit: 5,
        dailyPqLimit: 5,
        dailyAiTutorLimit: 50,
        features: [
          '5 AI Note Summaries per day',
          '3 AI Study Plans per day',
          '5 AI Quiz & PQ Generations per day',
          'Scanned PDF Vision OCR Support',
          'Priority Study Community Creation',
        ],
      },
      {
        code: 'pro',
        name: 'Unlimited Pro',
        description: 'Unlimited AI Tutor, Vision OCR, PQ Predictions, and Olympiad access.',
        price: 5000,
        yearlyPriceNaira: 45000,
        isDefaultFree: false,
        enabledModules: [
          'AI_STUDY_TOOLS',
          'STUDY_PLANNER',
          'PQ_PREDICTOR',
          'VISION_OCR',
          'STUDY_COMMUNITIES',
          'ELIBRARY_MARKETPLACE',
          'GAMES_ARCADE',
          'INTER_SCHOOL_OLYMPIADS',
        ],
        dailyNoteLimit: -1,
        dailyStudyPlanLimit: -1,
        dailyQuizLimit: -1,
        dailyPqLimit: -1,
        dailyAiTutorLimit: -1,
        features: [
          'Unlimited AI Note Summaries & Vision OCR',
          'Unlimited AI Study Plans & Smart Reminders',
          'Unlimited AI Quizzes & Exam PQ Predictions',
          'Full 1v1 Live Quiz Battle & Scholar Ladder',
          'Zero Seller Fee Boost on E-Library Uploads',
        ],
      },
    ];

    for (const item of defaults) {
      await this.prisma.subscriptionPlan
        .upsert({
          where: { code: item.code },
          update: {},
          create: {
            code: item.code,
            name: item.name,
            description: item.description,
            price: item.price,
            yearlyPriceNaira: item.yearlyPriceNaira,
            isDefaultFree: item.isDefaultFree,
            enabledModules: item.enabledModules,
            dailyNoteLimit: item.dailyNoteLimit,
            dailyStudyPlanLimit: item.dailyStudyPlanLimit,
            dailyQuizLimit: item.dailyQuizLimit,
            dailyPqLimit: item.dailyPqLimit,
            dailyAiTutorLimit: item.dailyAiTutorLimit,
            features: {
              create: item.features.map((feature) => ({ feature })),
            },
          },
        })
        .catch(() => undefined);
    }
  }

  /** Expected price in kobo for a plan + cycle (same numbers the app shows on the Plans screen). */
  private expectedAmountKobo(plan: { price: number; yearlyPriceNaira: number }, cycle: 'monthly' | 'yearly') {
    const naira = cycle === 'yearly' ? (plan.yearlyPriceNaira > 0 ? plan.yearlyPriceNaira : plan.price * 9) : plan.price;
    return Math.round(naira * 100);
  }

  /**
   * Verifies a personal-plan payment with Paystack and activates the plan. Safe for real money:
   * - the plan must exist, be active and paid; the cycle must be monthly / yearly;
   * - Paystack must report success in NGN for at least the plan's price;
   * - each Paystack reference can be credited ONCE (unique row), so replays and other users can't reuse it;
   * - renewing the same plan early adds the new period onto the time left.
   */
  async verifyPaystackPayment(params: {
    reference: string;
    userId: string;
    planType?: string;
    selectedPlan?: string;
    billingCycle: 'monthly' | 'yearly';
  }) {
    const { userId } = params;
    const reference = String(params.reference || '').trim();
    const planCode = String(params.planType || params.selectedPlan || '').trim().toLowerCase();
    const billingCycle = params.billingCycle === 'yearly' ? 'yearly' : params.billingCycle === 'monthly' ? 'monthly' : null;

    if (!reference || !userId || !planCode || !billingCycle) {
      throw new BadRequestException('Missing required fields: reference, planType, billingCycle (monthly or yearly).');
    }
    if (!(['premium', 'pro'] as string[]).includes(planCode)) {
      throw new BadRequestException('Choose a paid plan to subscribe.');
    }
    const plan = await this.prisma.subscriptionPlan.findUnique({ where: { code: planCode } });
    if (!plan || !plan.isActive || plan.isDefaultFree || plan.price <= 0) {
      throw new BadRequestException('That plan is not available right now.');
    }

    // Already credited? Same user → return the current subscription (idempotent); anyone else → refuse.
    const existing = await this.prisma.subscriptionPayment.findUnique({ where: { reference } });
    if (existing) {
      if (existing.userId !== userId) {
        throw new ConflictException('This payment reference has already been used.');
      }
      const current = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { plan: true, billingCycle: true, subscriptionStart: true, subscriptionEnd: true },
      });
      return { success: true, message: 'Payment already verified.', alreadyProcessed: true, subscription: current };
    }

    const paystackSecret = process.env.PAYSTACK_SECRET_KEY;
    if (!paystackSecret) {
      throw new BadRequestException('PAYSTACK_SECRET_KEY is not configured on the server');
    }

    const verifyResponse = await axios
      .get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
        headers: { Authorization: `Bearer ${paystackSecret}`, 'Content-Type': 'application/json' },
        timeout: 15000,
      })
      .catch((err) => {
        this.logger.warn(`Paystack verify failed for ${reference}: ${err?.message}`);
        throw new BadRequestException('Could not confirm this payment with Paystack. If you were charged, contact support with your reference.');
      });

    const tx = verifyResponse.data?.data;
    if (!verifyResponse.data?.status || tx?.status !== 'success') {
      throw new BadRequestException('Payment was not successful.');
    }
    const currency = String(tx?.currency || 'NGN').toUpperCase();
    const amountPaidKobo = Number(tx?.amount) || 0;
    const expectedKobo = this.expectedAmountKobo(plan, billingCycle);
    if (currency !== 'NGN' || amountPaidKobo < expectedKobo) {
      this.logger.warn(
        `Underpaid subscription ${reference}: paid ${amountPaidKobo} ${currency}, expected ${expectedKobo} NGN for ${planCode}/${billingCycle}`,
      );
      throw new BadRequestException(
        `The amount paid doesn't match the ${plan.name} ${billingCycle} price. Contact support with your reference if you were charged.`,
      );
    }

    // Renewing the same plan before it ends adds onto the remaining time; otherwise start now.
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { plan: true, subscriptionEnd: true },
    });
    const now = new Date();
    const stillActiveSamePlan =
      user?.plan === planCode && user?.subscriptionEnd && user.subscriptionEnd.getTime() > now.getTime();
    const periodStart = stillActiveSamePlan ? new Date(user!.subscriptionEnd!) : now;
    const periodEnd = new Date(periodStart);
    if (billingCycle === 'yearly') periodEnd.setFullYear(periodEnd.getFullYear() + 1);
    else periodEnd.setDate(periodEnd.getDate() + 30);

    let updatedUser;
    try {
      [, updatedUser] = await this.prisma.$transaction([
        this.prisma.subscriptionPayment.create({
          data: {
            userId,
            reference,
            planCode,
            billingCycle,
            amountKobo: amountPaidKobo,
            currency,
            periodStart,
            periodEnd,
          },
        }),
        this.prisma.user.update({
          where: { id: userId },
          data: {
            plan: planCode as SubscriptionPlanType,
            billingCycle: billingCycle as BillingCycle,
            subscriptionStart: stillActiveSamePlan ? undefined : now,
            subscriptionEnd: periodEnd,
          },
        }),
      ]);
    } catch (err: any) {
      // Two requests raced with the same reference: the other one credited it.
      if (err?.code === 'P2002') {
        const winner = await this.prisma.subscriptionPayment.findUnique({ where: { reference } });
        if (winner && winner.userId === userId) {
          return { success: true, message: 'Payment already verified.', alreadyProcessed: true };
        }
        throw new ConflictException('This payment reference has already been used.');
      }
      throw err;
    }

    this.entitlements?.invalidateUser(userId);

    // Credited exactly once per payment (the unique row above guards replays).
    if (updatedUser.referredById && amountPaidKobo > 0) {
      await this.creditReferrerOnSubscription(updatedUser.referredById, updatedUser.id, amountPaidKobo, reference);
    }

    void this.notifications.dispatchNotification({
      userId: updatedUser.id,
      title: `🚀 ${plan.name} (${billingCycle}) is active!`,
      body: `Your payment was verified. ${plan.name} is active until ${periodEnd.toLocaleDateString('en-GB')}.`,
      category: 'FINANCE',
      deepLink: '/(main)/Profile',
      channels: { inApp: true, push: true, email: true },
      emailSubject: `StudentSpark Receipt: ${plan.name} Subscription Activated`,
    });

    return {
      success: true,
      message: 'Payment verified and subscription updated.',
      subscription: {
        plan: updatedUser.plan,
        billingCycle: updatedUser.billingCycle,
        subscriptionStart: updatedUser.subscriptionStart,
        subscriptionEnd: updatedUser.subscriptionEnd,
      },
    };
  }

  private async creditReferrerOnSubscription(
    referrerId: string,
    referredUserId: string,
    amountPaidKobo: number,
    paystackRef: string,
  ) {
    try {
      const config = await this.prisma.platformConfig.findUnique({
        where: { key: 'GLOBAL' },
      });
      const commissionPercent = config?.studentReferralCommissionPercent ?? 20.0;
      const commissionKobo = Math.round((amountPaidKobo * commissionPercent) / 100);

      if (commissionKobo <= 0) return;

      const wallet = await this.prisma.wallet.upsert({
        where: { userId: referrerId },
        update: {
          availableBalanceKobo: { increment: commissionKobo },
        },
        create: {
          userId: referrerId,
          availableBalanceKobo: commissionKobo,
        },
      });

      await this.prisma.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type: 'CREDIT',
          category: 'REFERRAL_COMMISSION',
          amountKobo: commissionKobo,
          reference: `REF-${paystackRef}-${randomUUID().slice(0, 6)}`,
          description: `${commissionPercent}% Referral commission earned from student subscription`,
        },
      });

      await this.prisma.referral.upsert({
        where: { referredUserId },
        update: {
          commissionEarnedKobo: { increment: commissionKobo },
          hasRewarded: true,
        },
        create: {
          referrerId,
          referredUserId,
          commissionEarnedKobo: commissionKobo,
          hasRewarded: true,
        },
      });

      const nairaEarned = (commissionKobo / 100).toLocaleString();
      void this.notifications.dispatchNotification({
        userId: referrerId,
        title: `💰 You Earned ₦${nairaEarned} Referral Commission!`,
        body: `Your referred friend upgraded their subscription and ₦${nairaEarned} has been credited to your wallet.`,
        category: 'WALLET',
        deepLink: '/(main)/Profile',
        channels: { inApp: true, push: true, email: true },
        emailSubject: `💰 You earned ₦${nairaEarned} on StudentSpark!`,
      });
    } catch (error) {
      this.logger.warn('Referral commission attribution skipped or already processed', error);
    }
  }
}

type PlanRow = {
  name: string;
  price: number;
  yearlyPriceNaira: number;
  enabledModules: string[] | null;
  dailyNoteLimit: number;
  dailyStudyPlanLimit: number;
  dailyQuizLimit: number;
  dailyPqLimit: number;
  dailyAiTutorLimit: number;
  features: { feature: string }[];
};

/** Short names for the plan cards, in display order. */
const MODULE_SHORT: [string, string][] = [
  ['AI_STUDY_TOOLS', 'AI tutor & note tools'],
  ['STUDY_PLANNER', 'study planner'],
  ['PQ_PREDICTOR', 'past-question predictor'],
  ['VISION_OCR', 'photo & scanned-PDF scanning (OCR)'],
  ['STUDY_COMMUNITIES', 'study communities & DMs'],
  ['ELIBRARY_MARKETPLACE', 'e-library & bookstore'],
  ['GAMES_ARCADE', 'games arcade'],
  ['INTER_SCHOOL_OLYMPIADS', 'national olympiads'],
];

const qty = (n: number, one: string, many: string) =>
  n < 0 ? `unlimited ${many}` : `${n} ${n === 1 ? one : many}`;
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
/** "5 AI quizzes a day", but just "Unlimited AI quizzes" when nothing is capped. */
const perDay = (bits: string[], nums: number[]) => `${cap(listJoin(bits))}${nums.some((n) => n > 0) ? ' a day' : ''}`;
const listJoin = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** Card lines that always match the plan's settings (limits, modules, yearly saving). */
function buildPlanLines(plan: PlanRow, previous: PlanRow | null): string[] {
  const lines: string[] = [];
  if (plan.dailyNoteLimit !== 0) {
    lines.push(perDay([qty(plan.dailyNoteLimit, 'AI note summary', 'AI note summaries')], [plan.dailyNoteLimit]));
  }
  const studyBits = [
    plan.dailyQuizLimit !== 0 ? qty(plan.dailyQuizLimit, 'AI quiz', 'AI quizzes') : '',
    plan.dailyPqLimit !== 0 ? qty(plan.dailyPqLimit, 'past-question prediction', 'past-question predictions') : '',
  ].filter(Boolean);
  if (studyBits.length) lines.push(perDay(studyBits, [plan.dailyQuizLimit, plan.dailyPqLimit]));
  const planBits = [
    plan.dailyStudyPlanLimit !== 0 ? qty(plan.dailyStudyPlanLimit, 'study plan', 'study plans') : '',
    plan.dailyAiTutorLimit !== 0 ? qty(plan.dailyAiTutorLimit, 'AI tutor message', 'AI tutor messages') : '',
  ].filter(Boolean);
  if (planBits.length) lines.push(perDay(planBits, [plan.dailyStudyPlanLimit, plan.dailyAiTutorLimit]));

  const mods = new Set(plan.enabledModules || []);
  const prevMods = new Set(previous?.enabledModules || []);
  if (!previous) {
    const inc = MODULE_SHORT.filter(([k]) => mods.has(k)).map(([, l]) => l);
    if (inc.length) lines.push(`Includes ${listJoin(inc)}`);
  } else {
    const added = MODULE_SHORT.filter(([k]) => mods.has(k) && !prevMods.has(k)).map(([, l]) => l);
    lines.push(added.length ? `Everything in ${previous.name}, plus ${listJoin(added)}` : `Everything in ${previous.name}`);
  }

  if (plan.price > 0 && plan.yearlyPriceNaira > 0) {
    const months = Math.round((plan.price * 12 - plan.yearlyPriceNaira) / plan.price);
    if (months >= 1) lines.push(`Yearly: ${months} month${months === 1 ? '' : 's'} free`);
  }
  return lines;
}

/**
 * The super admin's own bullets, minus lines the automatic ones already cover (numbers that
 * could go stale) and lines that mention a module this plan doesn't include.
 */
function extraBullets(plan: PlanRow, autoLines: string[]): string[] {
  const mods = new Set(plan.enabledModules || []);
  const auto = autoLines.join(' ').toLowerCase();
  const alreadySaid: RegExp[] = [
    ...(auto.includes('(ocr)') ? [/ocr|scann/i] : []),
    ...(auto.includes('olympiads') ? [/^[^,]*olympiads?( access| support)?$/i] : []),
  ];
  const covered = /note summar|ai quiz|past-question prediction|study plan|tutor message|months? free/i;
  const needs: [RegExp, string][] = [
    [/communit|lounge|\bdms?\b/i, 'STUDY_COMMUNITIES'],
    [/olympiad/i, 'INTER_SCHOOL_OLYMPIADS'],
    [/\bocr\b|scann|photo scan/i, 'VISION_OCR'],
    [/e-?library|bookstore/i, 'ELIBRARY_MARKETPLACE'],
  ];
  return plan.features
    .map((f) => f.feature.trim())
    .filter(Boolean)
    .filter((t) => !covered.test(t))
    .filter((t) => needs.every(([re, mod]) => !re.test(t) || mods.has(mod)))
    .filter((t) => alreadySaid.every((re) => !re.test(t)));
}
