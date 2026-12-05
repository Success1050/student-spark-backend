import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, SupportTicketChannel, SupportTicketStatus } from '@prisma/client';
import { randomInt } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { EmailNotificationProvider } from '../notifications/providers/email-notification.provider.js';
import { StorageService } from '../storage/storage.service.js';
import { isDeliverableEmail } from '../../common/utils/credentials.util.js';
import { findAdminMembership } from '../../common/guards/admin-permission.guard.js';
import { readSupportContact } from './support-contact.util.js';

/** Who is calling, from the verified token (role / active school / membership). */
export interface SupportRequestContext {
  role?: string | null;
  schoolId?: string | null;
  membershipId?: string | null;
}

export interface CreateTicketInput {
  title?: unknown;
  description?: unknown;
  imageUrls?: unknown;
}

export interface TicketListQuery {
  status?: string;
  search?: string;
  page?: string | number;
  limit?: string | number;
}

const STATUSES: SupportTicketStatus[] = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];
const MAX_IMAGES = 5;
const REF_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const STATUS_LABELS: Record<SupportTicketStatus, string> = {
  OPEN: 'Open',
  IN_PROGRESS: 'In progress',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};

const ROLE_LABELS: Record<string, string> = {
  STUDENT: 'Student',
  TEACHER: 'Teacher',
  SCHOOL_ADMIN: 'School admin',
  SCHOOL_FINANCE: 'Finance staff',
  PARENT: 'Parent',
  SUPER_ADMIN: 'Super admin',
};

function escapeHtml(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ticketListSelect = {
  id: true,
  reference: true,
  channel: true,
  status: true,
  title: true,
  description: true,
  imageUrls: true,
  creatorRole: true,
  schoolId: true,
  resolvedAt: true,
  createdAt: true,
  updatedAt: true,
  createdBy: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
  school: { select: { id: true, name: true } },
  _count: { select: { messages: true } },
} satisfies Prisma.SupportTicketSelect;

@Injectable()
export class SupportService {
  private readonly logger = new Logger(SupportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly emailProvider: EmailNotificationProvider,
    private readonly storage: StorageService,
  ) {}

  // ---------------------------------------------------------------------------
  // Who handles a user's tickets
  // ---------------------------------------------------------------------------

  /**
   * Works out the caller's role, school and which channel their tickets go to.
   * School admins and people with no school -> PLATFORM; everyone else in a school -> SCHOOL.
   */
  async resolveRequester(userId: string, ctx: SupportRequestContext = {}) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        schoolId: true,
        memberships: {
          orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
          select: { id: true, schoolId: true, role: true, status: true },
        },
        parentLinks: { take: 1, orderBy: { createdAt: 'asc' }, select: { schoolId: true } },
      },
    });
    if (!user) throw new NotFoundException('Account not found. Please sign in again.');

    const tokenMembership =
      (ctx.membershipId && user.memberships.find((m) => m.id === ctx.membershipId)) ||
      (ctx.schoolId && user.memberships.find((m) => m.schoolId === ctx.schoolId)) ||
      null;
    const membership = tokenMembership || user.memberships.find((m) => m.status !== 'SUSPENDED') || user.memberships[0] || null;
    const role = String(ctx.role || membership?.role || user.role || 'STUDENT').toUpperCase();

    let schoolId: string | null = membership?.schoolId || user.schoolId || null;
    if (!schoolId && role === 'PARENT') schoolId = user.parentLinks[0]?.schoolId || null;

    const channel: SupportTicketChannel =
      role === 'SCHOOL_ADMIN' || role === 'SUPER_ADMIN' || !schoolId ? 'PLATFORM' : 'SCHOOL';

    const school = schoolId
      ? await this.prisma.school.findUnique({
          where: { id: schoolId },
          select: { id: true, name: true, contactEmail: true, contactPhone: true, logoUrl: true },
        })
      : null;

    return { user, role, schoolId: school?.id ?? null, school, channel };
  }

  /** Contact to show in the apps. School users see their school, not the StudentSpark contact. */
  async getContactFor(userId: string | null, ctx: SupportRequestContext = {}) {
    if (!userId) {
      return { success: true, channel: 'PLATFORM' as const, platform: await readSupportContact(this.prisma), school: null };
    }
    const req = await this.resolveRequester(userId, ctx);
    if (req.channel === 'SCHOOL') {
      return {
        success: true,
        channel: req.channel,
        platform: null,
        school: req.school
          ? {
              id: req.school.id,
              name: req.school.name,
              email: req.school.contactEmail || null,
              phone: req.school.contactPhone || null,
              logoUrl: req.school.logoUrl || null,
            }
          : null,
        message: 'Your school handles your help requests. Send a ticket and your school admin will reply.',
      };
    }
    return {
      success: true,
      channel: req.channel,
      platform: await readSupportContact(this.prisma),
      school: null,
    };
  }

  // ---------------------------------------------------------------------------
  // Uploads
  // ---------------------------------------------------------------------------

  async uploadScreenshot(
    userId: string,
    file: { buffer?: Buffer; mimetype?: string; size?: number; originalname?: string } | undefined,
  ) {
    const url = await this.storage.uploadProfileImage(file, 'support-screenshots', `sup_${userId.slice(0, 12)}`);
    return { success: true, url };
  }

  // ---------------------------------------------------------------------------
  // User side
  // ---------------------------------------------------------------------------

  async createTicket(userId: string, ctx: SupportRequestContext, input: CreateTicketInput) {
    const title = this.cleanText(input.title, 'Title', 3, 150);
    const description = this.cleanText(input.description, 'Description', 10, 5000);
    const imageUrls = this.cleanImageUrls(input.imageUrls);
    const req = await this.resolveRequester(userId, ctx);

    let ticket: { id: string; reference: string } | null = null;
    for (let attempt = 0; attempt < 6 && !ticket; attempt++) {
      try {
        ticket = await this.prisma.supportTicket.create({
          data: {
            reference: this.generateReference(),
            channel: req.channel,
            title,
            description,
            imageUrls,
            createdById: userId,
            schoolId: req.schoolId,
            creatorRole: req.role,
          },
          select: { id: true, reference: true },
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') continue;
        throw e;
      }
    }
    if (!ticket) throw new BadRequestException('Could not create the ticket. Please try again.');

    const full = await this.loadTicket(ticket.id);
    if (req.channel === 'PLATFORM') {
      void this.emailSupportNewTicket(full);
    } else if (req.schoolId) {
      void this.notifySchoolAdmins(req.schoolId, {
        title: 'New support ticket',
        body: `${full.createdBy.fullName || 'Someone'}: ${title}`,
        ticketId: full.id,
      });
    }

    return {
      success: true,
      ticket: this.formatTicket(full, 'user'),
      message:
        req.channel === 'SCHOOL'
          ? `Ticket ${full.reference} sent to your school.`
          : `Ticket ${full.reference} sent to StudentSpark support.`,
    };
  }

  async listMyTickets(userId: string, query: TicketListQuery = {}) {
    const where: Prisma.SupportTicketWhereInput = { createdById: userId };
    const status = this.parseStatus(query.status);
    if (status) where.status = status;
    const tickets = await this.prisma.supportTicket.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      take: 100,
      select: ticketListSelect,
    });
    return { success: true, tickets: tickets.map((t) => this.formatTicket(t, 'user')) };
  }

  async getMyTicket(userId: string, ticketId: string) {
    const ticket = await this.loadTicket(ticketId);
    if (ticket.createdById !== userId) throw new NotFoundException('Ticket not found');
    return { success: true, ticket: this.formatTicket(ticket, 'user', true) };
  }

  async addMyMessage(userId: string, ticketId: string, input: { body?: unknown; imageUrls?: unknown }) {
    const ticket = await this.loadTicket(ticketId);
    if (ticket.createdById !== userId) throw new NotFoundException('Ticket not found');
    if (ticket.status === 'CLOSED') {
      throw new BadRequestException('This ticket is closed. Open a new ticket if you still need help.');
    }
    const body = this.cleanText(input.body, 'Message', 1, 5000);
    const imageUrls = this.cleanImageUrls(input.imageUrls);

    await this.prisma.$transaction([
      this.prisma.supportTicketMessage.create({
        data: { ticketId, authorId: userId, isStaffReply: false, body, imageUrls },
      }),
      this.prisma.supportTicket.update({
        where: { id: ticketId },
        // A reply on a resolved ticket opens it again.
        data: ticket.status === 'RESOLVED' ? { status: 'OPEN', resolvedAt: null } : { updatedAt: new Date() },
      }),
    ]);

    const fresh = await this.loadTicket(ticketId);
    if (fresh.channel === 'PLATFORM') {
      void this.emailSupportUserReply(fresh, body, imageUrls);
    } else if (fresh.schoolId) {
      void this.notifySchoolAdmins(fresh.schoolId, {
        title: `New reply on ${fresh.reference}`,
        body: `${fresh.createdBy.fullName || 'User'}: ${body.slice(0, 120)}`,
        ticketId: fresh.id,
      });
    }
    return { success: true, ticket: this.formatTicket(fresh, 'user', true) };
  }

  async closeMyTicket(userId: string, ticketId: string) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
      select: { id: true, createdById: true, status: true },
    });
    if (!ticket || ticket.createdById !== userId) throw new NotFoundException('Ticket not found');
    if (ticket.status !== 'CLOSED') {
      await this.prisma.supportTicket.update({
        where: { id: ticketId },
        data: { status: 'CLOSED', resolvedAt: new Date() },
      });
    }
    const fresh = await this.loadTicket(ticketId);
    return { success: true, ticket: this.formatTicket(fresh, 'user', true), message: 'Ticket closed.' };
  }

  // ---------------------------------------------------------------------------
  // School admin side (SCHOOL tickets of the admin's school)
  // ---------------------------------------------------------------------------

  /** The school a SCHOOL_ADMIN is acting for. */
  async resolveAdminSchool(userId: string, ctx: SupportRequestContext) {
    if (String(ctx.role || '').toUpperCase() !== 'SCHOOL_ADMIN') {
      throw new ForbiddenException('Only school admins can see school tickets.');
    }
    const membership = await findAdminMembership(
      this.prisma,
      userId,
      ctx.membershipId || undefined,
      ctx.schoolId || undefined,
    );
    if (!membership) throw new ForbiddenException('You are not an admin of this school.');
    return membership.schoolId;
  }

  async listSchoolTickets(userId: string, ctx: SupportRequestContext, query: TicketListQuery = {}) {
    const schoolId = await this.resolveAdminSchool(userId, ctx);
    return this.listStaffTickets({ channel: 'SCHOOL', schoolId }, query, 'school');
  }

  async getSchoolTicket(userId: string, ctx: SupportRequestContext, ticketId: string) {
    const schoolId = await this.resolveAdminSchool(userId, ctx);
    const ticket = await this.loadTicket(ticketId);
    this.assertSchoolTicket(ticket, schoolId);
    return { success: true, ticket: this.formatTicket(ticket, 'school', true) };
  }

  async replySchoolTicket(
    userId: string,
    ctx: SupportRequestContext,
    ticketId: string,
    input: { body?: unknown; imageUrls?: unknown },
  ) {
    const schoolId = await this.resolveAdminSchool(userId, ctx);
    const ticket = await this.loadTicket(ticketId);
    this.assertSchoolTicket(ticket, schoolId);
    const fresh = await this.addStaffReply(ticket, userId, input);
    void this.notifyCreator(fresh, {
      title: `Your school replied (${fresh.reference})`,
      body: this.lastStaffBody(fresh),
    });
    return { success: true, ticket: this.formatTicket(fresh, 'school', true) };
  }

  async setSchoolTicketStatus(userId: string, ctx: SupportRequestContext, ticketId: string, status: unknown) {
    const schoolId = await this.resolveAdminSchool(userId, ctx);
    const ticket = await this.loadTicket(ticketId);
    this.assertSchoolTicket(ticket, schoolId);
    const fresh = await this.changeStatus(ticket, status);
    return { success: true, ticket: this.formatTicket(fresh, 'school', true) };
  }

  // ---------------------------------------------------------------------------
  // Super admin side (PLATFORM tickets)
  // ---------------------------------------------------------------------------

  async listPlatformTickets(query: TicketListQuery = {}) {
    return this.listStaffTickets({ channel: 'PLATFORM' }, query, 'platform');
  }

  async getPlatformTicket(ticketId: string) {
    const ticket = await this.loadTicket(ticketId);
    if (ticket.channel !== 'PLATFORM') throw new NotFoundException('Ticket not found');
    return { success: true, ticket: this.formatTicket(ticket, 'platform', true) };
  }

  async replyPlatformTicket(actorId: string, ticketId: string, input: { body?: unknown; imageUrls?: unknown }) {
    const ticket = await this.loadTicket(ticketId);
    if (ticket.channel !== 'PLATFORM') throw new NotFoundException('Ticket not found');
    const fresh = await this.addStaffReply(ticket, actorId, input);
    void this.notifyCreator(fresh, {
      title: `StudentSpark support replied (${fresh.reference})`,
      body: this.lastStaffBody(fresh),
    });
    void this.emailCreatorStaffReply(fresh, this.lastStaffBody(fresh, 5000));
    return { success: true, ticket: this.formatTicket(fresh, 'platform', true) };
  }

  async setPlatformTicketStatus(ticketId: string, status: unknown) {
    const ticket = await this.loadTicket(ticketId);
    if (ticket.channel !== 'PLATFORM') throw new NotFoundException('Ticket not found');
    const fresh = await this.changeStatus(ticket, status);
    return { success: true, ticket: this.formatTicket(fresh, 'platform', true) };
  }

  // ---------------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------------

  private async listStaffTickets(
    scope: { channel: SupportTicketChannel; schoolId?: string },
    query: TicketListQuery,
    view: 'school' | 'platform',
  ) {
    const base: Prisma.SupportTicketWhereInput = { channel: scope.channel };
    if (scope.schoolId) base.schoolId = scope.schoolId;
    const where: Prisma.SupportTicketWhereInput = { ...base };
    const status = this.parseStatus(query.status);
    if (status) where.status = status;
    const search = String(query.search || '').trim().slice(0, 100);
    if (search) {
      where.OR = [
        { reference: { contains: search, mode: 'insensitive' } },
        { title: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
        { createdBy: { fullName: { contains: search, mode: 'insensitive' } } },
        { createdBy: { email: { contains: search, mode: 'insensitive' } } },
        ...(view === 'platform' ? [{ school: { name: { contains: search, mode: 'insensitive' as const } } }] : []),
      ];
    }
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 30));
    const page = Math.max(1, Number(query.page) || 1);
    const [tickets, total, grouped] = await Promise.all([
      this.prisma.supportTicket.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: ticketListSelect,
      }),
      this.prisma.supportTicket.count({ where }),
      this.prisma.supportTicket.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
    ]);
    const counts: Record<SupportTicketStatus, number> = { OPEN: 0, IN_PROGRESS: 0, RESOLVED: 0, CLOSED: 0 };
    for (const g of grouped) counts[g.status] = g._count._all;
    return {
      success: true,
      tickets: tickets.map((t) => this.formatTicket(t, view)),
      total,
      page,
      limit,
      counts,
    };
  }

  private async addStaffReply(
    ticket: Awaited<ReturnType<SupportService['loadTicket']>>,
    authorId: string,
    input: { body?: unknown; imageUrls?: unknown },
  ) {
    const body = this.cleanText(input.body, 'Reply', 1, 5000);
    const imageUrls = this.cleanImageUrls(input.imageUrls);
    await this.prisma.$transaction([
      this.prisma.supportTicketMessage.create({
        data: { ticketId: ticket.id, authorId, isStaffReply: true, body, imageUrls },
      }),
      this.prisma.supportTicket.update({
        where: { id: ticket.id },
        data: ticket.status === 'OPEN' ? { status: 'IN_PROGRESS' } : { updatedAt: new Date() },
      }),
    ]);
    return this.loadTicket(ticket.id);
  }

  private async changeStatus(ticket: Awaited<ReturnType<SupportService['loadTicket']>>, rawStatus: unknown) {
    const status = this.parseStatus(rawStatus);
    if (!status) throw new BadRequestException('Status must be OPEN, IN_PROGRESS, RESOLVED or CLOSED.');
    if (status === ticket.status) return ticket;
    await this.prisma.supportTicket.update({
      where: { id: ticket.id },
      data: {
        status,
        resolvedAt: status === 'RESOLVED' || status === 'CLOSED' ? new Date() : null,
      },
    });
    const fresh = await this.loadTicket(ticket.id);
    void this.notifyCreator(fresh, {
      title: `Ticket ${fresh.reference}: ${STATUS_LABELS[status]}`,
      body: `"${fresh.title}" is now ${STATUS_LABELS[status].toLowerCase()}.`,
    });
    return fresh;
  }

  private async loadTicket(ticketId: string) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: String(ticketId || '') },
      include: {
        createdBy: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
        school: { select: { id: true, name: true } },
        messages: {
          orderBy: { createdAt: 'asc' },
          include: { author: { select: { id: true, fullName: true, avatarUrl: true } } },
        },
        _count: { select: { messages: true } },
      },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    return ticket;
  }

  private assertSchoolTicket(ticket: { channel: SupportTicketChannel; schoolId: string | null }, schoolId: string) {
    if (ticket.channel !== 'SCHOOL' || ticket.schoolId !== schoolId) {
      throw new NotFoundException('Ticket not found');
    }
  }

  private formatTicket(
    t: {
      id: string;
      reference: string;
      channel: SupportTicketChannel;
      status: SupportTicketStatus;
      title: string;
      description: string;
      imageUrls: string[];
      creatorRole: string;
      schoolId: string | null;
      resolvedAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
      createdBy: { id: string; fullName: string | null; email: string; avatarUrl: string | null };
      school: { id: string; name: string } | null;
      _count?: { messages: number };
      messages?: Array<{
        id: string;
        authorId: string;
        isStaffReply: boolean;
        body: string;
        imageUrls: string[];
        createdAt: Date;
        author: { id: string; fullName: string | null; avatarUrl: string | null };
      }>;
    },
    view: 'user' | 'school' | 'platform',
    withMessages = false,
  ) {
    const staffName =
      t.channel === 'PLATFORM' ? 'StudentSpark Support' : `${t.school?.name || 'School'} admin`;
    return {
      id: t.id,
      reference: t.reference,
      channel: t.channel,
      status: t.status,
      statusLabel: STATUS_LABELS[t.status],
      title: t.title,
      description: t.description,
      imageUrls: t.imageUrls,
      creatorRole: t.creatorRole,
      creatorRoleLabel: ROLE_LABELS[t.creatorRole] || t.creatorRole,
      handledBy: t.channel === 'PLATFORM' ? 'StudentSpark' : t.school?.name || 'Your school',
      school: t.school,
      createdBy:
        view === 'user'
          ? { id: t.createdBy.id, fullName: t.createdBy.fullName }
          : {
              id: t.createdBy.id,
              fullName: t.createdBy.fullName,
              email: t.createdBy.email,
              avatarUrl: t.createdBy.avatarUrl,
            },
      messageCount: t._count?.messages ?? t.messages?.length ?? 0,
      resolvedAt: t.resolvedAt,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      ...(withMessages && t.messages
        ? {
            messages: t.messages.map((m) => ({
              id: m.id,
              isStaffReply: m.isStaffReply,
              isMine: view === 'user' ? !m.isStaffReply : m.isStaffReply,
              authorName:
                view === 'user' && m.isStaffReply ? staffName : m.author.fullName || (m.isStaffReply ? staffName : 'User'),
              authorAvatarUrl: view === 'user' && m.isStaffReply ? null : m.author.avatarUrl,
              body: m.body,
              imageUrls: m.imageUrls,
              createdAt: m.createdAt,
            })),
          }
        : {}),
    };
  }

  private lastStaffBody(t: { messages: Array<{ isStaffReply: boolean; body: string }> }, max = 160) {
    const last = [...t.messages].reverse().find((m) => m.isStaffReply);
    return (last?.body || '').slice(0, max);
  }

  private parseStatus(raw: unknown): SupportTicketStatus | null {
    const s = String(raw || '').trim().toUpperCase();
    return (STATUSES as string[]).includes(s) ? (s as SupportTicketStatus) : null;
  }

  private cleanText(raw: unknown, label: string, min: number, max: number) {
    const v = typeof raw === 'string' ? raw.trim() : '';
    if (v.length < min) {
      throw new BadRequestException(min <= 1 ? `${label} is required.` : `${label} must be at least ${min} characters.`);
    }
    if (v.length > max) throw new BadRequestException(`${label} must be ${max} characters or less.`);
    return v;
  }

  /** Only https links to our own image storage, max 5. */
  private cleanImageUrls(raw: unknown): string[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new BadRequestException('imageUrls must be a list.');
    const urls = [...new Set(raw.map((u) => String(u || '').trim()).filter(Boolean))];
    if (urls.length > MAX_IMAGES) throw new BadRequestException(`You can add up to ${MAX_IMAGES} screenshots.`);
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    for (const u of urls) {
      let parsed: URL;
      try {
        parsed = new URL(u);
      } catch {
        throw new BadRequestException('One of the screenshots has a bad link. Upload it again.');
      }
      const ok =
        parsed.protocol === 'https:' &&
        parsed.hostname === 'res.cloudinary.com' &&
        (!cloud || parsed.pathname.startsWith(`/${cloud}/image/`));
      if (!ok) throw new BadRequestException('Screenshots must be uploaded through the app.');
    }
    return urls;
  }

  private generateReference() {
    let out = '';
    for (let i = 0; i < 5; i++) out += REF_CHARS[randomInt(REF_CHARS.length)];
    return `SUP-${out}`;
  }

  // ---------------------------------------------------------------------------
  // Notifications & email
  // ---------------------------------------------------------------------------

  /** In-app + push to school admins who can see support tickets. */
  async notifySchoolAdmins(schoolId: string, msg: { title: string; body: string; ticketId: string }) {
    try {
      const admins = await this.prisma.membership.findMany({
        where: { schoolId, role: 'SCHOOL_ADMIN', status: { not: 'SUSPENDED' } },
        select: { userId: true, isRestrictedAdmin: true, adminPermissions: true },
      });
      const targets = admins.filter((a) => !a.isRestrictedAdmin || a.adminPermissions.includes('SUPPORT_TICKETS'));
      await Promise.all(
        targets.map((a) =>
          this.notifications.dispatchNotification({
            userId: a.userId,
            schoolId,
            title: msg.title,
            body: msg.body,
            category: 'SCHOOL',
            deepLink: `/schoolAdmin/supportTickets?ticket=${msg.ticketId}`,
            dataJson: { type: 'SUPPORT_TICKET', ticketId: msg.ticketId },
          }),
        ),
      );
    } catch (e) {
      this.logger.warn(`notifySchoolAdmins failed: ${String(e)}`);
    }
  }

  private async notifyCreator(
    t: { id: string; createdById: string; schoolId: string | null; reference: string },
    msg: { title: string; body: string },
  ) {
    try {
      await this.notifications.dispatchNotification({
        userId: t.createdById,
        schoolId: t.schoolId,
        title: msg.title,
        body: msg.body || 'Open the ticket to see the update.',
        category: 'SYSTEM',
        deepLink: `/support?ticket=${t.id}`,
        dataJson: { type: 'SUPPORT_TICKET', ticketId: t.id, reference: t.reference },
      });
    } catch (e) {
      this.logger.warn(`notifyCreator failed: ${String(e)}`);
    }
  }

  private imagesHtml(urls: string[]) {
    if (!urls.length) return '<p style="color:#64748b;margin:0;">No screenshots.</p>';
    return urls
      .map(
        (u, i) =>
          `<div style="margin:8px 0;"><a href="${escapeHtml(u)}">Screenshot ${i + 1}</a><br/>` +
          `<img src="${escapeHtml(u)}" alt="Screenshot ${i + 1}" style="max-width:100%;border:1px solid #e2e8f0;border-radius:8px;margin-top:4px;"/></div>`,
      )
      .join('');
  }

  private wrapEmail(title: string, inner: string) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
<div style="max-width:640px;margin:24px auto;background:#fff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;">
<div style="background:#4f46e5;color:#fff;padding:18px 24px;"><div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;opacity:.9;">StudentSpark Support</div>
<h1 style="margin:4px 0 0;font-size:18px;">${escapeHtml(title)}</h1></div>
<div style="padding:20px 24px;color:#334155;font-size:14px;line-height:1.6;">${inner}</div></div></body></html>`;
  }

  private creatorDetailsHtml(t: Awaited<ReturnType<SupportService['loadTicket']>>) {
    const row = (k: string, v: string) =>
      `<tr><td style="padding:4px 12px 4px 0;color:#64748b;white-space:nowrap;vertical-align:top;">${k}</td><td style="padding:4px 0;">${v}</td></tr>`;
    return `<table style="border-collapse:collapse;margin-bottom:12px;">
${row('Reference', `<b>${escapeHtml(t.reference)}</b>`)}
${row('From', escapeHtml(t.createdBy.fullName || 'Unknown'))}
${row('Role', escapeHtml(ROLE_LABELS[t.creatorRole] || t.creatorRole))}
${row('School', escapeHtml(t.school?.name || 'None (independent)'))}
${row('Email', escapeHtml(t.createdBy.email))}
${row('Status', escapeHtml(STATUS_LABELS[t.status]))}
</table>`;
  }

  async emailSupportNewTicket(t: Awaited<ReturnType<SupportService['loadTicket']>>) {
    try {
      const contact = await readSupportContact(this.prisma);
      const inner = `${this.creatorDetailsHtml(t)}
<h2 style="font-size:15px;margin:12px 0 4px;">${escapeHtml(t.title)}</h2>
<p style="white-space:pre-wrap;margin:0 0 12px;">${escapeHtml(t.description)}</p>
<h3 style="font-size:13px;margin:12px 0 4px;">Screenshots</h3>${this.imagesHtml(t.imageUrls)}
<p style="color:#64748b;font-size:12px;margin-top:16px;">Reply from the Support page in the super admin console.</p>`;
      await this.emailProvider.sendEmail({
        to: contact.email,
        subject: `[${t.reference}] New support ticket: ${t.title.slice(0, 80)}`,
        html: this.wrapEmail(`New ticket: ${t.title}`, inner),
      });
    } catch (e) {
      this.logger.warn(`emailSupportNewTicket failed: ${String(e)}`);
    }
  }

  private async emailSupportUserReply(t: Awaited<ReturnType<SupportService['loadTicket']>>, body: string, imageUrls: string[]) {
    try {
      const contact = await readSupportContact(this.prisma);
      const inner = `${this.creatorDetailsHtml(t)}
<p style="margin:0 0 4px;color:#64748b;">Ticket: <b>${escapeHtml(t.title)}</b></p>
<h3 style="font-size:13px;margin:12px 0 4px;">New message</h3>
<p style="white-space:pre-wrap;margin:0 0 12px;">${escapeHtml(body)}</p>
${imageUrls.length ? `<h3 style="font-size:13px;margin:12px 0 4px;">Screenshots</h3>${this.imagesHtml(imageUrls)}` : ''}`;
      await this.emailProvider.sendEmail({
        to: contact.email,
        subject: `[${t.reference}] New reply from ${t.createdBy.fullName || 'user'}`,
        html: this.wrapEmail(`Reply on ${t.reference}`, inner),
      });
    } catch (e) {
      this.logger.warn(`emailSupportUserReply failed: ${String(e)}`);
    }
  }

  private async emailCreatorStaffReply(t: Awaited<ReturnType<SupportService['loadTicket']>>, body: string) {
    try {
      if (!isDeliverableEmail(t.createdBy.email)) return;
      const inner = `<p style="margin-top:0;">Hi ${escapeHtml(t.createdBy.fullName || 'there')},</p>
<p>StudentSpark support replied to your ticket <b>${escapeHtml(t.reference)}</b> (${escapeHtml(t.title)}):</p>
<blockquote style="margin:12px 0;padding:10px 14px;background:#f1f5f9;border-left:3px solid #4f46e5;white-space:pre-wrap;">${escapeHtml(body)}</blockquote>
<p>Open Help &amp; Support in the StudentSpark app to reply.</p>`;
      await this.emailProvider.sendEmail({
        to: t.createdBy.email,
        subject: `[${t.reference}] StudentSpark support replied`,
        html: this.wrapEmail('We replied to your ticket', inner),
      });
    } catch (e) {
      this.logger.warn(`emailCreatorStaffReply failed: ${String(e)}`);
    }
  }
}
