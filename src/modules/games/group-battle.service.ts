import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { UsageTrackingService } from '../usage-tracking/usage-tracking.service.js';
import { SparkCreditsService } from '../credits/spark-credits.service.js';

/** One set of limits. Daily limits: 0 = unlimited. */
export interface GroupBattleTierLimits {
  canHost: boolean;
  canJoin: boolean;
  dailyHosts: number;
  dailyPlays: number;
  maxPlayers: number;
}

export interface GroupBattlePolicyConfig {
  enabled: boolean;
  /** Off (launch phase): everyone gets the standard limits. On: free-plan students get the free limits. */
  tieToSubscription: boolean;
  minPlayers: number;
  standard: GroupBattleTierLimits;
  free: GroupBattleTierLimits;
}

export interface GroupBattlePolicy {
  enabled: boolean;
  tieToSubscription: boolean;
  isSubscribed: boolean;
  /** Which limits apply to this user right now. */
  tier: 'STANDARD' | 'FREE';
  limits: GroupBattleTierLimits;
  /** Limits a subscriber would get (shown in upgrade prompts). */
  subscriberLimits: GroupBattleTierLimits;
  minPlayers: number;
  hostedToday: number;
  playedToday: number;
  /** null = unlimited. */
  hostsLeftToday: number | null;
  playsLeftToday: number | null;
  canHost: boolean;
  canJoin: boolean;
  /** Player cap this user gets when they host. */
  hostMaxPlayers: number;
  /** Why the user can't host (shown with an upgrade button when relevant). */
  reason: string | null;
  joinReason: string | null;
  /** True when subscribing would lift the block (show "See plans"). */
  upgradeHelps: boolean;
  /** Over the limit, but Spark Credits will pay (charged only when the game starts). */
  hostWithCredits: boolean;
  joinWithCredits: boolean;
  /** Credits charged to host (includes playing along if the play limit is also used up). */
  hostCreditCost: number | null;
  joinCreditCost: number | null;
  creditBalance: number;
  /** Credits are switched on platform-wide (show "Get Spark Credits"). */
  creditsAvailable: boolean;

  // Back-compat for app builds that read the first version of this payload.
  requiresSubscription: boolean;
  joinRequiresSubscription: boolean;
  freeHostsLeftToday: number | null;
  maxPlayers: number;
  freeMaxPlayers: number;
  freeDailyHosts: number;
}

export type GroupBattleDenyCode =
  | 'DISABLED'
  | 'SUBSCRIPTION_REQUIRED'
  | 'DAILY_LIMIT'
  | 'DAILY_PLAY_LIMIT';

export class GroupBattleDeniedError extends Error {
  constructor(
    public readonly code: GroupBattleDenyCode,
    message: string,
  ) {
    super(message);
  }
}

export interface GroupBattleResultRow {
  userId: string;
  name: string;
  score: number;
  correctCount: number;
  rank: number;
  answeredCount: number;
}

/** Lagos (UTC+1) midnight, so "per day" matches what students see on their phones. */
function startOfLagosDay(now = new Date()): Date {
  const offsetMs = 60 * 60 * 1000;
  const local = new Date(now.getTime() + offsetMs);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - offsetMs);
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(n)));
const left = (limit: number, used: number) => (limit > 0 ? Math.max(0, limit - used) : null);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Super-admin controlled access rules for live group battles.
 * Two tiers of limits live on PlatformConfig: "standard" (everyone during launch, subscribers later)
 * and "free" (free-plan students once limits are tied to subscriptions).
 */
@Injectable()
export class GroupBattleService {
  private readonly logger = new Logger(GroupBattleService.name);
  private cache: { value: GroupBattlePolicyConfig; at: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly usageTracking: UsageTrackingService,
    private readonly credits: SparkCreditsService,
  ) {}

  async getConfig(): Promise<GroupBattlePolicyConfig> {
    if (this.cache && Date.now() - this.cache.at < 30_000) return this.cache.value;
    const cfg = await this.prisma.platformConfig.findUnique({
      where: { key: 'GLOBAL' },
      select: {
        groupBattleEnabled: true,
        groupBattleTieToSubscription: true,
        groupBattleMinPlayers: true,
        groupBattleMaxPlayers: true,
        groupBattleDailyHosts: true,
        groupBattleDailyPlays: true,
        groupBattleFreeCanHost: true,
        groupBattleJoinRequiresSubscription: true,
        groupBattleFreeDailyHosts: true,
        groupBattleFreeDailyPlays: true,
        groupBattleFreeMaxPlayers: true,
      },
    });
    const maxPlayers = clamp(cfg?.groupBattleMaxPlayers ?? 20, 2, 100);
    const minPlayers = clamp(cfg?.groupBattleMinPlayers ?? 2, 2, maxPlayers);
    const value: GroupBattlePolicyConfig = {
      enabled: cfg?.groupBattleEnabled ?? true,
      tieToSubscription: cfg?.groupBattleTieToSubscription ?? false,
      minPlayers,
      standard: {
        canHost: true,
        canJoin: true,
        dailyHosts: clamp(cfg?.groupBattleDailyHosts ?? 0, 0, 1000),
        dailyPlays: clamp(cfg?.groupBattleDailyPlays ?? 0, 0, 1000),
        maxPlayers,
      },
      free: {
        canHost: cfg?.groupBattleFreeCanHost ?? true,
        canJoin: !(cfg?.groupBattleJoinRequiresSubscription ?? false),
        dailyHosts: clamp(cfg?.groupBattleFreeDailyHosts ?? 2, 0, 1000),
        dailyPlays: clamp(cfg?.groupBattleFreeDailyPlays ?? 0, 0, 1000),
        maxPlayers: clamp(cfg?.groupBattleFreeMaxPlayers ?? 4, minPlayers, maxPlayers),
      },
    };
    this.cache = { value, at: Date.now() };
    return value;
  }

  private async usageToday(userId: string) {
    const since = startOfLagosDay();
    const [hostedToday, playedToday] = await Promise.all([
      this.prisma.groupBattleSession.count({ where: { hostUserId: userId, createdAt: { gte: since } } }),
      this.prisma.groupBattleSession.count({
        where: { participantIds: { has: userId }, createdAt: { gte: since } },
      }),
    ]);
    return { hostedToday, playedToday };
  }

  async getPolicy(userId: string): Promise<GroupBattlePolicy> {
    const cfg = await this.getConfig();
    const [isSubscribed, usage, credit] = await Promise.all([
      this.usageTracking.hasPaidAccess(userId).catch(() => false),
      this.usageToday(userId).catch(() => ({ hostedToday: 0, playedToday: 0 })),
      this.creditState(userId),
    ]);
    const tier: 'STANDARD' | 'FREE' = cfg.tieToSubscription && !isSubscribed ? 'FREE' : 'STANDARD';
    const limits = tier === 'FREE' ? cfg.free : cfg.standard;
    const hostsLeftToday = left(limits.dailyHosts, usage.hostedToday);
    const playsLeftToday = left(limits.dailyPlays, usage.playedToday);
    const upgradeHelps = tier === 'FREE';
    const subscribeTail = upgradeHelps
      ? ` Subscribe to get ${cfg.standard.dailyHosts > 0 ? plural(cfg.standard.dailyHosts, 'game') + ' a day' : 'unlimited games'} with up to ${cfg.standard.maxPlayers} players.`
      : '';

    let canHost = cfg.enabled;
    let reason: string | null = null;
    if (!cfg.enabled) {
      reason = 'Group battles are switched off right now. Please check back later.';
    } else if (!limits.canHost) {
      canHost = false;
      reason = `Hosting group battles is available on paid plans.${subscribeTail}`;
    } else if (hostsLeftToday === 0) {
      canHost = false;
      reason = `You've hosted ${plural(limits.dailyHosts, 'group battle')} today, which is the daily limit. Come back tomorrow, or join a friend's battle.${subscribeTail}`;
    }

    let canJoin = cfg.enabled;
    let joinReason: string | null = null;
    if (!cfg.enabled) {
      joinReason = 'Group battles are switched off right now. Please check back later.';
    } else if (!limits.canJoin) {
      canJoin = false;
      joinReason = `Joining group battles is available on paid plans.${subscribeTail}`;
    } else if (playsLeftToday === 0) {
      canJoin = false;
      joinReason = `You've played ${plural(limits.dailyPlays, 'group battle')} today, which is the daily limit. Come back tomorrow!${subscribeTail}`;
    }
    // Blocked by a daily limit or the free plan (not switched off): Spark Credits can pay instead.
    const creditsOn = credit.enabled && credit.autoUse;
    const joinWithCredits = cfg.enabled && !canJoin && creditsOn && credit.balance >= credit.join;
    if (joinWithCredits) {
      canJoin = true;
      joinReason = `You've used today's free group battles. Joining another uses ${plural(credit.join, 'Spark Credit')} when the game starts (you have ${credit.balance}).`;
    }
    // Hosting also uses a play when the host plays along and today's plays are used up.
    const hostCost = credit.host + (playsLeftToday === 0 ? credit.join : 0);
    const hostWithCredits = cfg.enabled && !canHost && creditsOn && credit.balance >= hostCost;
    if (hostWithCredits) {
      canHost = true;
      reason = `You've used today's free hosting. Hosting another uses ${plural(hostCost, 'Spark Credit')} when the game starts (you have ${credit.balance}).`;
    }
    const creditFields = {
      hostWithCredits,
      joinWithCredits,
      hostCreditCost: credit.enabled ? hostCost : null,
      joinCreditCost: credit.enabled ? credit.join : null,
      creditBalance: credit.balance,
      creditsAvailable: credit.enabled,
    };
    return {
      ...creditFields,
      enabled: cfg.enabled,
      tieToSubscription: cfg.tieToSubscription,
      isSubscribed,
      tier,
      limits,
      subscriberLimits: cfg.standard,
      minPlayers: cfg.minPlayers,
      hostedToday: usage.hostedToday,
      playedToday: usage.playedToday,
      hostsLeftToday,
      playsLeftToday,
      canHost,
      canJoin,
      hostMaxPlayers: limits.maxPlayers,
      reason,
      joinReason,
      upgradeHelps,
      requiresSubscription: cfg.tieToSubscription,
      joinRequiresSubscription: cfg.tieToSubscription && !cfg.free.canJoin,
      freeHostsLeftToday: hostsLeftToday,
      maxPlayers: cfg.standard.maxPlayers,
      freeMaxPlayers: cfg.free.maxPlayers,
      freeDailyHosts: cfg.free.dailyHosts,
    };
  }

  private async creditState(userId: string) {
    const [host, join] = await Promise.all([
      this.credits.canCover(userId, 'group_host').catch(() => null),
      this.credits.costOf('group_join').catch(() => 1),
    ]);
    return {
      enabled: Boolean(host?.enabled),
      autoUse: host?.autoUse ?? true,
      balance: host?.balance ?? 0,
      host: host?.cost ?? 3,
      join,
    };
  }

  /**
   * Charges Spark Credits for a host / player who is over the limit. Returns false if the
   * balance is no longer enough. Called when the game actually starts.
   */
  async chargeCredits(userId: string, cost: number, action: 'group_host' | 'group_join', note: string) {
    if (!(cost > 0)) return true;
    const paid = await this.credits.spend(userId, action, cost, note).catch(() => null);
    return Boolean(paid);
  }

  async refundCredits(userId: string, cost: number, action: 'group_host' | 'group_join') {
    if (cost > 0) await this.credits.refund(userId, cost, action, 'Refund: the group battle did not start').catch(() => undefined);
  }

  private denyCode(policy: GroupBattlePolicy, kind: 'host' | 'play'): GroupBattleDenyCode {
    if (!policy.enabled) return 'DISABLED';
    if (kind === 'host' && !policy.limits.canHost) return 'SUBSCRIPTION_REQUIRED';
    if (kind === 'play' && !policy.limits.canJoin) return 'SUBSCRIPTION_REQUIRED';
    return kind === 'host' ? 'DAILY_LIMIT' : 'DAILY_PLAY_LIMIT';
  }

  /**
   * Throws GroupBattleDeniedError when the user may not host. `playing` = host plays along
   * (also uses a daily play). Returns the room limits otherwise.
   */
  async assertCanHost(
    userId: string,
    playing = true,
  ): Promise<{ maxPlayers: number; minPlayers: number; isSubscribed: boolean; creditCost: number }> {
    const policy = await this.getPolicy(userId);
    const overHostLimit = !policy.limits.canHost || policy.hostsLeftToday === 0;
    const overPlayLimit = playing && (!policy.limits.canJoin || policy.playsLeftToday === 0);
    let creditCost = 0;
    if (policy.enabled && (overHostLimit || overPlayLimit)) {
      // Spark Credits can cover the host fee and/or the play.
      const credit = await this.creditState(userId);
      creditCost = (overHostLimit ? credit.host : 0) + (overPlayLimit ? credit.join : 0);
      const canPay = credit.enabled && credit.autoUse && credit.balance >= creditCost;
      if (!canPay) {
        if (overHostLimit) {
          throw new GroupBattleDeniedError(this.denyCode(policy, 'host'), policy.reason || 'You cannot host right now.');
        }
        throw new GroupBattleDeniedError(
          'DAILY_PLAY_LIMIT',
          `${policy.joinReason || 'You have reached today’s play limit.'} You can still run a game with "Just host".`,
        );
      }
    } else if (!policy.enabled) {
      throw new GroupBattleDeniedError('DISABLED', policy.reason || 'Group battles are switched off right now.');
    }
    return { maxPlayers: policy.hostMaxPlayers, minPlayers: policy.minPlayers, isSubscribed: policy.isSubscribed, creditCost };
  }

  /** Returns the credits this player will pay when the game starts (0 = within their limits). */
  async assertCanJoin(userId: string): Promise<{ creditCost: number }> {
    const policy = await this.getPolicy(userId);
    if (!policy.canJoin) {
      throw new GroupBattleDeniedError(this.denyCode(policy, 'play'), policy.joinReason || 'You cannot join right now.');
    }
    return { creditCost: policy.joinWithCredits ? policy.joinCreditCost || 0 : 0 };
  }

  async startSession(input: {
    hostUserId: string;
    pin: string;
    noteId?: string;
    participantIds: string[];
    hostPlayed: boolean;
    questionCount: number;
    hostWasSubscribed: boolean;
  }): Promise<string | null> {
    try {
      const row = await this.prisma.groupBattleSession.create({
        data: {
          hostUserId: input.hostUserId,
          pin: input.pin,
          noteId: input.noteId || null,
          playerCount: input.participantIds.length,
          participantIds: input.participantIds,
          hostPlayed: input.hostPlayed,
          questionCount: input.questionCount,
          hostWasSubscribed: input.hostWasSubscribed,
        },
        select: { id: true },
      });
      return row.id;
    } catch (err) {
      this.logger.warn(`Could not log group battle session: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * XP by finishing position. Only players who answered at least one question earn XP,
   * so joining and idling doesn't farm points.
   */
  static xpForRank(rank: number, playerCount: number): number {
    if (playerCount < 2) return 20;
    if (rank === 1) return 80;
    if (rank === 2) return 60;
    if (rank === 3) return 45;
    return 30;
  }

  async completeSession(
    sessionId: string | null,
    rows: GroupBattleResultRow[],
  ): Promise<Record<string, number>> {
    const xpByUser: Record<string, number> = {};
    const eligible = rows.filter((r) => r.answeredCount > 0);
    for (const r of eligible) xpByUser[r.userId] = GroupBattleService.xpForRank(r.rank, rows.length);

    try {
      await Promise.all(
        eligible.map((r) =>
          this.prisma.user.update({
            where: { id: r.userId },
            data: { xpPoints: { increment: xpByUser[r.userId] } },
            select: { id: true },
          }),
        ),
      );
    } catch (err) {
      this.logger.warn(`Group battle XP award failed: ${(err as Error).message}`);
    }

    if (sessionId) {
      await this.prisma.groupBattleSession
        .update({
          where: { id: sessionId },
          data: {
            status: 'COMPLETED',
            completedAt: new Date(),
            resultsJson: rows.map((r) => ({ ...r, xp: xpByUser[r.userId] || 0 })) as any,
          },
        })
        .catch(() => undefined);
    }
    return xpByUser;
  }

  async cancelSession(sessionId: string | null) {
    if (!sessionId) return;
    await this.prisma.groupBattleSession
      .update({ where: { id: sessionId }, data: { status: 'CANCELLED', completedAt: new Date() } })
      .catch(() => undefined);
  }

  invalidateCache() {
    this.cache = null;
  }
}
