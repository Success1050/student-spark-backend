import {
  BadRequestException,
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { SparkCreditsService } from '../credits/spark-credits.service.js';

/** Free hints every player gets per game, before paid credits are used. */
export const FREE_HINTS_PER_GAME = 3;


/**
 * Arcade hints: free hints per game are tracked on the device; once those run out, each extra
 * hint spends Spark Credits (server-side, so it can't be faked). Hint packs became credit packs.
 */
@Injectable()
export class GameHintsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly credits: SparkCreditsService,
  ) {}

  /** Hints now spend Spark Credits (one wallet for the whole app). Shape kept for older apps. */
  async getWallet(userId: string) {
    if (!userId) throw new BadRequestException('Sign in to use hints');
    const wallet = await this.credits.getWallet(userId);
    const hintCost = wallet.costs.find((c) => c.key === 'game_hint')?.credits ?? 1;
    return {
      success: true,
      credits: wallet.balance,
      hintCost,
      freeHintsPerGame: FREE_HINTS_PER_GAME,
      // Older apps show these as "hints"; 1 hint = `hintCost` credits.
      packs: wallet.packs.map((p) => ({
        id: p.id,
        hints: Math.floor(p.credits / hintCost),
        credits: p.credits,
        label: p.label,
        badge: p.badge,
        priceKobo: p.priceKobo,
        priceNaira: p.priceNaira,
      })),
    };
  }

  /** Spends Spark Credits for one hint (atomic: never goes below zero). */
  async useCredit(userId: string) {
    if (!userId) throw new BadRequestException('Sign in to use hints');
    const paid = await this.credits.spend(userId, 'game_hint');
    if (!paid) {
      throw new BadRequestException({
        message: "You don't have enough Spark Credits for a hint. Top up to keep going.",
        code: 'NO_HINT_CREDITS',
      });
    }
    return { success: true, credits: paid.balance };
  }

  /** Verifies a Paystack payment for a credit (or legacy hint) pack. */
  async verifyPurchase(userId: string, dto: { reference?: string; packId?: string }) {
    const res = await this.credits.verifyPurchase(userId, dto);
    return { ...res, credits: res.balance };
  }
}
