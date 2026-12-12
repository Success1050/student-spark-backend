import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { BroadcastPriority, BroadcastTargetScope, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service.js';
import { AuditLogService } from '../../audit-log/audit-log.service.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import { ANNOUNCEMENT_LINKS, cleanAnnouncementLink } from '../announcement-links.js';

/** Roles a school audience can be narrowed to. */
const SCHOOL_ROLES = ['STUDENT', 'TEACHER', 'SCHOOL_ADMIN', 'SCHOOL_FINANCE', 'PARENT'] as const;
type SchoolRole = (typeof SCHOOL_ROLES)[number];

const TERTIARY_TYPES = ['UNIVERSITY', 'POLYTECHNIC'];
const NON_TERTIARY_TYPES = ['SECONDARY', 'OTHER'];

/** Old admin-only scopes: always school admins. */
const ADMIN_SCOPES: BroadcastTargetScope[] = [
  BroadcastTargetScope.ALL_ADMINS,
  BroadcastTargetScope.TERTIARY_ADMINS,
  BroadcastTargetScope.NON_TERTIARY_ADMINS,
  BroadcastTargetScope.SPECIFIC_SCHOOLS,
];

export interface AnnouncementAudience {
  targetScope: BroadcastTargetScope;
  targetSchoolIds?: string[];
  targetRoles?: string[];
  /** Only users who joined in the last N days. */
  newWithinDays?: number | null;
}

export interface WelcomeMessageSettings {
  enabled: boolean;
  title: string;
  body: string;
  audience: 'INDEPENDENT' | 'ALL';
  channels: string[];
  /** Key from ANNOUNCEMENT_LINKS: the screen opened when the message is tapped. */
  openTarget: string;
}

const DEFAULT_WELCOME: WelcomeMessageSettings = {
  enabled: false,
  title: '🎉 Welcome to StudentSpark, {name}!',
  body: 'Your AI study companion is ready. Upload your first note, try a quiz game, and share your referral link to start earning.',
  audience: 'INDEPENDENT',
  channels: ['IN_APP', 'PUSH'],
  openTarget: 'NOTIFICATIONS',
};

const BATCH = 50;

/**
 * Super admin announcements to any audience (everyone, independents, newly joined,
 * school members by role, specific schools ...) and the automatic welcome message.
 */
@Injectable()
export class SuperAdminAnnouncementsService {
  private readonly logger = new Logger(SuperAdminAnnouncementsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly notifications: NotificationsService,
  ) {}

  private cleanRoles(roles?: string[]): SchoolRole[] {
    return (roles || [])
      .map((r) => String(r).toUpperCase())
      .filter((r): r is SchoolRole => (SCHOOL_ROLES as readonly string[]).includes(r));
  }

  /** Unique recipient user ids (+ a school id per user when known) for an audience. */
  async resolveRecipients(a: AnnouncementAudience): Promise<Map<string, string | null>> {
    const scope = a.targetScope;
    if (!scope || !(Object.values(BroadcastTargetScope) as string[]).includes(scope)) {
      throw new BadRequestException('Choose who should receive this announcement.');
    }
    let days = Number(a.newWithinDays) || 0;
    if (scope === BroadcastTargetScope.NEW_INDEPENDENTS && days <= 0) days = 7;
    days = Math.max(0, Math.min(365, days));

    const userBase: Prisma.UserWhereInput = {
      isSuspended: false,
      deletedAt: null,
      role: { not: UserRole.SUPER_ADMIN },
      ...(days > 0 ? { createdAt: { gte: new Date(Date.now() - days * 86_400_000) } } : {}),
    };
    const out = new Map<string, string | null>();

    if (scope === BroadcastTargetScope.ALL_USERS) {
      const users = await this.prisma.user.findMany({ where: userBase, select: { id: true, schoolId: true } });
      users.forEach((u) => out.set(u.id, u.schoolId));
      return out;
    }

    if (scope === BroadcastTargetScope.ALL_INDEPENDENTS || scope === BroadcastTargetScope.NEW_INDEPENDENTS) {
      const users = await this.prisma.user.findMany({
        where: { ...userBase, role: UserRole.STUDENT, schoolId: null, memberships: { none: {} } },
        select: { id: true },
      });
      users.forEach((u) => out.set(u.id, null));
      return out;
    }

    // School audiences.
    const schoolWhere: Prisma.SchoolWhereInput = { isActive: true };
    if (scope === BroadcastTargetScope.TERTIARY_ADMINS || scope === BroadcastTargetScope.TERTIARY_USERS) {
      schoolWhere.institutionType = { in: TERTIARY_TYPES as any };
    } else if (
      scope === BroadcastTargetScope.NON_TERTIARY_ADMINS ||
      scope === BroadcastTargetScope.NON_TERTIARY_USERS
    ) {
      schoolWhere.institutionType = { in: NON_TERTIARY_TYPES as any };
    } else if (scope === BroadcastTargetScope.SPECIFIC_SCHOOLS || scope === BroadcastTargetScope.SCHOOL_USERS) {
      const ids = (a.targetSchoolIds || []).filter(Boolean);
      if (!ids.length) throw new BadRequestException('Select at least one school.');
      schoolWhere.id = { in: ids };
    }

    const roles: SchoolRole[] = ADMIN_SCOPES.includes(scope) ? ['SCHOOL_ADMIN'] : this.cleanRoles(a.targetRoles);
    const allRoles = roles.length === 0;
    const memberRoles = (allRoles ? SCHOOL_ROLES : roles).filter((r) => r !== 'PARENT') as UserRole[];

    if (memberRoles.length) {
      const [memberships, directUsers] = await Promise.all([
        this.prisma.membership.findMany({
          where: { role: { in: memberRoles }, school: schoolWhere, user: userBase },
          select: { userId: true, schoolId: true },
        }),
        // Students linked by user.schoolId without a membership row.
        this.prisma.user.findMany({
          where: { ...userBase, role: { in: memberRoles }, school: schoolWhere },
          select: { id: true, schoolId: true },
        }),
      ]);
      memberships.forEach((m) => out.set(m.userId, m.schoolId));
      directUsers.forEach((u) => {
        if (!out.has(u.id)) out.set(u.id, u.schoolId);
      });
    }

    if (allRoles || roles.includes('PARENT')) {
      const links = await this.prisma.parentChildLink.findMany({
        where: {
          parent: userBase,
          student: { OR: [{ school: schoolWhere }, { memberships: { some: { school: schoolWhere } } }] },
        },
        select: { parentId: true, student: { select: { schoolId: true } } },
      });
      links.forEach((l) => {
        if (!out.has(l.parentId)) out.set(l.parentId, l.student?.schoolId ?? null);
      });
    }
    return out;
  }

  async previewAudience(a: AnnouncementAudience) {
    const recipients = await this.resolveRecipients(a);
    return { success: true, count: recipients.size };
  }

  async sendAnnouncement(
    actorId: string,
    dto: AnnouncementAudience & {
      subject: string;
      body: string;
      priority?: BroadcastPriority;
      channels?: string[];
      openTarget?: string;
    },
  ) {
    const subject = String(dto.subject || '').trim();
    const body = String(dto.body || '').trim();
    if (!subject || !body) throw new BadRequestException('Title and message are required.');
    const channels = (dto.channels || []).filter((c) => ['IN_APP', 'PUSH', 'EMAIL'].includes(c));
    if (!channels.length) throw new BadRequestException('Pick at least one way to send it.');

    const recipients = await this.resolveRecipients(dto);
    const roles = ADMIN_SCOPES.includes(dto.targetScope) ? ['SCHOOL_ADMIN'] : this.cleanRoles(dto.targetRoles);
    const days =
      dto.targetScope === BroadcastTargetScope.NEW_INDEPENDENTS
        ? Math.max(1, Number(dto.newWithinDays) || 7)
        : Number(dto.newWithinDays) > 0
          ? Number(dto.newWithinDays)
          : null;

    const broadcast = await this.prisma.superAdminBroadcast.create({
      data: {
        senderId: actorId,
        subject,
        body,
        priority: dto.priority || BroadcastPriority.NORMAL,
        targetScope: dto.targetScope,
        targetSchoolIds: dto.targetSchoolIds || [],
        targetRoles: roles,
        newWithinDays: days,
        recipientCount: recipients.size,
        deliveredChannels: channels,
        openTarget: cleanAnnouncementLink(
          dto.openTarget,
          ADMIN_SCOPES.includes(dto.targetScope) ? 'ADMIN_PORTAL' : 'NOTIFICATIONS',
        ),
      },
    });

    const prefix =
      broadcast.priority === 'URGENT' ? '🚨 ' : broadcast.priority === 'IMPORTANT' ? '📢 ' : '';
    const adminOnly = ADMIN_SCOPES.includes(dto.targetScope);
    const deepLink = ANNOUNCEMENT_LINKS[broadcast.openTarget || 'NOTIFICATIONS'];

    // Send in the background, in small batches, so large audiences don't overload the server.
    void (async () => {
      const entries = Array.from(recipients.entries());
      for (let i = 0; i < entries.length; i += BATCH) {
        await Promise.allSettled(
          entries.slice(i, i + BATCH).map(([userId, schoolId]) =>
            this.notifications.dispatchNotification({
              userId,
              schoolId,
              title: `${prefix}${subject}`,
              body,
              category: adminOnly ? 'SCHOOL' : 'SYSTEM',
              deepLink,
              channels: {
                inApp: channels.includes('IN_APP'),
                push: channels.includes('PUSH'),
                email: channels.includes('EMAIL'),
              },
              emailSubject: `StudentSpark: ${subject}`,
            }),
          ),
        );
      }
      this.logger.log(`Announcement ${broadcast.id} sent to ${entries.length} user(s).`);
    })().catch((err) => this.logger.error(`Announcement ${broadcast.id} failed: ${err?.message}`));

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_ANNOUNCEMENT',
      entityType: 'SuperAdminBroadcast',
      entityId: broadcast.id,
      metadata: { targetScope: dto.targetScope, targetRoles: roles, newWithinDays: days, recipientCount: recipients.size },
    });

    return {
      success: true,
      broadcast,
      message: `Sending to ${recipients.size} user${recipients.size === 1 ? '' : 's'}.`,
    };
  }

  // ---------------------------------------------------------------------------
  // Automatic welcome message
  // ---------------------------------------------------------------------------

  async getWelcomeMessage(): Promise<WelcomeMessageSettings> {
    const cfg = await this.prisma.platformConfig
      .findUnique({
        where: { key: 'GLOBAL' },
        select: {
          welcomeMessageEnabled: true,
          welcomeMessageTitle: true,
          welcomeMessageBody: true,
          welcomeMessageAudience: true,
          welcomeMessageChannels: true,
          welcomeMessageOpenTarget: true,
        },
      })
      .catch(() => null);
    if (!cfg) return { ...DEFAULT_WELCOME };
    return {
      enabled: Boolean(cfg.welcomeMessageEnabled),
      title: cfg.welcomeMessageTitle || DEFAULT_WELCOME.title,
      body: cfg.welcomeMessageBody || DEFAULT_WELCOME.body,
      audience: cfg.welcomeMessageAudience === 'ALL' ? 'ALL' : 'INDEPENDENT',
      channels: cfg.welcomeMessageChannels?.length ? cfg.welcomeMessageChannels : DEFAULT_WELCOME.channels,
      openTarget: cleanAnnouncementLink(cfg.welcomeMessageOpenTarget, DEFAULT_WELCOME.openTarget),
    };
  }

  async updateWelcomeMessage(actorId: string, dto: Partial<WelcomeMessageSettings>) {
    const current = await this.getWelcomeMessage();
    const next: WelcomeMessageSettings = {
      enabled: dto.enabled ?? current.enabled,
      title: String(dto.title ?? current.title).trim().slice(0, 150),
      body: String(dto.body ?? current.body).trim().slice(0, 4000),
      audience: dto.audience === 'ALL' ? 'ALL' : dto.audience === 'INDEPENDENT' ? 'INDEPENDENT' : current.audience,
      channels: (dto.channels ?? current.channels).filter((c) => ['IN_APP', 'PUSH', 'EMAIL'].includes(c)),
      openTarget: cleanAnnouncementLink(dto.openTarget, current.openTarget),
    };
    if (next.enabled && (!next.title || !next.body)) {
      throw new BadRequestException('Add a title and a message before turning the welcome message on.');
    }
    if (next.enabled && !next.channels.length) {
      throw new BadRequestException('Pick at least one way to send the welcome message.');
    }
    const data = {
      welcomeMessageEnabled: next.enabled,
      welcomeMessageTitle: next.title,
      welcomeMessageBody: next.body,
      welcomeMessageAudience: next.audience,
      welcomeMessageChannels: next.channels,
      welcomeMessageOpenTarget: next.openTarget,
    };
    await this.prisma.platformConfig.upsert({
      where: { key: 'GLOBAL' },
      update: data,
      create: { key: 'GLOBAL', ...data },
    });
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_WELCOME_MESSAGE_UPDATED',
      entityType: 'PlatformConfig',
      entityId: 'GLOBAL',
      metadata: { enabled: next.enabled, audience: next.audience },
    });
    return { success: true, settings: next };
  }
}
