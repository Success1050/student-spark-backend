import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { UsageTrackingService } from '../usage-tracking/usage-tracking.service.js';
import { SparkCreditsService } from '../credits/spark-credits.service.js';
import { SchoolEntitlementsService } from '../entitlements/school-entitlements.service.js';

/** Every game a super admin can lock. Keep in sync with the super-admin console and the app. */
export const GAME_KEYS = [
  'QUIZ',
  'SPEED_MATH',
  'MEMORY_MATCH',
  'CONCEPT_SCRAMBLE',
  'ORDER_IT',
  'TRUE_FALSE',
  'BATTLE_1V1',
  'GROUP_BATTLE',
] as const;
export type GameKey = (typeof GAME_KEYS)[number];

export const GAME_LABELS: Record<GameKey, string> = {
  QUIZ: 'Quiz',
  SPEED_MATH: 'Speed Math',
  MEMORY_MATCH: 'Memory Match',
  CONCEPT_SCRAMBLE: 'Concept Scramble',
  ORDER_IT: 'Order It',
  TRUE_FALSE: 'True or False Blitz',
  BATTLE_1V1: '1v1 Battle',
  GROUP_BATTLE: 'Group Battle',
};

export interface GameAccessRule {
  /** Off = hidden / unavailable for everyone. */
  enabled: boolean;
  /** On = free-plan students need a subscription (after their free daily plays). */
  subscribersOnly: boolean;
  /** Free plays per day for free-plan students when subscribersOnly (0 = none). */
  freeDailyPlays: number;
}

export interface GameAccessState extends GameAccessRule {
  key: GameKey;
  label: string;
  /** Can this user start the game right now? */
  canPlay: boolean;
  /** Shown with a lock badge in the Arcade. */
  locked: boolean;
  playsToday: number;
  freePlaysLeft: number | null;
  /** Free plays used up, but Spark Credits will pay for the next game. */
  payWithCredits?: boolean;
  creditCost?: number | null;
  creditBalance?: number;
  reason: string | null;
}

export const DEFAULT_RULE: GameAccessRule = { enabled: true, subscribersOnly: false, freeDailyPlays: 0 };

function startOfLagosDay(now = new Date()): Date {
  const offsetMs = 60 * 60 * 1000;
  const local = new Date(now.getTime() + offsetMs);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - offsetMs);
}

/** Normalises whatever is stored (or sent by the console) into a full, valid rule map. */
export function normalizeGameAccess(raw: unknown): Record<GameKey, GameAccessRule> {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {};
  const out = {} as Record<GameKey, GameAccessRule>;
  for (const key of GAME_KEYS) {
    const r = src[key] || {};
    const free = Math.round(Number(r.freeDailyPlays));
    out[key] = {
      enabled: r.enabled !== false,
      subscribersOnly: Boolean(r.subscribersOnly),
      freeDailyPlays: Number.isFinite(free) ? Math.max(0, Math.min(100, free)) : 0,
    };
  }
  return out;
}

/**
 * Super-admin game locks: any game can be switched off, or made subscribers-only with a number of
 * free plays per day. Defaults (no config) = every game open to everyone.
 */
@Injectable()
export class GameAccessService {
  private readonly logger = new Logger(GameAccessService.name);
  private cache: { rules: Record<GameKey, GameAccessRule>; at: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly usageTracking: UsageTrackingService,
    private readonly credits: SparkCreditsService,
    private readonly entitlements: SchoolEntitlementsService,
  ) {}

  /** The plan's Games Arcade module (school or own plan). Used by the live-battle sockets too. */
  assertArcadeModule(userId: string | undefined) {
    return this.entitlements.assertModuleForUser(userId, 'GAMES_ARCADE');
  }

  async getRules(): Promise<Record<GameKey, GameAccessRule>> {
    if (this.cache && Date.now() - this.cache.at < 30_000) return this.cache.rules;
    const cfg = await this.prisma.platformConfig
      .findUnique({ where: { key: 'GLOBAL' }, select: { gameAccessJson: true } })
      .catch(() => null);
    const rules = normalizeGameAccess(cfg?.gameAccessJson);
    this.cache = { rules, at: Date.now() };
    return rules;
  }

  invalidate() {
    this.cache = null;
  }

  private async playsToday(userId: string, keys: GameKey[]): Promise<Record<string, number>> {
    if (!keys.length) return {};
    const rows = await this.prisma.gamePlayLog.groupBy({
      by: ['gameKey'],
      where: { userId, gameKey: { in: keys }, createdAt: { gte: startOfLagosDay() } },
      _count: { id: true },
    });
    return Object.fromEntries(rows.map((r) => [r.gameKey, r._count.id]));
  }

  /** Access state for every game, for the Arcade (lock badges, hidden games). */
  async getAccessForUser(userId?: string): Promise<GameAccessState[]> {
    const rules = await this.getRules();
    const gated = GAME_KEYS.filter((k) => rules[k].enabled && rules[k].subscribersOnly);
    const [isSubscribed, plays, cover] = await Promise.all([
      userId && gated.length ? this.usageTracking.hasPaidAccess(userId).catch(() => false) : Promise.resolve(false),
      userId && gated.length ? this.playsToday(userId, gated).catch(() => ({})) : Promise.resolve({}),
      userId && gated.length ? this.credits.canCover(userId, 'game_play').catch(() => null) : Promise.resolve(null),
    ]);
    return GAME_KEYS.map((key) => {
      const rule = rules[key];
      const label = GAME_LABELS[key];
      const playsTodayCount = (plays as Record<string, number>)[key] || 0;
      if (!rule.enabled) {
        return { key, label, ...rule, canPlay: false, locked: true, playsToday: 0, freePlaysLeft: null, reason: `${label} is unavailable right now.` };
      }
      if (!rule.subscribersOnly || isSubscribed) {
        return { key, label, ...rule, canPlay: true, locked: false, playsToday: playsTodayCount, freePlaysLeft: null, reason: null };
      }
      const left = Math.max(0, rule.freeDailyPlays - playsTodayCount);
      // Out of free plays: Spark Credits pay for extra games (1 credit by default).
      const payWithCredits = left === 0 && Boolean(cover?.covered);
      return {
        key,
        label,
        ...rule,
        canPlay: left > 0 || payWithCredits,
        locked: true,
        playsToday: playsTodayCount,
        freePlaysLeft: left,
        payWithCredits,
        creditCost: cover?.enabled ? cover.cost : null,
        creditBalance: cover?.balance ?? 0,
        reason:
          left > 0
            ? `${left} free ${label} game${left === 1 ? '' : 's'} left today. Subscribe for unlimited play.`
            : payWithCredits
              ? `Free ${label} games used for today. Each extra game uses ${cover!.cost} Spark Credit${cover!.cost === 1 ? '' : 's'} (you have ${cover!.balance}).`
              : rule.freeDailyPlays > 0
                ? `You've used today's free ${label} games. Subscribe or top up Spark Credits to keep playing.`
                : `${label} is available on paid plans. Subscribe or use Spark Credits to play.`,
      };
    });
  }

  /**
   * Throws 403 { code: 'GAME_LOCKED' | 'GAME_DISABLED' } when the user may not start this game.
   * Logs a play for gated games so free daily plays are counted.
   */
  async assertCanPlay(userId: string | undefined, key: GameKey): Promise<void> {
    await this.assertArcadeModule(userId);
    const rules = await this.getRules();
    const rule = rules[key];
    if (!rule.enabled) {
      throw new ForbiddenException({ code: 'GAME_DISABLED', gameKey: key, message: `${GAME_LABELS[key]} is unavailable right now.` });
    }
    if (!rule.subscribersOnly) return;
    if (userId && (await this.usageTracking.hasPaidAccess(userId).catch(() => false))) return;
    const state = (await this.getAccessForUser(userId)).find((s) => s.key === key)!;
    if (!state.canPlay || !userId) {
      throw new ForbiddenException({
        code: 'GAME_LOCKED',
        gameKey: key,
        creditCost: state.creditCost ?? null,
        creditBalance: state.creditBalance ?? 0,
        canBuyCredits: state.creditCost != null,
        message: state.reason || 'Subscribe to play this game.',
      });
    }
    if (state.payWithCredits) {
      const paid = await this.credits.spend(userId, 'game_play', undefined, `Extra ${GAME_LABELS[key]} game`);
      if (!paid) {
        throw new ForbiddenException({
          code: 'GAME_LOCKED',
          gameKey: key,
          canBuyCredits: true,
          message: `Not enough Spark Credits for another ${GAME_LABELS[key]} game. Top up or subscribe to keep playing.`,
        });
      }
    }
    await this.prisma.gamePlayLog.create({ data: { userId, gameKey: key } }).catch((err) => {
      this.logger.warn(`Could not log play: ${(err as Error).message}`);
    });
  }
}
