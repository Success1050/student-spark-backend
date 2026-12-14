import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AdmissionApplicationStatus,
  BroadcastPriority,
  BroadcastTargetScope,
  OpportunityCategory,
  OpportunityStatus,
  OpportunityTargetScope,
  SchoolAdStatus,
  UserRole,
} from '@prisma/client';
import { createHash } from 'crypto';
import { PrismaService } from '../../../database/prisma.service.js';
import { AuditLogService } from '../../audit-log/audit-log.service.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import { StorageService } from '../../storage/storage.service.js';
import {
  decodeHtmlEntities,
  sanitizeOpportunityRecord,
} from '../../../common/utils/html-text.util.js';

@Injectable()
export class SuperAdminCommsPortalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly notifications: NotificationsService,
    private readonly storage: StorageService,
  ) {}

  async listOpportunities(query: {
    status?: string;
    category?: string;
    targetScope?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: any = {};
    if (query.status === 'SCHEDULED') {
      where.status = OpportunityStatus.PENDING_REVIEW;
      where.scheduledFor = { not: null };
    } else if (query.status && query.status !== 'ALL') {
      where.status = query.status;
      // The review queue doesn't show posts that are already scheduled.
      if (query.status === OpportunityStatus.PENDING_REVIEW) where.scheduledFor = null;
    }
    if (query.category && query.category !== 'ALL') where.category = query.category;
    if (query.targetScope && query.targetScope !== 'ALL_FILTER') {
      where.targetScope = query.targetScope;
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { summary: { contains: q, mode: 'insensitive' } },
        { organizationName: { contains: q, mode: 'insensitive' } },
        { sourceName: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [total, items, counts, scheduledCount] = await Promise.all([
      this.prisma.curatedOpportunity.count({ where }),
      this.prisma.curatedOpportunity.findMany({
        where,
        skip,
        take: limit,
        orderBy:
          query.status === 'SCHEDULED'
            ? [{ scheduledFor: 'asc' }]
            : [{ isPinned: 'desc' }, { createdAt: 'desc' }],
        include: {
          reviewedBy: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
        },
      }),
      this.prisma.curatedOpportunity.groupBy({
        by: ['status'],
        _count: { id: true },
      }),
      this.prisma.curatedOpportunity.count({
        where: { status: OpportunityStatus.PENDING_REVIEW, scheduledFor: { not: null } },
      }),
    ]);

    const statusCounts: Record<string, number> = {
      PENDING_REVIEW: 0,
      APPROVED: 0,
      REJECTED: 0,
      ARCHIVED: 0,
    };
    for (const c of counts) {
      statusCounts[c.status] = c._count.id;
    }
    statusCounts.SCHEDULED = scheduledCount;
    statusCounts.PENDING_REVIEW = Math.max(0, statusCounts.PENDING_REVIEW - scheduledCount);

    return {
      success: true,
      data: items.map((item) => sanitizeOpportunityRecord(item)),
      statusCounts,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Normalizes an application URL or email (e.g. `hr@x.com` -> `mailto:hr@x.com`,
   * `example.com/jobs` -> `https://example.com/jobs`) and derives a clean `sourceDomain`.
   */
  /** Only http(s) links are stored as attachments. */
  private cleanFileUrl(value: unknown): string | null {
    const url = String(value || '').trim();
    return /^https:\/\//i.test(url) ? url.slice(0, 1000) : null;
  }

  private normalizeApplyUrlAndSource(rawApplyUrl: string): {
    applyUrl: string;
    sourceDomain: string;
  } {
    const trimmed = String(rawApplyUrl || '').trim();
    const emailRegex = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
    let applyUrl = trimmed;

    if (!/^https?:\/\//i.test(applyUrl) && !/^mailto:/i.test(applyUrl)) {
      const bareEmailMatch = applyUrl.match(/^([^\s@]+@[^\s@]+\.[^\s@]+)$/);
      if (bareEmailMatch) {
        applyUrl = `mailto:${bareEmailMatch[1]}`;
      } else if (emailRegex.test(applyUrl)) {
        const embedded = applyUrl.match(emailRegex)?.[0];
        if (embedded) applyUrl = `mailto:${embedded}`;
      } else if (/^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(applyUrl)) {
        applyUrl = `https://${applyUrl}`;
      }
    }

    let sourceDomain = 'Official Portal';
    if (/^mailto:/i.test(applyUrl)) {
      const addr = applyUrl.replace(/^mailto:/i, '').split('?')[0].trim();
      const domain = addr.split('@')[1]?.trim().toLowerCase();
      if (domain) sourceDomain = domain;
    } else if (/^https?:\/\//i.test(applyUrl)) {
      try {
        sourceDomain = new URL(applyUrl).hostname.replace(/^www\./, '');
      } catch {}
    }

    return { applyUrl, sourceDomain };
  }

  /**
   * Uploads a file for a post. Images become the post picture; documents (PDF, Word,
   * PowerPoint, Excel, text) are attached for people to open or download.
   */
  async uploadOpportunityFile(
    file: { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined,
  ) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose a file to upload.');
    const name = String(file.originalname || 'file').slice(0, 120);
    const mime = String(file.mimetype || '').toLowerCase();
    const ext = (name.split('.').pop() || '').toLowerCase();
    const isImage = /^image\/(png|jpe?g|webp|gif)$/.test(mime) || ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext);
    const DOC_EXT = ['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'txt', 'csv'];
    if (!isImage && !DOC_EXT.includes(ext)) {
      throw new BadRequestException('Upload an image (PNG, JPG, WEBP, GIF) or a document (PDF, Word, PowerPoint, Excel, TXT).');
    }
    const safeName = `${Date.now()}_${name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const uploaded = isImage
      ? await this.storage.uploadImageBuffer(file.buffer, safeName, 'opportunities')
      : await this.storage.uploadDocumentBuffer(file.buffer, safeName, 'opportunities');
    return { success: true, kind: isImage ? 'IMAGE' : 'DOCUMENT', url: uploaded.publicUrl, name };
  }

  async createManualOpportunity(
    actorId: string,
    dto: {
      category: OpportunityCategory;
      title: string;
      summary: string;
      fullContent?: string;
      organizationName?: string;
      locationOrCountry?: string;
      benefitOrSalary?: string;
      eligibilitySummary?: string;
      tags?: string[];
      applyUrl: string;
      sourceName?: string;
      imageUrl?: string;
      attachmentUrl?: string;
      attachmentName?: string;
      deadlineAt?: string;
      eventStartAt?: string;
      isPinned?: boolean;
      targetScope?: OpportunityTargetScope;
      targetSchoolIds?: string[];
      publishImmediately?: boolean;
      notifyUsers?: boolean;
    },
  ) {
    // News posts are for reading, so they don't need an apply link.
    const isNews = dto.category === OpportunityCategory.NEWS;
    if (!dto.title?.trim() || !dto.summary?.trim() || (!isNews && !dto.applyUrl?.trim())) {
      throw new BadRequestException(
        isNews ? 'Title and summary are required' : 'Title, summary, and applyUrl are required',
      );
    }

    const { applyUrl, sourceDomain } = dto.applyUrl?.trim()
      ? this.normalizeApplyUrlAndSource(dto.applyUrl)
      : { applyUrl: '', sourceDomain: dto.sourceName?.trim() || 'StudentSpark News' };

    const sourceUrlHash = createHash('sha256')
      .update(`${applyUrl.toLowerCase()}::${Date.now()}`)
      .digest('hex');

    const publishNow = dto.publishImmediately !== false;

    const item = await this.prisma.curatedOpportunity.create({
      data: {
        category: dto.category || OpportunityCategory.SCHOLARSHIP,
        status: publishNow
          ? OpportunityStatus.APPROVED
          : OpportunityStatus.PENDING_REVIEW,
        title: decodeHtmlEntities(dto.title).trim(),
        summary: decodeHtmlEntities(dto.summary).trim(),
        fullContent: decodeHtmlEntities(dto.fullContent?.trim() || dto.summary.trim()),
        organizationName: decodeHtmlEntities(dto.organizationName?.trim() || 'StudentSpark Curated'),
        locationOrCountry: decodeHtmlEntities(dto.locationOrCountry?.trim() || 'Nigeria / Global'),
        benefitOrSalary: dto.benefitOrSalary ? decodeHtmlEntities(dto.benefitOrSalary).trim() : null,
        eligibilitySummary: dto.eligibilitySummary ? decodeHtmlEntities(dto.eligibilitySummary).trim() : null,
        tags: Array.isArray(dto.tags) ? dto.tags.map((t: any) => decodeHtmlEntities(String(t)).trim()) : [],
        applyUrl,
        sourceName: decodeHtmlEntities(dto.sourceName?.trim() || 'SuperAdmin Curated'),
        sourceDomain,
        sourceUrlHash,
        imageUrl: dto.imageUrl ? decodeHtmlEntities(String(dto.imageUrl)).trim() || null : null,
        attachmentUrl: this.cleanFileUrl(dto.attachmentUrl),
        attachmentName: dto.attachmentUrl ? String(dto.attachmentName || 'Attachment').trim().slice(0, 120) : null,
        deadlineAt: dto.deadlineAt ? new Date(dto.deadlineAt) : null,
        eventStartAt: dto.eventStartAt ? new Date(dto.eventStartAt) : null,
        isPinned: Boolean(dto.isPinned),
        isAiResearched: false,
        aiConfidenceScore: 100,
        aiVerificationNotes: 'Manually published by SuperAdmin.',
        targetScope: dto.targetScope || OpportunityTargetScope.ALL,
        targetSchoolIds: dto.targetSchoolIds || [],
        reviewedById: publishNow ? actorId : null,
        reviewedAt: publishNow ? new Date() : null,
        publishedAt: publishNow ? new Date() : null,
      },
    });

    if (publishNow && dto.notifyUsers) {
      void this.notifyTargetedUsersForOpportunity(item);
    }

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_CREATE_OPPORTUNITY',
      entityType: 'CuratedOpportunity',
      entityId: item.id,
      metadata: {
        category: item.category,
        publishNow,
        targetScope: item.targetScope,
      },
    });

    return { success: true, item };
  }

  async updateOpportunity(id: string, actorId: string, dto: Record<string, any>) {
    const existing = await this.prisma.curatedOpportunity.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Opportunity not found');

    const updated = await this.prisma.curatedOpportunity.update({
      where: { id },
      data: {
        ...(dto.category !== undefined ? { category: dto.category } : {}),
        ...(dto.title !== undefined ? { title: decodeHtmlEntities(String(dto.title)).trim() } : {}),
        ...(dto.summary !== undefined ? { summary: decodeHtmlEntities(String(dto.summary)).trim() } : {}),
        ...(dto.fullContent !== undefined ? { fullContent: decodeHtmlEntities(String(dto.fullContent)).trim() } : {}),
        ...(dto.organizationName !== undefined ? { organizationName: dto.organizationName ? decodeHtmlEntities(String(dto.organizationName)).trim() : null } : {}),
        ...(dto.locationOrCountry !== undefined ? { locationOrCountry: dto.locationOrCountry ? decodeHtmlEntities(String(dto.locationOrCountry)).trim() : null } : {}),
        ...(dto.benefitOrSalary !== undefined ? { benefitOrSalary: dto.benefitOrSalary ? decodeHtmlEntities(String(dto.benefitOrSalary)).trim() : null } : {}),
        ...(dto.eligibilitySummary !== undefined ? { eligibilitySummary: dto.eligibilitySummary ? decodeHtmlEntities(String(dto.eligibilitySummary)).trim() : null } : {}),
        ...(dto.tags !== undefined ? { tags: Array.isArray(dto.tags) ? dto.tags.map((t: any) => decodeHtmlEntities(String(t)).trim()) : [] } : {}),
        ...(dto.applyUrl !== undefined
          ? this.normalizeApplyUrlAndSource(String(dto.applyUrl))
          : {}),
        ...(dto.imageUrl !== undefined
          ? {
              imageUrl: dto.imageUrl
                ? decodeHtmlEntities(String(dto.imageUrl)).trim() || null
                : null,
            }
          : {}),
        ...(dto.attachmentUrl !== undefined
          ? {
              attachmentUrl: this.cleanFileUrl(dto.attachmentUrl),
              attachmentName: dto.attachmentUrl
                ? String(dto.attachmentName || 'Attachment').trim().slice(0, 120)
                : null,
            }
          : {}),
        ...(dto.deadlineAt !== undefined
          ? { deadlineAt: dto.deadlineAt ? new Date(dto.deadlineAt) : null }
          : {}),
        ...(dto.eventStartAt !== undefined
          ? { eventStartAt: dto.eventStartAt ? new Date(dto.eventStartAt) : null }
          : {}),
        ...(dto.isPinned !== undefined ? { isPinned: Boolean(dto.isPinned) } : {}),
        ...(dto.targetScope !== undefined ? { targetScope: dto.targetScope } : {}),
        ...(dto.targetSchoolIds !== undefined ? { targetSchoolIds: dto.targetSchoolIds } : {}),
      },
    });

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_OPPORTUNITY',
      entityType: 'CuratedOpportunity',
      entityId: id,
    });

    return { success: true, item: sanitizeOpportunityRecord(updated) };
  }

  async approveOpportunity(
    id: string,
    actorId: string,
    dto: {
      targetScope?: OpportunityTargetScope;
      targetSchoolIds?: string[];
      isPinned?: boolean;
      notifyUsers?: boolean;
    },
  ) {
    const existing = await this.prisma.curatedOpportunity.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Opportunity not found');

    const updated = await this.prisma.curatedOpportunity.update({
      where: { id },
      data: {
        status: OpportunityStatus.APPROVED,
        targetScope: dto.targetScope || existing.targetScope,
        targetSchoolIds: dto.targetSchoolIds ?? existing.targetSchoolIds,
        isPinned:
          dto.isPinned !== undefined ? Boolean(dto.isPinned) : existing.isPinned,
        reviewedById: actorId || null,
        reviewedAt: new Date(),
        publishedAt: new Date(),
        rejectionReason: null,
        scheduledFor: null,
      },
    });

    if (dto.notifyUsers) {
      void this.notifyTargetedUsersForOpportunity(updated);
    }

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_APPROVE_OPPORTUNITY',
      entityType: 'CuratedOpportunity',
      entityId: id,
      metadata: {
        targetScope: updated.targetScope,
        notifyUsers: Boolean(dto.notifyUsers),
      },
    });

    return {
      success: true,
      message: `"${updated.title}" is now live on the client app.`,
      item: updated,
    };
  }

  async rejectOpportunity(id: string, actorId: string, reason?: string) {
    const updated = await this.prisma.curatedOpportunity.update({
      where: { id },
      data: {
        status: OpportunityStatus.REJECTED,
        reviewedById: actorId,
        reviewedAt: new Date(),
        rejectionReason: reason?.trim() || 'Rejected during SuperAdmin review.',
        scheduledFor: null,
      },
    });

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_REJECT_OPPORTUNITY',
      entityType: 'CuratedOpportunity',
      entityId: id,
      metadata: { reason },
    });

    return { success: true, item: updated };
  }

  async archiveOpportunity(id: string, actorId: string) {
    const updated = await this.prisma.curatedOpportunity.update({
      where: { id },
      data: { status: OpportunityStatus.ARCHIVED, scheduledFor: null },
    });

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_ARCHIVE_OPPORTUNITY',
      entityType: 'CuratedOpportunity',
      entityId: id,
    });

    return { success: true, item: updated };
  }

  async deleteOpportunity(id: string, actorId: string) {
    await this.prisma.curatedOpportunity.delete({ where: { id } });
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_DELETE_OPPORTUNITY',
      entityType: 'CuratedOpportunity',
      entityId: id,
    });
    return { success: true, message: 'Opportunity deleted.' };
  }

  async listResearchRuns(runType?: string) {
    const where: any = {};
    if (runType) where.runType = runType;
    const runs = await this.prisma.aiResearchRun.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 30,
      include: {
        triggeredBy: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
      },
    });
    return { success: true, runs };
  }

  async sendAdminBroadcast(
    actorId: string,
    dto: {
      subject: string;
      body: string;
      priority?: BroadcastPriority;
      targetScope?: BroadcastTargetScope;
      targetSchoolIds?: string[];
      channels?: string[];
    },
  ) {
    const subject = dto.subject?.trim();
    const body = dto.body?.trim();
    if (!subject || !body) {
      throw new BadRequestException('Subject and message body are required');
    }

    const targetScope = dto.targetScope || BroadcastTargetScope.ALL_ADMINS;
    const schoolWhere: any = { isActive: true };
    if (targetScope === BroadcastTargetScope.TERTIARY_ADMINS) {
      schoolWhere.institutionType = { in: ['UNIVERSITY', 'POLYTECHNIC'] };
    } else if (targetScope === BroadcastTargetScope.NON_TERTIARY_ADMINS) {
      schoolWhere.institutionType = { in: ['SECONDARY', 'OTHER'] };
    } else if (targetScope === BroadcastTargetScope.SPECIFIC_SCHOOLS) {
      if (!dto.targetSchoolIds?.length) {
        throw new BadRequestException(
          'Select at least one institution when targeting specific schools.',
        );
      }
      schoolWhere.id = { in: dto.targetSchoolIds };
    }

    const memberships = await this.prisma.membership.findMany({
      where: {
        role: UserRole.SCHOOL_ADMIN,
        school: schoolWhere,
      },
      select: { userId: true, schoolId: true },
    });

    const uniqueRecipientIds = Array.from(new Set(memberships.map((m) => m.userId)));
    const channels = dto.channels?.length
      ? dto.channels
      : ['IN_APP', 'PUSH', 'EMAIL'];

    const broadcast = await this.prisma.superAdminBroadcast.create({
      data: {
        senderId: actorId,
        subject,
        body,
        priority: dto.priority || BroadcastPriority.NORMAL,
        targetScope,
        targetSchoolIds: dto.targetSchoolIds || [],
        recipientCount: uniqueRecipientIds.length,
        deliveredChannels: channels,
      },
    });

    const priorityPrefix =
      broadcast.priority === 'URGENT'
        ? '🚨 [URGENT] '
        : broadcast.priority === 'IMPORTANT'
          ? '📢 [IMPORTANT] '
          : '✉️ ';

    for (const userId of uniqueRecipientIds) {
      const m = memberships.find((x) => x.userId === userId);
      void this.notifications.dispatchNotification({
        userId,
        schoolId: m?.schoolId || null,
        title: `${priorityPrefix}${subject}`,
        body,
        category: 'SCHOOL',
        deepLink: '/(main)/adminPortalTab',
        channels: {
          inApp: channels.includes('IN_APP'),
          push: channels.includes('PUSH'),
          email: channels.includes('EMAIL'),
        },
        emailSubject: `StudentSpark HQ Directive: ${subject}`,
      });
    }

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_ADMIN_BROADCAST',
      entityType: 'SuperAdminBroadcast',
      entityId: broadcast.id,
      metadata: { targetScope, recipientCount: uniqueRecipientIds.length },
    });

    return {
      success: true,
      broadcast,
      message: `Broadcast dispatched to ${uniqueRecipientIds.length} Institution Admin(s).`,
    };
  }

  async listBroadcasts(page = 1, limit = 20) {
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
    const skip = (safePage - 1) * safeLimit;

    const [total, data] = await Promise.all([
      this.prisma.superAdminBroadcast.count(),
      this.prisma.superAdminBroadcast.findMany({
        skip,
        take: safeLimit,
        orderBy: { createdAt: 'desc' },
        include: {
          sender: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
        },
      }),
    ]);

    return {
      success: true,
      data,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  // =========================================================================
  // DAY 19B: SUPERADMIN PARENT / GUARDIAN, CIRCULARS, SCHOOL ADS & ADMISSIONS
  // =========================================================================
  async getParentEcosystemOverview(
    query: { search?: string; schoolId?: string } = {},
  ) {
    const q = query.search?.trim();
    const schoolFilter = query.schoolId ? { schoolId: query.schoolId } : {};

    const [
      totalParents,
      totalParentChildLinks,
      totalCircularsSent,
      circularsAgg,
      totalSchoolAds,
      activeSchoolAds,
      adsAgg,
      totalAdmissionApplications,
      submittedAdmissions,
      acceptedAdmissions,
      rejectedAdmissions,
      admissionsOpenSchools,
      parentLinks,
      circulars,
      schoolAds,
      admissionApplications,
    ] = await Promise.all([
      this.prisma.user.count({
        where: {
          OR: [{ role: UserRole.PARENT }, { parentLinks: { some: {} } }],
        },
      }),
      this.prisma.parentChildLink.count({ where: schoolFilter }),
      this.prisma.schoolCircular.count({ where: schoolFilter }),
      this.prisma.schoolCircular.aggregate({
        where: schoolFilter,
        _sum: { recipientCount: true, emailSentCount: true },
      }),
      this.prisma.schoolAdCampaign.count({ where: schoolFilter }),
      this.prisma.schoolAdCampaign.count({
        where: { ...schoolFilter, status: SchoolAdStatus.ACTIVE },
      }),
      this.prisma.schoolAdCampaign.aggregate({
        where: schoolFilter,
        _sum: {
          impressionsCount: true,
          clicksCount: true,
          applicationsCount: true,
        },
      }),
      this.prisma.admissionApplication.count({ where: schoolFilter }),
      this.prisma.admissionApplication.count({
        where: {
          ...schoolFilter,
          status: {
            in: [
              AdmissionApplicationStatus.SUBMITTED,
              AdmissionApplicationStatus.UNDER_REVIEW,
            ],
          },
        },
      }),
      this.prisma.admissionApplication.count({
        where: {
          ...schoolFilter,
          status: AdmissionApplicationStatus.ACCEPTED,
        },
      }),
      this.prisma.admissionApplication.count({
        where: {
          ...schoolFilter,
          status: AdmissionApplicationStatus.REJECTED,
        },
      }),
      this.prisma.school.count({
        where: { isActive: true, admissionsOpen: true },
      }),
      this.prisma.parentChildLink.findMany({
        where: {
          ...schoolFilter,
          ...(q
            ? {
                OR: [
                  { parent: { fullName: { contains: q, mode: 'insensitive' } } },
                  { parent: { email: { contains: q, mode: 'insensitive' } } },
                  { student: { fullName: { contains: q, mode: 'insensitive' } } },
                  { school: { name: { contains: q, mode: 'insensitive' } } },
                ],
              }
            : {}),
        },
        include: {
          parent: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              loginId: true,
              lastLoginAt: true,
              createdAt: true,
            },
          },
          student: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              studentProfile: {
                select: {
                  matricOrAdmissionNo: true,
                  level: true,
                  cgpa: true,
                  schoolClass: { select: { name: true } },
                  department: { select: { name: true } },
                },
              },
            },
          },
          school: {
            select: {
              id: true,
              name: true,
              schoolCode: true,
              logoUrl: true,
              institutionType: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 60,
      }),
      this.prisma.schoolCircular.findMany({
        where: {
          ...schoolFilter,
          ...(q
            ? {
                OR: [
                  { title: { contains: q, mode: 'insensitive' } },
                  { referenceNo: { contains: q, mode: 'insensitive' } },
                  { school: { name: { contains: q, mode: 'insensitive' } } },
                ],
              }
            : {}),
        },
        include: {
          school: {
            select: {
              id: true,
              name: true,
              schoolCode: true,
              logoUrl: true,
              institutionType: true,
            },
          },
          author: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
        },
        orderBy: { publishedAt: 'desc' },
        take: 40,
      }),
      this.prisma.schoolAdCampaign.findMany({
        where: {
          ...schoolFilter,
          ...(q
            ? {
                OR: [
                  { headline: { contains: q, mode: 'insensitive' } },
                  { description: { contains: q, mode: 'insensitive' } },
                  { school: { name: { contains: q, mode: 'insensitive' } } },
                ],
              }
            : {}),
        },
        include: {
          school: {
            select: {
              id: true,
              name: true,
              schoolCode: true,
              logoUrl: true,
              institutionType: true,
            },
          },
          createdBy: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
          reviewedBy: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 40,
      }),
      this.prisma.admissionApplication.findMany({
        where: {
          ...schoolFilter,
          ...(q
            ? {
                OR: [
                  { applicantFullName: { contains: q, mode: 'insensitive' } },
                  { applicantEmail: { contains: q, mode: 'insensitive' } },
                  { applicationNumber: { contains: q, mode: 'insensitive' } },
                  { school: { name: { contains: q, mode: 'insensitive' } } },
                ],
              }
            : {}),
        },
        include: {
          school: {
            select: {
              id: true,
              name: true,
              schoolCode: true,
              logoUrl: true,
              institutionType: true,
            },
          },
          reviewedBy: { select: { id: true, fullName: true, avatarUrl: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 60,
      }),
    ]);

    return {
      success: true,
      summary: {
        totalParents,
        totalParentChildLinks,
        totalCircularsSent,
        totalCircularRecipients: circularsAgg._sum.recipientCount || 0,
        totalCircularEmailsSent: circularsAgg._sum.emailSentCount || 0,
        totalSchoolAds,
        activeSchoolAds,
        totalAdImpressions: adsAgg._sum.impressionsCount || 0,
        totalAdClicks: adsAgg._sum.clicksCount || 0,
        totalAdApplications: adsAgg._sum.applicationsCount || 0,
        totalAdmissionApplications,
        submittedAdmissions,
        acceptedAdmissions,
        rejectedAdmissions,
        admissionsOpenSchools,
      },
      parentLinks,
      circulars,
      schoolAds,
      admissionApplications,
    };
  }

  async moderateSchoolAd(
    id: string,
    actorId: string,
    dto: { status: SchoolAdStatus; rejectionReason?: string },
  ) {
    const existing = await this.prisma.schoolAdCampaign.findUnique({
      where: { id },
      include: { school: { select: { id: true, name: true, logoUrl: true } } },
    });
    if (!existing) throw new NotFoundException('School ad campaign not found');

    const updated = await this.prisma.schoolAdCampaign.update({
      where: { id },
      data: {
        status: dto.status,
        rejectionReason:
          dto.status === SchoolAdStatus.REJECTED
            ? dto.rejectionReason?.trim() || 'Rejected by SuperAdmin moderation.'
            : null,
        reviewedById: actorId,
      },
    });

    void this.auditLog.record({
      schoolId: existing.schoolId,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_MODERATE_SCHOOL_AD',
      entityType: 'SchoolAdCampaign',
      entityId: id,
      metadata: {
        schoolName: existing.school.name,
        headline: existing.headline,
        status: dto.status,
      },
    });

    return {
      success: true,
      ad: updated,
      message: `School ad "${existing.headline}" status updated to ${dto.status}.`,
    };
  }

  private async notifyTargetedUsersForOpportunity(item: {
    id: string;
    category: OpportunityCategory;
    title: string;
    summary: string;
    targetScope: OpportunityTargetScope;
    targetSchoolIds: string[];
  }) {
    try {
      const userWhere: any = { role: { not: UserRole.SUPER_ADMIN } };
      if (item.targetScope === OpportunityTargetScope.TERTIARY_ONLY) {
        userWhere.school = { institutionType: { in: ['UNIVERSITY', 'POLYTECHNIC'] } };
      } else if (item.targetScope === OpportunityTargetScope.NON_TERTIARY_ONLY) {
        userWhere.school = { institutionType: { in: ['SECONDARY', 'OTHER'] } };
      } else if (item.targetScope === OpportunityTargetScope.INDEPENDENT_ONLY) {
        userWhere.schoolId = null;
      } else if (item.targetScope === OpportunityTargetScope.SPECIFIC_SCHOOLS) {
        userWhere.schoolId = { in: item.targetSchoolIds };
      }

      const recipients = await this.prisma.user.findMany({
        where: userWhere,
        select: { id: true, schoolId: true },
        take: 500,
      });

      const badge =
        item.category === 'SCHOLARSHIP'
          ? '🎓 New Scholarship Alert'
          : item.category === 'JOB_VACANCY'
            ? '💼 Verified Vacancy Alert'
            : item.category === 'NEWS'
              ? '📰 Education News'
              : '🏆 Academic Event & Opportunity';

      for (const rec of recipients) {
        void this.notifications.dispatchNotification({
          userId: rec.id,
          schoolId: rec.schoolId,
          title: `${badge}: ${item.title}`,
          body: item.summary.slice(0, 180),
          category: 'GENERAL',
          deepLink: `/opportunities?id=${item.id}`,
          channels: { inApp: true, push: true, email: false },
        });
      }
    } catch {
      // Non-blocking
    }
  }
}
