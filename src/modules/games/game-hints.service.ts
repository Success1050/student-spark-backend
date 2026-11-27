import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import axios from 'axios';
import { PrismaService } from '../../database/prisma.service.js';

/** Free hints every player gets per game, before paid credits are used. */
export const FREE_HINTS_PER_GAME = 3;

export const HINT_PACKS = [
  { id: 'hints-5', hints: 5, priceKobo: 10_000, label: 'Starter' },
  { id: 'hints-15', hints: 15, priceKobo: 25_000, label: 'Scholar', badge: 'Popular' },
  { id: 'hints-40', hints: 40, priceKobo: 50_000, label: 'Champion', badge: 'Best value' },
] as const;

type HintPack = (typeof HINT_PACKS)[number];

/**
 * Arcade hint wallet: free hints per game are tracked on the device; once those run out,
 * each extra hint spends one purchased credit (stored server-side so it can't be faked).
 */
@Injectable()
export class GameHintsService {
  private readonly logger = new Logger(GameHintsService.name);

  constructor(private readonly prisma: PrismaService) {}

  private formatPack(pack: HintPack) {
    return {
      id: pack.id,
      hints: pack.hints,
      label: pack.label,
      badge: 'badge' in pack ? pack.badge : undefined,
      priceKobo: pack.priceKobo,
      priceNaira: pack.priceKobo / 100,
    };
  }

  async getWallet(userId: string) {
    if (!userId) throw new BadRequestException('Sign in to use hints');
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { gameHintCredits: true },
    });
    if (!user) throw new NotFoundException('User not found');
    return {
      success: true,
      credits: user.gameHintCredits,
      freeHintsPerGame: FREE_HINTS_PER_GAME,
      packs: HINT_PACKS.map((p) => this.formatPack(p)),
    };
  }

  /** Spends one purchased hint credit (atomic: never goes below zero). */
  async useCredit(userId: string) {
    if (!userId) throw new BadRequestException('Sign in to use hints');
    const updated = await this.prisma.user.updateMany({
      where: { id: userId, gameHintCredits: { gt: 0 } },
      data: { gameHintCredits: { decrement: 1 } },
    });
    if (updated.count === 0) {
      throw new BadRequestException({
        message: 'You have no hint credits left. Buy a hint pack to keep going.',
        code: 'NO_HINT_CREDITS',
      });
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { gameHintCredits: true },
    });
    return { success: true, credits: user?.gameHintCredits ?? 0 };
  }

  /** Verifies a Paystack payment for a hint pack and credits the hints (idempotent per reference). */
  async verifyPurchase(userId: string, dto: { reference?: string; packId?: string }) {
    if (!userId) throw new BadRequestException('Sign in to buy hints');
    const reference = String(dto?.reference || '').trim();
    const pack = HINT_PACKS.find((p) => p.id === dto?.packId);
    if (!reference || reference.length > 120) {
      throw new BadRequestException('A valid payment reference is required');
    }
    if (!pack) throw new BadRequestException('Unknown hint pack');

    const existing = await this.prisma.gameHintPurchase.findUnique({ where: { reference } });
    if (existing) {
      if (existing.userId !== userId) {
        throw new BadRequestException('This payment reference belongs to another account');
      }
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { gameHintCredits: true },
      });
      return {
        success: true,
        alreadyCredited: true,
        credits: user?.gameHintCredits ?? 0,
        message: 'These hints were already added to your wallet.',
      };
    }

    const paystackSecret = process.env.PAYSTACK_SECRET_KEY?.trim();
    const hasPaystackKey = Boolean(
      paystackSecret && !paystackSecret.includes('placeholder') && !paystackSecret.includes('sample'),
    );
    const isLiveMode = Boolean(
      paystackSecret?.startsWith('sk_live_') || process.env.NODE_ENV === 'production',
    );

    if (hasPaystackKey && paystackSecret) {
      try {
        const verifyRes = await axios.get(
          `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
          {
            headers: { Authorization: `Bearer ${paystackSecret}` },
            timeout: 10_000,
          },
        );
        const tx = verifyRes.data?.data;
        if (verifyRes.data?.status && tx) {
          if (tx.status !== 'success') {
            throw new BadRequestException('Payment has not succeeded yet');
          }
          if (Number(tx.amount || 0) < pack.priceKobo) {
            throw new BadRequestException('Paid amount is less than the pack price');
          }
        } else if (isLiveMode) {
          throw new BadRequestException('Unable to verify this payment');
        }
      } catch (err: any) {
        if (err instanceof BadRequestException) throw err;
        const msg = err?.response?.data?.message || err?.message || 'Paystack verification failed';
        if (isLiveMode) {
          throw new BadRequestException(`Unable to verify this payment: ${msg}`);
        }
        // Test keys only: keep the fallback so payments can be tested without real money.
        this.logger.warn(`Paystack test-mode verify fallback for hint pack ${reference}: ${msg}`);
      }
    } else if (isLiveMode) {
      throw new BadRequestException('Payments are not configured');
    }

    try {
      const [, user] = await this.prisma.$transaction([
        this.prisma.gameHintPurchase.create({
          data: {
            userId,
            reference,
            packId: pack.id,
            hints: pack.hints,
            amountKobo: pack.priceKobo,
          },
        }),
        this.prisma.user.update({
          where: { id: userId },
          data: { gameHintCredits: { increment: pack.hints } },
          select: { gameHintCredits: true },
        }),
      ]);
      return {
        success: true,
        credits: user.gameHintCredits,
        added: pack.hints,
        message: `${pack.hints} hints added to your wallet!`,
      };
    } catch (err: any) {
      // Two verify calls raced on the same reference: the unique index keeps it single-credit.
      if (err?.code === 'P2002') {
        const user = await this.prisma.user.findUnique({
          where: { id: userId },
          select: { gameHintCredits: true },
        });
        return { success: true, alreadyCredited: true, credits: user?.gameHintCredits ?? 0 };
      }
      throw err;
    }
  }
}
