import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import { StudyStatsService } from './study-stats.service.js';
import { FeatureGatesService } from '../../credits/feature-gates.service.js';

export const MAX_PARTNERS = 10;
/** Pending invites a student can have out at once. */
const MAX_PENDING_SENT = 10;

const userSelect = { id: true, fullName: true, username: true, avatarUrl: true } as const;
type PublicUser = { id: string; fullName: string | null; username: string | null; avatarUrl: string | null };

const publicUser = (u: PublicUser) => ({
  id: u.id,
  name: u.fullName || (u.username ? `@${u.username}` : 'Student'),
  username: u.username,
  avatarUrl: u.avatarUrl,
});

@Injectable()
export class PartnersService {
  private readonly logger = new Logger(PartnersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly stats: StudyStatsService,
    private readonly gates: FeatureGatesService,
  ) {}

  private acceptedCount(userId: string) {
    return this.prisma.studyPartner.count({
      where: { status: 'ACCEPTED', OR: [{ fromUserId: userId }, { toUserId: userId }] },
    });
  }

  private async findTarget(body: { email?: unknown; loginId?: unknown; username?: unknown; identifier?: unknown }) {
    const raw = (v: unknown) => String(v ?? '').trim().slice(0, 120);
    const email = raw(body?.email);
    const loginId = raw(body?.loginId);
    const username = raw(body?.username).replace(/^@/, '');
    const any = raw(body?.identifier);
    const where = [] as Record<string, unknown>[];
    if (email) where.push({ email: { equals: email, mode: 'insensitive' } });
    if (loginId) where.push({ loginId: { equals: loginId, mode: 'insensitive' } });
    if (username) where.push({ username: { equals: username, mode: 'insensitive' } });
    if (any) {
      if (any.includes('@') && !any.startsWith('@')) where.push({ email: { equals: any, mode: 'insensitive' } });
      else {
        where.push({ loginId: { equals: any, mode: 'insensitive' } });
        where.push({ username: { equals: any.replace(/^@/, ''), mode: 'insensitive' } });
      }
    }
    if (!where.length) throw new BadRequestException('Enter your friend\'s email, login ID or username.');
    for (const w of where) {
      const matches = await this.prisma.user.findMany({
        where: { ...w, isSuspended: false },
        select: { ...userSelect, role: true },
        take: 2,
      });
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) throw new BadRequestException('More than one account matches. Please use their email instead.');
    }
    return null;
  }

  async invite(userId: string, body: { email?: unknown; loginId?: unknown; username?: unknown; identifier?: unknown }) {
    const target = await this.findTarget(body);
    if (!target) throw new NotFoundException('We couldn\'t find a student with those details.');
    if (target.id === userId) throw new BadRequestException('You can\'t invite yourself.');
    if (target.role !== 'STUDENT') throw new BadRequestException('Study partners must be student accounts.');

    const existing = await this.prisma.studyPartner.findMany({
      where: {
        OR: [
          { fromUserId: userId, toUserId: target.id },
          { fromUserId: target.id, toUserId: userId },
        ],
      },
    });
    if (existing.some((p) => p.status === 'ACCEPTED')) throw new BadRequestException('You are already study partners.');
    const theirInvite = existing.find((p) => p.fromUserId === target.id);
    if (theirInvite) {
      // They already invited me: inviting back means yes.
      return this.accept(userId, theirInvite.id);
    }
    const mine = existing.find((p) => p.fromUserId === userId);
    if (mine) return { success: true, alreadyInvited: true, partnerId: mine.id, message: 'Invite already sent. Waiting for them to accept.' };

    const [accepted, pendingSent] = await Promise.all([
      this.acceptedCount(userId),
      this.prisma.studyPartner.count({ where: { fromUserId: userId, status: 'PENDING' } }),
    ]);
    if (accepted >= MAX_PARTNERS) throw new BadRequestException(`You can have up to ${MAX_PARTNERS} study partners.`);
    if (pendingSent >= MAX_PENDING_SENT) throw new BadRequestException('You have too many invites waiting. Cancel some first.');

    // Super admin rule: free invites per day, then credits or a plan.
    const gate = await this.gates.consume(userId, 'partner_invite');
    const row = await this.prisma.studyPartner
      .create({ data: { fromUserId: userId, toUserId: target.id, status: 'PENDING' } })
      .catch(async (err) => {
        await this.gates.rollback(gate.usageId);
        throw err;
      });
    const me = await this.prisma.user.findUnique({ where: { id: userId }, select: userSelect });
    void this.notifications
      .dispatchNotification({
        userId: target.id,
        title: '🤝 Study partner invite',
        body: `${me ? publicUser(me).name : 'A student'} wants to be your study partner. You'll see each other's weekly focus time, drills and readiness (never notes or answers).`,
        category: 'STUDY',
        deepLink: '/study-partners',
        channels: { inApp: true, push: true, email: false },
      })
      .catch((e: unknown) => this.logger.warn(`Partner invite notify failed: ${String((e as Error)?.message || e)}`));
    return { success: true, partnerId: row.id, message: `Invite sent to ${publicUser(target).name}.` };
  }

  async accept(userId: string, id: string) {
    const row = await this.prisma.studyPartner.findUnique({ where: { id } });
    if (!row || (row.toUserId !== userId && row.fromUserId !== userId)) throw new NotFoundException('Invite not found');
    if (row.status === 'ACCEPTED') return { success: true, partnerId: row.id, message: 'You are already study partners.' };
    if (row.toUserId !== userId) throw new ForbiddenException('Only the invited student can accept.');
    const [mine, theirs] = await Promise.all([this.acceptedCount(userId), this.acceptedCount(row.fromUserId)]);
    if (mine >= MAX_PARTNERS) throw new BadRequestException(`You can have up to ${MAX_PARTNERS} study partners. Remove one first.`);
    if (theirs >= MAX_PARTNERS) throw new BadRequestException('They already have the maximum number of study partners.');
    await this.prisma.studyPartner.update({ where: { id }, data: { status: 'ACCEPTED' } });
    const me = await this.prisma.user.findUnique({ where: { id: userId }, select: userSelect });
    void this.notifications
      .dispatchNotification({
        userId: row.fromUserId,
        title: '🤝 New study partner',
        body: `${me ? publicUser(me).name : 'Your friend'} accepted your study partner invite. See how your weeks compare!`,
        category: 'STUDY',
        deepLink: '/study-partners',
        channels: { inApp: true, push: true, email: false },
      })
      .catch((e: unknown) => this.logger.warn(`Partner accept notify failed: ${String((e as Error)?.message || e)}`));
    return { success: true, partnerId: id, message: 'You are now study partners.' };
  }

  /** Decline, cancel or remove (either side). */
  async remove(userId: string, id: string) {
    const row = await this.prisma.studyPartner.findFirst({
      where: { id, OR: [{ fromUserId: userId }, { toUserId: userId }] },
    });
    if (!row) throw new NotFoundException('Partner not found');
    await this.prisma.studyPartner.deleteMany({ where: { id } });
    return { success: true, ended: row.status === 'ACCEPTED' };
  }

  async list(userId: string) {
    const rows = await this.prisma.studyPartner.findMany({
      where: { OR: [{ fromUserId: userId }, { toUserId: userId }] },
      include: { fromUser: { select: userSelect }, toUser: { select: userSelect } },
      orderBy: { updatedAt: 'desc' },
    });
    const accepted = rows.filter((r) => r.status === 'ACCEPTED').slice(0, MAX_PARTNERS);
    const incoming = rows.filter((r) => r.status === 'PENDING' && r.toUserId === userId);
    const outgoing = rows.filter((r) => r.status === 'PENDING' && r.fromUserId === userId);

    // Stats only for me + accepted partners. Pending invites never see numbers.
    const partnerIds = accepted.map((r) => (r.fromUserId === userId ? r.toUserId : r.fromUserId));
    const aggregates = await this.stats.weeklyAggregates([userId, ...partnerIds]);
    const { weekStart } = this.stats.thisWeek();

    return {
      success: true,
      weekStart,
      maxPartners: MAX_PARTNERS,
      me: aggregates.get(userId) || null,
      partners: accepted.map((r) => {
        const other = r.fromUserId === userId ? r.toUser : r.fromUser;
        return { partnerId: r.id, since: r.updatedAt, user: publicUser(other), week: aggregates.get(other.id) || null };
      }),
      incoming: incoming.map((r) => ({ partnerId: r.id, createdAt: r.createdAt, user: publicUser(r.fromUser) })),
      outgoing: outgoing.map((r) => ({ partnerId: r.id, createdAt: r.createdAt, user: publicUser(r.toUser) })),
    };
  }
}
