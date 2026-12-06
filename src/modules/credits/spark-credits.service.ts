import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import axios from 'axios';
import { PrismaService } from '../../database/prisma.service.js';

/** Everything credits can be spent on. Keys match usage tracking actions + games. */
export const CREDIT_ACTIONS = [
  'note_upload',
  'study_plan_generate',
  'quiz_generate',
  'pq_generate',
  'past_question_upload',
  'ai_tutor',
  'game_play',
  'game_hint',
  'group_host',
  'group_join',
  // Premium study (personal plan or credits; never covered by school plans)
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
export type CreditAction = (typeof CREDIT_ACTIONS)[number];

export const CREDIT_ACTION_LABELS: Record<CreditAction, string> = {
  note_upload: 'AI note summary',
  study_plan_generate: 'AI study plan',
  quiz_generate: 'AI quiz',
  pq_generate: 'Past question prediction',
  past_question_upload: 'Past question upload',
  ai_tutor: 'AI tutor message (after the daily limit)',
  game_play: 'Extra game play',
  game_hint: 'Game hint',
  group_host: 'Host a group battle (over the daily limit)',
  group_join: 'Join a group battle (over the daily limit)',
  exam_practice: 'Exam track practice session',
  timed_exam: 'Timed mock exam',
  spark_drill: 'Daily Spark Drill',
  topic_fix: '"Fix it" weak-topic drill',
  ask_note: 'Ask this note (per question)',
  study_pack: 'Study pack: flashcards, formula sheet, formats',
  model_answer: 'Past question model answer',
  pq_scan: 'Scan a past question paper',
  smart_reschedule: 'Smart study-plan reschedule',
  pq_find: 'Find a past paper online',
  focus_check: 'Post-focus 5-question check',
  smart_plan: 'Smart plan rebuild',
};

export interface CreditPack {
  id: string;
  credits: number;
  priceNaira: number;
  label: string;
  badge?: string;
}

/** Recommended defaults: ~₦15 per credit, while each action costs ₦1–8 in AI. */
export const DEFAULT_CREDIT_PACKS: CreditPack[] = [
  { id: 'credits-20', credits: 20, priceNaira: 300, label: 'Starter' },
  { id: 'credits-50', credits: 50, priceNaira: 700, label: 'Scholar', badge: 'Popular' },
  { id: 'credits-120', credits: 120, priceNaira: 1500, label: 'Champion', badge: 'Best value' },
];

export const DEFAULT_CREDIT_COSTS: Record<CreditAction, number> = {
  note_upload: 3,
  study_plan_generate: 2,
  quiz_generate: 1,
  pq_generate: 1,
  past_question_upload: 2,
  ai_tutor: 1,
  game_play: 1,
  game_hint: 1,
  group_host: 3,
  group_join: 1,
  exam_practice: 1,
  timed_exam: 3,
  spark_drill: 1,
  topic_fix: 1,
  ask_note: 1,
  study_pack: 2,
  model_answer: 1,
  pq_scan: 3,
  smart_reschedule: 1,
  pq_find: 2,
  focus_check: 1,
  smart_plan: 2,
};

/** Hint packs sold by older app versions: still honoured (1 hint = 1 credit). */
const LEGACY_PACKS: CreditPack[] = [
  { id: 'hints-5', credits: 5, priceNaira: 100, label: 'Starter' },
  { id: 'hints-15', credits: 15, priceNaira: 250, label: 'Scholar' },
  { id: 'hints-40', credits: 40, priceNaira: 500, label: 'Champion' },
];

export function normalizeCreditPacks(raw: unknown): CreditPack[] {
  if (!Array.isArray(raw)) return DEFAULT_CREDIT_PACKS;
  const seen = new Set<string>();
  const packs: CreditPack[] = [];
  for (const p of raw.slice(0, 8)) {
    const credits = Math.round(Number((p as any)?.credits));
    const priceNaira = Math.round(Number((p as any)?.priceNaira));
    if (!Number.isFinite(credits) || credits < 1 || credits > 100_000) continue;
    if (!Number.isFinite(priceNaira) || priceNaira < 50 || priceNaira > 1_000_000) continue;
    let id = String((p as any)?.id || `credits-${credits}`).trim().slice(0, 40) || `credits-${credits}`;
    if (seen.has(id)) id = `${id}-${packs.length}`;
    seen.add(id);
    const label = String((p as any)?.label || `${credits} credits`).trim().slice(0, 30);
    const badge = String((p as any)?.badge || '').trim().slice(0, 20) || undefined;
    packs.push({ id, credits, priceNaira, label, ...(badge ? { badge } : {}) });
  }
  return packs.length > 0 ? packs.sort((a, b) => a.priceNaira - b.priceNaira) : DEFAULT_CREDIT_PACKS;
}

export function normalizeCreditCosts(raw: unknown): Record<CreditAction, number> {
  const out = { ...DEFAULT_CREDIT_COSTS };
  if (raw && typeof raw === 'object') {
    for (const key of CREDIT_ACTIONS) {
      const n = Math.round(Number((raw as any)[key]));
      if (Number.isFinite(n) && n >= 1 && n <= 100) out[key] = n;
    }
  }
  return out;
}

const CONFIG_CACHE_MS = 30_000;

/**
 * Spark Credits: a prepaid wallet. Plans stay the main product; credits let anyone continue past
 * a daily limit (e.g. ₦300 for 20 credits) without committing to a monthly plan.
 * Every change is written to the credit_transactions ledger.
 */
@Injectable()
export class SparkCreditsService {
  private readonly logger = new Logger(SparkCreditsService.name);
  private cache: { at: number; enabled: boolean; packs: CreditPack[]; costs: Record<CreditAction, number> } | null = null;

  private readonly balanceListeners: Array<(e: { userId: string; balance: number; delta: number; kind: string }) => void> = [];

  constructor(private readonly prisma: PrismaService) {}

  /** Live balance updates (the notifications socket pushes them to the user's phone). */
  onBalanceChange(listener: (e: { userId: string; balance: number; delta: number; kind: string }) => void) {
    this.balanceListeners.push(listener);
  }

  private emitBalance(userId: string, balance: number, delta: number, kind: string) {
    for (const l of this.balanceListeners) {
      try {
        l({ userId, balance, delta, kind });
      } catch {
        // a listener failing must never break a payment
      }
    }
  }

  invalidate() {
    this.cache = null;
  }

  async getSettings() {
    if (this.cache && Date.now() - this.cache.at < CONFIG_CACHE_MS) return this.cache;
    const cfg = await this.prisma.platformConfig
      .findUnique({
        where: { key: 'GLOBAL' },
        select: { creditsEnabled: true, creditPacksJson: true, creditCostsJson: true },
      })
      .catch(() => null);
    this.cache = {
      at: Date.now(),
      enabled: cfg?.creditsEnabled ?? true,
      packs: normalizeCreditPacks(cfg?.creditPacksJson),
      costs: normalizeCreditCosts(cfg?.creditCostsJson),
    };
    return this.cache;
  }

  async costOf(action: CreditAction): Promise<number> {
    return (await this.getSettings()).costs[action] ?? 1;
  }

  /** Can this user pay `action` with credits right now (enabled + auto-use + enough balance)? */
  async canCover(userId: string, action: CreditAction) {
    const [settings, user] = await Promise.all([
      this.getSettings(),
      this.prisma.user.findUnique({ where: { id: userId }, select: { sparkCredits: true, autoUseCredits: true } }),
    ]);
    const cost = settings.costs[action] ?? 1;
    const balance = user?.sparkCredits ?? 0;
    return {
      enabled: settings.enabled,
      cost,
      balance,
      autoUse: user?.autoUseCredits ?? true,
      covered: settings.enabled && (user?.autoUseCredits ?? true) && balance >= cost,
    };
  }

  /** Atomically takes credits (never below zero). Returns null when the balance is too low. */
  async spend(userId: string, action: CreditAction | string, cost?: number, note?: string) {
    const amount = Math.max(1, Math.round(cost ?? (await this.costOf(action as CreditAction))));
    const rows = await this.prisma.$queryRaw<{ sparkCredits: number }[]>`
      UPDATE "users" SET "sparkCredits" = "sparkCredits" - ${amount}
      WHERE "id" = ${userId} AND "sparkCredits" >= ${amount}
      RETURNING "sparkCredits"`;
    if (!rows.length) return null;
    const balance = Number(rows[0].sparkCredits);
    const txn = await this.prisma.creditTransaction.create({
      data: { userId, delta: -amount, balanceAfter: balance, kind: 'SPEND', action, note: note || CREDIT_ACTION_LABELS[action as CreditAction] || action },
      select: { id: true },
    });
    this.emitBalance(userId, balance, -amount, 'SPEND');
    return { spent: amount, balance, transactionId: txn.id };
  }

  /** Gives credits back (e.g. the AI job failed after credits were taken). */
  async refund(userId: string, credits: number, action: string, note?: string) {
    if (!(credits > 0)) return;
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { sparkCredits: { increment: credits } },
      select: { sparkCredits: true },
    });
    await this.prisma.creditTransaction.create({
      data: { userId, delta: credits, balanceAfter: user.sparkCredits, kind: 'REFUND', action, note: note || 'Refund: the action did not complete' },
    });
    this.emitBalance(userId, user.sparkCredits, credits, 'REFUND');
  }

  async getWallet(userId: string) {
    if (!userId) throw new BadRequestException('Sign in to use Spark Credits');
    const [settings, user, recent] = await Promise.all([
      this.getSettings(),
      this.prisma.user.findUnique({ where: { id: userId }, select: { sparkCredits: true, autoUseCredits: true } }),
      this.prisma.creditTransaction.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: { id: true, delta: true, balanceAfter: true, kind: true, action: true, note: true, createdAt: true },
      }),
    ]);
    if (!user) throw new NotFoundException('User not found');
    return {
      success: true,
      enabled: settings.enabled,
      balance: user.sparkCredits,
      autoUse: user.autoUseCredits,
      packs: settings.packs.map((p) => ({ ...p, priceKobo: p.priceNaira * 100 })),
      costs: CREDIT_ACTIONS.map((key) => ({ key, label: CREDIT_ACTION_LABELS[key], credits: settings.costs[key] })),
      recent,
    };
  }

  async setAutoUse(userId: string, enabled: boolean) {
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { autoUseCredits: Boolean(enabled) },
      select: { autoUseCredits: true },
    });
    return { success: true, autoUse: user.autoUseCredits };
  }

  /** Super admin gift / correction. Negative amounts remove credits (never below zero). */
  async grant(userId: string, credits: number, actorId: string | null, note?: string) {
    const amount = Math.round(Number(credits));
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 100_000) {
      throw new BadRequestException('Enter a credit amount between -100000 and 100000 (not 0).');
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true, sparkCredits: true } });
    if (!user) throw new NotFoundException('User not found');
    const delta = amount < 0 ? -Math.min(user.sparkCredits, -amount) : amount;
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { sparkCredits: { increment: delta } },
      select: { sparkCredits: true },
    });
    await this.prisma.creditTransaction.create({
      data: {
        userId,
        delta,
        balanceAfter: updated.sparkCredits,
        kind: 'GRANT',
        note: (note || (delta > 0 ? 'Credits from StudentSpark' : 'Credits adjusted by StudentSpark')).slice(0, 200),
      },
    });
    this.emitBalance(userId, updated.sparkCredits, delta, 'GRANT');
    return { success: true, balance: updated.sparkCredits, delta };
  }

  /** Verifies a Paystack payment for a credit pack and adds the credits (once per reference). */
  async verifyPurchase(userId: string, dto: { reference?: string; packId?: string }) {
    if (!userId) throw new BadRequestException('Sign in to buy credits');
    const reference = String(dto?.reference || '').trim();
    if (!reference || reference.length > 120) throw new BadRequestException('A valid payment reference is required');
    const settings = await this.getSettings();
    const pack = [...settings.packs, ...LEGACY_PACKS].find((p) => p.id === dto?.packId);
    if (!pack) throw new BadRequestException('Unknown credit pack');
    const priceKobo = pack.priceNaira * 100;

    const existing = await this.prisma.creditTransaction.findUnique({ where: { reference } });
    if (existing) {
      if (existing.userId !== userId) throw new BadRequestException('This payment reference belongs to another account');
      const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { sparkCredits: true } });
      return { success: true, alreadyCredited: true, balance: u?.sparkCredits ?? 0, added: 0, message: 'These credits were already added.' };
    }
    // Hint purchases made before Spark Credits existed use another table: never credit them twice.
    const legacy = await this.prisma.gameHintPurchase.findUnique({ where: { reference } }).catch(() => null);
    if (legacy) throw new BadRequestException('This payment was already used for hints.');

    await this.assertPaystackPaid(reference, priceKobo);

    try {
      const [user] = await this.prisma.$transaction([
        this.prisma.user.update({
          where: { id: userId },
          data: { sparkCredits: { increment: pack.credits } },
          select: { sparkCredits: true },
        }),
      ]);
      await this.prisma.creditTransaction.create({
        data: {
          userId,
          delta: pack.credits,
          balanceAfter: user.sparkCredits,
          kind: 'PURCHASE',
          reference,
          packId: pack.id,
          amountKobo: priceKobo,
          note: `${pack.label}: ${pack.credits} credits`,
        },
      });
      this.emitBalance(userId, user.sparkCredits, pack.credits, 'PURCHASE');
      return {
        success: true,
        balance: user.sparkCredits,
        added: pack.credits,
        message: `${pack.credits} Spark Credits added to your wallet!`,
      };
    } catch (err: any) {
      if (err?.code === 'P2002') {
        // Two verify calls raced on the same reference: take back the duplicate increment.
        await this.prisma.user.update({ where: { id: userId }, data: { sparkCredits: { decrement: pack.credits } } }).catch(() => undefined);
        const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { sparkCredits: true } });
        return { success: true, alreadyCredited: true, balance: u?.sparkCredits ?? 0, added: 0 };
      }
      throw err;
    }
  }

  private async assertPaystackPaid(reference: string, priceKobo: number) {
    const secret = process.env.PAYSTACK_SECRET_KEY?.trim();
    const hasKey = Boolean(secret && !secret.includes('placeholder') && !secret.includes('sample'));
    const isLive = Boolean(secret?.startsWith('sk_live_') || process.env.NODE_ENV === 'production');
    if (!hasKey || !secret) {
      if (isLive) throw new BadRequestException('Payments are not configured');
      return;
    }
    try {
      const res = await axios.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
        headers: { Authorization: `Bearer ${secret}` },
        timeout: 10_000,
      });
      const tx = res.data?.data;
      if (res.data?.status && tx) {
        if (tx.status !== 'success') throw new BadRequestException('Payment has not succeeded yet');
        if (String(tx.currency || 'NGN').toUpperCase() !== 'NGN') throw new BadRequestException('Unexpected payment currency');
        if (Number(tx.amount || 0) < priceKobo) throw new BadRequestException('Paid amount is less than the pack price');
        return;
      }
      if (isLive) throw new BadRequestException('Unable to verify this payment');
    } catch (err: any) {
      if (err instanceof BadRequestException) throw err;
      const msg = err?.response?.data?.message || err?.message || 'Paystack verification failed';
      if (isLive) throw new BadRequestException(`Unable to verify this payment: ${msg}`);
      // Test keys only: keep the fallback so payments can be tested without real money.
      this.logger.warn(`Paystack test-mode verify fallback for credits ${reference}: ${msg}`);
    }
  }

  /** Sales and usage for the super admin dashboard. */
  async summary(days = 30) {
    const since = new Date(Date.now() - Math.max(1, Math.min(365, days)) * 86_400_000);
    const [purchases, spends, outstanding, topActions, recentPurchases] = await Promise.all([
      this.prisma.creditTransaction.aggregate({
        where: { kind: 'PURCHASE', createdAt: { gte: since } },
        _sum: { amountKobo: true, delta: true },
        _count: { _all: true },
      }),
      this.prisma.creditTransaction.aggregate({ where: { kind: 'SPEND', createdAt: { gte: since } }, _sum: { delta: true } }),
      this.prisma.user.aggregate({ _sum: { sparkCredits: true } }),
      this.prisma.creditTransaction.groupBy({
        by: ['action'],
        where: { kind: 'SPEND', createdAt: { gte: since } },
        _sum: { delta: true },
        orderBy: { _sum: { delta: 'asc' } },
        take: 8,
      }),
      this.prisma.creditTransaction.findMany({
        where: { kind: 'PURCHASE', createdAt: { gte: since } },
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: {
          user: { select: { id: true, fullName: true, email: true } },
        },
      }),
    ]);
    return {
      success: true,
      days,
      purchases: purchases._count._all,
      revenueNaira: Math.round((purchases._sum.amountKobo || 0) / 100),
      creditsSold: purchases._sum.delta || 0,
      creditsSpent: Math.abs(spends._sum.delta || 0),
      creditsOutstanding: outstanding._sum.sparkCredits || 0,
      spentByAction: topActions.map((a) => ({
        action: a.action,
        label: CREDIT_ACTION_LABELS[a.action as CreditAction] || a.action,
        credits: Math.abs(a._sum.delta || 0),
      })),
      recentPurchases: recentPurchases.map((tx) => ({
        id: tx.id,
        userId: tx.userId,
        userName: tx.user?.fullName || 'Learner',
        userEmail: tx.user?.email || '',
        credits: tx.delta,
        amountKobo: tx.amountKobo || 0,
        amountNaira: Math.round((tx.amountKobo || 0) / 100),
        packId: tx.packId || null,
        reference: tx.reference || null,
        note: tx.note || null,
        createdAt: tx.createdAt,
      })),
    };
  }
}
