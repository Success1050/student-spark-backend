import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  InstitutionType,
  MarketplaceItemStatus,
  MarketplaceVisibilityScope,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../../database/prisma.service.js';
import { AuditLogService } from '../../audit-log/audit-log.service.js';
import { OpenAiService } from '../../ai/services/openai.service.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import { ReferralsWalletService } from '../../referrals-wallet/referrals-wallet.service.js';
import { StorageService } from '../../storage/storage.service.js';

@Injectable()
export class SuperAdminCommerceTrustService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly walletService: ReferralsWalletService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationsService,
    private readonly openAi: OpenAiService,
  ) {}

  // =========================================================================
  // TAB 1: REVENUE LEDGER
  // =========================================================================
  async getRevenueLedger(range: '30d' | '90d' | '12m' = '12m') {
    const days = range === '30d' ? 30 : range === '90d' ? 90 : 365;
    const since = new Date(Date.now() - days * 86_400_000);

    const [
      subHistory,
      purchases,
      paystackPayments,
      personalSubPayments,
      creditPurchases,
    ] = await Promise.all([
      this.prisma.schoolSubscriptionHistory.findMany({
        where: { createdAt: { gte: since }, amountPaidNaira: { gt: 0 } },
        orderBy: { createdAt: 'desc' },
        include: {
          school: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
          newTier: { select: { name: true, code: true } },
        },
      }),
      this.prisma.marketplacePurchase.findMany({
        where: { purchasedAt: { gte: since }, amountPaidKobo: { gt: 0 } },
        orderBy: { purchasedAt: 'desc' },
        include: {
          item: {
            select: {
              id: true,
              title: true,
              isPlatformOwned: true,
              courseCode: true,
            },
          },
          buyer: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
        },
      }),
      this.prisma.financePayment.findMany({
        where: {
          paidAt: { gte: since },
          channel: 'PAYSTACK',
          status: 'VERIFIED',
        },
        orderBy: { paidAt: 'desc' },
        include: {
          school: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
        },
      }),
      this.prisma.subscriptionPayment.findMany({
        where: { createdAt: { gte: since }, amountKobo: { gt: 0 } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.creditTransaction.findMany({
        where: { kind: 'PURCHASE', createdAt: { gte: since }, amountKobo: { gt: 0 } },
        orderBy: { createdAt: 'desc' },
        include: {
          user: { select: { id: true, fullName: true, email: true } },
        },
      }),
    ]);

    const personalUserIds = Array.from(
      new Set(personalSubPayments.map((p) => p.userId)),
    );
    const personalUsers = personalUserIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: personalUserIds } },
          select: { id: true, fullName: true, email: true },
        })
      : [];
    const personalUserMap = new Map(personalUsers.map((u) => [u.id, u]));

    const institutionSubscriptionRevenueKobo = subHistory.reduce(
      (sum, h) => sum + (h.amountPaidNaira || 0) * 100,
      0,
    );
    const personalSubscriptionRevenueKobo = personalSubPayments.reduce(
      (sum, p) => sum + (p.amountKobo || 0),
      0,
    );
    const subscriptionRevenueKobo =
      institutionSubscriptionRevenueKobo + personalSubscriptionRevenueKobo;
    const sparkCreditsRevenueKobo = creditPurchases.reduce(
      (sum, c) => sum + (c.amountKobo || 0),
      0,
    );
    const sparkCreditsPurchaseCount = creditPurchases.length;
    const marketplaceGmvKobo = purchases.reduce(
      (sum, p) => sum + (p.amountPaidKobo || 0),
      0,
    );
    const marketplacePlatformRevenueKobo = purchases.reduce(
      (sum, p) => sum + (p.platformCommissionKobo || 0),
      0,
    );
    const platformDirectBookRevenueKobo = purchases
      .filter((p) => p.item?.isPlatformOwned)
      .reduce((sum, p) => sum + (p.amountPaidKobo || 0), 0);

    let paystackConvenienceFeeKobo = 0;
    const feeEntries: any[] = [];
    for (const fp of paystackPayments) {
      const feeKobo = Number((fp.metadataJson as any)?.platformFeeKobo ?? 0);
      if (feeKobo > 0) {
        paystackConvenienceFeeKobo += feeKobo;
        feeEntries.push({
          id: `fee-${fp.id}`,
          stream: 'PAYSTACK_FEE',
          title: `School Fee Convenience Fee (${fp.school?.name || 'School'})`,
          reference: fp.reference,
          amountKobo: feeKobo,
          date: fp.paidAt,
        });
      }
    }

    const totalPlatformRevenueKobo =
      subscriptionRevenueKobo +
      sparkCreditsRevenueKobo +
      marketplacePlatformRevenueKobo +
      paystackConvenienceFeeKobo;

    // Build monthly/period buckets for charts
    const monthlyBuckets = new Map<
      string,
      {
        label: string;
        subscriptionsNaira: number;
        sparkCreditsNaira: number;
        marketplaceNaira: number;
        convenienceFeesNaira: number;
      }
    >();

    const touchBucket = (dt: Date) => {
      const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
      const label = dt.toLocaleDateString('en-US', {
        month: 'short',
        year: '2-digit',
      });
      if (!monthlyBuckets.has(key)) {
        monthlyBuckets.set(key, {
          label,
          subscriptionsNaira: 0,
          sparkCreditsNaira: 0,
          marketplaceNaira: 0,
          convenienceFeesNaira: 0,
        });
      }
      return monthlyBuckets.get(key)!;
    };

    for (const h of subHistory) {
      touchBucket(new Date(h.createdAt)).subscriptionsNaira += h.amountPaidNaira || 0;
    }
    for (const p of personalSubPayments) {
      touchBucket(new Date(p.createdAt)).subscriptionsNaira += Math.round(
        (p.amountKobo || 0) / 100,
      );
    }
    for (const c of creditPurchases) {
      touchBucket(new Date(c.createdAt)).sparkCreditsNaira += Math.round(
        (c.amountKobo || 0) / 100,
      );
    }
    for (const p of purchases) {
      touchBucket(new Date(p.purchasedAt)).marketplaceNaira += Math.round(
        (p.platformCommissionKobo || 0) / 100,
      );
    }
    for (const fe of feeEntries) {
      touchBucket(new Date(fe.date)).convenienceFeesNaira += Math.round(
        (fe.amountKobo || 0) / 100,
      );
    }

    const chartSeries = Array.from(monthlyBuckets.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, v]) => v);

    const recentTransactions = [
      ...subHistory.map((h) => ({
        id: `sub-${h.id}`,
        stream: 'SUBSCRIPTION',
        title: `${h.school?.name || 'Institution'} — ${h.newTier?.name || h.action}`,
        reference: `SUB-${h.id.slice(0, 8).toUpperCase()}`,
        amountKobo: (h.amountPaidNaira || 0) * 100,
        date: h.createdAt,
      })),
      ...personalSubPayments.map((p) => {
        const u = personalUserMap.get(p.userId);
        const who = u?.fullName || u?.email || 'Learner';
        const cycle = p.billingCycle === 'yearly' ? 'Yearly' : 'Monthly';
        return {
          id: `psub-${p.id}`,
          stream: 'PERSONAL_SUBSCRIPTION',
          title: `${p.planCode} (${cycle}) — ${who}`,
          reference: p.reference,
          amountKobo: p.amountKobo,
          date: p.createdAt,
        };
      }),
      ...creditPurchases.map((c) => ({
        id: `cred-${c.id}`,
        stream: 'SPARK_CREDITS',
        title: `${c.note || `${c.delta} Spark Credits`} (${c.user?.fullName || c.user?.email || 'Learner'})`,
        reference: c.reference || `CRED-${c.id.slice(0, 8).toUpperCase()}`,
        amountKobo: c.amountKobo || 0,
        date: c.createdAt,
      })),
      ...purchases.map((p) => ({
        id: `mkt-${p.id}`,
        stream: p.item?.isPlatformOwned ? 'PLATFORM_BOOK' : 'MARKETPLACE_COMMISSION',
        title: `${p.item?.title || 'E-Library Book'} (${p.buyer?.fullName || 'Student'})`,
        reference: p.paystackReference,
        amountKobo: p.platformCommissionKobo,
        date: p.purchasedAt,
      })),
      ...feeEntries,
    ]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 100);

    return {
      success: true,
      range,
      summary: {
        totalPlatformRevenueKobo,
        subscriptionRevenueKobo,
        institutionSubscriptionRevenueKobo,
        personalSubscriptionRevenueKobo,
        sparkCreditsRevenueKobo,
        sparkCreditsPurchaseCount,
        marketplaceGmvKobo,
        marketplacePlatformRevenueKobo,
        platformDirectBookRevenueKobo,
        paystackConvenienceFeeKobo,
      },
      chartSeries,
      recentTransactions,
    };
  }

  // =========================================================================
  // TAB 2: PAYOUTS & WITHDRAWAL QUEUE
  // =========================================================================
  async listWithdrawals(query: {
    status?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const where: any = {};
    if (query.status && query.status !== 'ALL') {
      where.status = query.status;
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { user: { fullName: { contains: q, mode: 'insensitive' } } },
        { user: { email: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const [total, data, grouped] = await Promise.all([
      this.prisma.withdrawalRequest.count({ where }),
      this.prisma.withdrawalRequest.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              role: true,
              school: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
            },
          },
          wallet: {
            select: {
              availableBalanceKobo: true,
              pendingBalanceKobo: true,
              totalWithdrawnKobo: true,
              paystackRecipientCode: true,
            },
          },
        },
      }),
      this.prisma.withdrawalRequest.groupBy({
        by: ['status'],
        _count: { id: true },
        _sum: { amountKobo: true },
      }),
    ]);

    return {
      success: true,
      data,
      summaryByStatus: grouped,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async processWithdrawal(
    withdrawalId: string,
    actorId: string,
    dto: {
      action: 'PAY' | 'APPROVE' | 'REJECT';
      reason?: string;
      payoutMode?: 'PAYSTACK' | 'MANUAL';
    },
  ) {
    const res = await this.walletService.processWithdrawalStatus({
      withdrawalId,
      action: dto.action,
      reason: dto.reason,
      payoutMode: dto.payoutMode,
    });

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: `SUPERADMIN_WITHDRAWAL_${dto.action}`,
      entityType: 'WithdrawalRequest',
      entityId: withdrawalId,
      metadata: {
        reason: dto.reason,
        payoutMode: dto.payoutMode || 'PAYSTACK',
      },
    });

    return res;
  }

  // =========================================================================
  // TAB 3: E-LIBRARY MARKETPLACE MODERATION, TAKEDOWNS, SELLING & AI BOOKS
  // =========================================================================
  async listMarketplaceItems(query: {
    status?: string;
    visibilityScope?: string;
    institutionType?: string;
    source?: 'USER' | 'AI' | 'PLATFORM' | 'ALL';
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const where: any = {};
    if (query.status && query.status !== 'ALL') where.status = query.status;
    if (query.visibilityScope && query.visibilityScope !== 'ALL') {
      where.visibilityScope = query.visibilityScope;
    }
    if (query.institutionType && query.institutionType !== 'ALL') {
      where.institutionType = query.institutionType;
    }
    if (query.source === 'AI') {
      where.isAiFetched = true;
    } else if (query.source === 'PLATFORM') {
      where.isPlatformOwned = true;
      where.isAiFetched = false;
    } else if (query.source === 'USER') {
      where.isPlatformOwned = false;
      where.isAiFetched = false;
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { authorName: { contains: q, mode: 'insensitive' } },
        { courseCode: { contains: q, mode: 'insensitive' } },
        { seller: { fullName: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const [total, items, pendingUser, pendingAi, approvedCount, removedCount] =
      await Promise.all([
        this.prisma.marketplaceItem.count({ where }),
        this.prisma.marketplaceItem.findMany({
          where,
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: {
            seller: {
              select: { id: true, fullName: true, email: true, role: true, avatarUrl: true },
            },
            school: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
            moderatedBy: { select: { id: true, fullName: true, avatarUrl: true } },
          },
        }),
        this.prisma.marketplaceItem.count({
          where: { status: 'PENDING', isAiFetched: false },
        }),
        this.prisma.marketplaceItem.count({
          where: { status: 'PENDING', isAiFetched: true },
        }),
        this.prisma.marketplaceItem.count({ where: { status: 'APPROVED' } }),
        this.prisma.marketplaceItem.count({ where: { status: 'REMOVED' } }),
      ]);

    return {
      success: true,
      data: items,
      badges: {
        pendingUser,
        pendingAi,
        approved: approvedCount,
        removed: removedCount,
      },
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async uploadMarketplaceAsset(
    file: { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined,
    kind: 'book' | 'cover',
  ) {
    if (!file || !file.buffer) {
      throw new BadRequestException('Uploaded file is required');
    }
    const safeName = `${Date.now()}_${(file.originalname || 'asset').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const uploaded =
      kind === 'cover'
        ? await this.storage.uploadImageBuffer(file.buffer, safeName, 'marketplace')
        : await this.storage.uploadDocumentBuffer(file.buffer, safeName, 'marketplace');

    const accessibleUrl =
      kind === 'book'
        ? this.storage.getAccessiblePdfUrl(uploaded.publicUrl) || uploaded.publicUrl
        : uploaded.publicUrl;

    return {
      success: true,
      filePath: uploaded.filePath,
      url: accessibleUrl,
    };
  }

  async createPlatformBook(
    actorId: string,
    dto: {
      title: string;
      description: string;
      authorName?: string;
      courseCode?: string;
      institutionType?: InstitutionType;
      visibilityScope?: MarketplaceVisibilityScope;
      facultyName?: string;
      departmentName?: string;
      levelName?: string;
      termOrSemester?: string;
      priceNaira?: number;
      isFree?: boolean;
      coverUrl?: string;
      fileUrl: string;
      pageCount?: number;
      format?: string;
      licenseType?: string;
    },
  ) {
    if (!dto.title?.trim() || !dto.description?.trim() || !dto.fileUrl?.trim()) {
      throw new BadRequestException('Title, description, and fileUrl are required');
    }

    const priceNaira = Number(dto.priceNaira) || 0;
    const isFree = dto.isFree !== undefined ? Boolean(dto.isFree) : priceNaira <= 0;
    const priceKobo = isFree ? 0 : Math.round(priceNaira * 100);

    const item = await this.prisma.marketplaceItem.create({
      data: {
        sellerId: actorId,
        title: dto.title.trim(),
        description: dto.description.trim(),
        authorName: dto.authorName?.trim() || 'StudentSpark Official Press',
        courseCode: dto.courseCode?.trim().toUpperCase() || 'GENERAL',
        institutionType: dto.institutionType || InstitutionType.UNIVERSITY,
        visibilityScope:
          dto.visibilityScope || MarketplaceVisibilityScope.PUBLIC_MARKETPLACE,
        facultyName: dto.facultyName?.trim() || null,
        departmentName: dto.departmentName?.trim() || null,
        levelName: dto.levelName?.trim() || null,
        termOrSemester: dto.termOrSemester?.trim() || null,
        priceKobo,
        isFree,
        coverUrl: dto.coverUrl?.trim() || null,
        encryptedFileUrl: dto.fileUrl.trim(),
        pageCount: Math.max(1, Number(dto.pageCount) || 50),
        format: dto.format?.trim().toUpperCase() || 'PDF',
        materialType: 'BOOK',
        status: MarketplaceItemStatus.APPROVED,
        isPlatformOwned: true,
        isAiFetched: false,
        licenseType: dto.licenseType || 'PLATFORM_ORIGINAL',
        moderatedById: actorId,
        moderatedAt: new Date(),
      },
    });

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_PUBLISH_PLATFORM_BOOK',
      entityType: 'MarketplaceItem',
      entityId: item.id,
      metadata: { title: item.title, priceKobo: item.priceKobo, isFree: item.isFree },
    });

    return {
      success: true,
      item,
      message: `"${item.title}" published directly to Public Marketplace.`,
    };
  }

  async updateMarketplaceItem(
    itemId: string,
    actorId: string,
    dto: Record<string, any>,
  ) {
    const item = await this.prisma.marketplaceItem.findUnique({ where: { id: itemId } });
    if (!item) throw new NotFoundException('Book not found');

    const data: Record<string, any> = {};
    if (dto.title !== undefined) data.title = String(dto.title).trim();
    if (dto.description !== undefined) data.description = String(dto.description).trim();
    if (dto.authorName !== undefined) data.authorName = dto.authorName;
    if (dto.courseCode !== undefined) data.courseCode = String(dto.courseCode).toUpperCase();
    if (dto.institutionType !== undefined) data.institutionType = dto.institutionType;
    if (dto.visibilityScope !== undefined) data.visibilityScope = dto.visibilityScope;
    if (dto.facultyName !== undefined) data.facultyName = dto.facultyName;
    if (dto.departmentName !== undefined) data.departmentName = dto.departmentName;
    if (dto.levelName !== undefined) data.levelName = dto.levelName;
    if (dto.coverUrl !== undefined) data.coverUrl = dto.coverUrl;
    if (dto.fileUrl !== undefined) data.encryptedFileUrl = dto.fileUrl;
    if (dto.customPlatformCommissionPercent !== undefined) {
      data.customPlatformCommissionPercent =
        dto.customPlatformCommissionPercent === null
          ? null
          : Number(dto.customPlatformCommissionPercent);
    }

    if (dto.priceNaira !== undefined || dto.isFree !== undefined) {
      const priceNaira = Number(dto.priceNaira ?? item.priceKobo / 100);
      const isFree =
        dto.isFree !== undefined ? Boolean(dto.isFree) : priceNaira <= 0;
      data.isFree = isFree;
      data.priceKobo = isFree ? 0 : Math.round(priceNaira * 100);
    }

    const updated = await this.prisma.marketplaceItem.update({
      where: { id: itemId },
      data,
    });

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_BOOK',
      entityType: 'MarketplaceItem',
      entityId: itemId,
    });

    return { success: true, item: updated };
  }

  async reviewMarketplaceItem(
    itemId: string,
    actorId: string,
    dto: {
      action: 'APPROVE' | 'REJECT';
      priceNaira?: number;
      isFree?: boolean;
      reason?: string;
    },
  ) {
    const item = await this.prisma.marketplaceItem.findUnique({ where: { id: itemId } });
    if (!item) throw new NotFoundException('Marketplace item not found');

    const updateData: Record<string, any> = {
      status:
        dto.action === 'APPROVE'
          ? MarketplaceItemStatus.APPROVED
          : MarketplaceItemStatus.REJECTED,
      moderatedById: actorId,
      moderatedAt: new Date(),
      moderationReason:
        dto.action === 'REJECT'
          ? dto.reason?.trim() || 'Rejected during SuperAdmin review'
          : null,
    };

    if (dto.priceNaira !== undefined || dto.isFree !== undefined) {
      const priceNaira = Number(dto.priceNaira ?? 0);
      const isFree = dto.isFree !== undefined ? Boolean(dto.isFree) : priceNaira <= 0;
      updateData.isFree = isFree;
      updateData.priceKobo = isFree ? 0 : Math.round(priceNaira * 100);
    }

    const updated = await this.prisma.marketplaceItem.update({
      where: { id: itemId },
      data: updateData,
    });

    if (!item.isPlatformOwned && item.sellerId) {
      void this.notifications.dispatchNotification({
        userId: item.sellerId,
        schoolId: item.schoolId,
        title:
          dto.action === 'APPROVE'
            ? '✅ Book Approved on E-Library!'
            : '⚠️ Book Submission Declined',
        body:
          dto.action === 'APPROVE'
            ? `Your book "${item.title}" has been approved and is live on StudentSpark.`
            : `Your book "${item.title}" was declined: ${updateData.moderationReason}`,
        category: 'COMMUNITY',
        deepLink: '/marketplace',
        channels: { inApp: true, push: true, email: true },
      });
    }

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: `SUPERADMIN_BOOK_${dto.action}`,
      entityType: 'MarketplaceItem',
      entityId: itemId,
      metadata: { reason: dto.reason },
    });

    return {
      success: true,
      item: updated,
      message:
        dto.action === 'APPROVE'
          ? `"${updated.title}" approved and live on Public Marketplace.`
          : `"${updated.title}" rejected.`,
    };
  }

  async removeMarketplaceItem(
    itemId: string,
    actorId: string,
    dto: { reason: string; notifyUploader?: boolean },
  ) {
    const cleanReason = dto.reason?.trim();
    if (!cleanReason) {
      throw new BadRequestException('A takedown reason is required when removing a book.');
    }

    const item = await this.prisma.marketplaceItem.findUnique({ where: { id: itemId } });
    if (!item) throw new NotFoundException('Book not found');

    const updated = await this.prisma.marketplaceItem.update({
      where: { id: itemId },
      data: {
        status: MarketplaceItemStatus.REMOVED,
        moderationReason: cleanReason,
        moderatedById: actorId,
        moderatedAt: new Date(),
      },
    });

    if (dto.notifyUploader !== false && !item.isPlatformOwned && item.sellerId) {
      void this.notifications.dispatchNotification({
        userId: item.sellerId,
        schoolId: item.schoolId,
        title: '🚫 Book Removed from E-Library',
        body: `"${item.title}" was removed by SuperAdmin moderation. Reason: ${cleanReason}`,
        category: 'SYSTEM',
        deepLink: '/marketplace',
        channels: { inApp: true, push: true, email: true },
        emailSubject: `E-Library Moderation Notice: "${item.title}" Removed`,
      });
    }

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_REMOVE_BAD_BOOK',
      entityType: 'MarketplaceItem',
      entityId: itemId,
      metadata: { title: item.title, reason: cleanReason },
    });

    return {
      success: true,
      item: updated,
      message: `"${item.title}" removed from all marketplace shelves immediately.`,
    };
  }

  async hardDeleteMarketplaceItem(itemId: string, actorId: string) {
    const item = await this.prisma.marketplaceItem.findUnique({
      where: { id: itemId },
      include: { _count: { select: { purchases: true } } },
    });
    if (!item) throw new NotFoundException('Book not found');

    if (item.salesCount > 0 || item._count.purchases > 0) {
      throw new BadRequestException(
        'Cannot permanently delete a book with purchase history. Use "Remove / Takedown" instead to hide it while preserving buyer records.',
      );
    }

    await this.prisma.marketplaceItem.delete({ where: { id: itemId } });

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_HARD_DELETE_BOOK',
      entityType: 'MarketplaceItem',
      entityId: itemId,
      metadata: { title: item.title },
    });

    return { success: true, message: `"${item.title}" permanently deleted.` };
  }

  // =========================================================================
  // TAB 4: SECURITY & AUDIT LOGS
  // =========================================================================
  async listAuditLogs(query: {
    type?: 'GENERAL' | 'FINANCIAL';
    schoolId?: string;
    action?: string;
    actorRole?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 30));
    const skip = (page - 1) * limit;

    if (query.type === 'FINANCIAL') {
      const where: any = {};
      if (query.schoolId) where.schoolId = query.schoolId;
      if (query.action) where.action = { contains: query.action, mode: 'insensitive' };

      const [total, data] = await Promise.all([
        this.prisma.financialAuditLog.count({ where }),
        this.prisma.financialAuditLog.findMany({
          where,
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: {
            school: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
            actor: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
          },
        }),
      ]);
      return {
        success: true,
        type: 'FINANCIAL',
        data,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      };
    }

    const where: any = {};
    if (query.schoolId) where.schoolId = query.schoolId;
    if (query.actorRole && query.actorRole !== 'ALL') {
      where.actorRole = query.actorRole;
    }
    if (query.action) {
      where.action = { contains: query.action, mode: 'insensitive' };
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { action: { contains: q, mode: 'insensitive' } },
        { actorEmail: { contains: q, mode: 'insensitive' } },
        { actorName: { contains: q, mode: 'insensitive' } },
        { entityType: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [total, data] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          school: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
          user: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
        },
      }),
    ]);

    return {
      success: true,
      type: 'GENERAL',
      data,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  // =========================================================================
  // TAB 5: ACADEMIC QUALITY & NATIONAL OLYMPIADS OVERSIGHT
  // =========================================================================
  async listOlympiadsOverview() {
    const [tournaments, flaggedEntries] = await Promise.all([
      this.prisma.academicTournament.findMany({
        orderBy: { createdAt: 'desc' },
        include: {
          hostSchool: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
          createdBy: { select: { id: true, fullName: true, role: true, avatarUrl: true } },
          _count: { select: { entries: true, questions: true, spectatorEvents: true } },
        },
      }),
      this.prisma.tournamentEntry.findMany({
        where: {
          OR: [{ status: 'DISQUALIFIED' }, { tabSwitchCount: { gt: 0 } }],
        },
        orderBy: { updatedAt: 'desc' },
        take: 40,
        include: {
          tournament: { select: { id: true, title: true, code: true } },
          user: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
          school: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
        },
      }),
    ]);

    return {
      success: true,
      tournaments,
      flaggedEntries,
    };
  }

  async createNationalOlympiad(
    actorId: string,
    dto: {
      title: string;
      description?: string;
      subjectArea: string;
      targetInstitutionTypes?: string[];
      allowedDepartments?: string[];
      allowedLevels?: string[];
      allowIndependentLearners?: boolean;
      maxParticipantsPerSchool?: number;
      secondsPerQuestion?: number;
      maxTabSwitchesAllowed?: number;
      prizePoolText?: string;
      status?: 'DRAFT' | 'REGISTRATION_OPEN' | 'LIVE';
      questions?: Array<{
        prompt: string;
        options: string[];
        correctIndex: number;
        explanation?: string;
      }>;
    },
  ) {
    if (!dto.title?.trim() || !dto.subjectArea?.trim()) {
      throw new BadRequestException('Title and subjectArea are required');
    }

    let questionRows = dto.questions || [];
    if (questionRows.length === 0) {
      try {
        const raw = await this.openAi.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.4,
          systemPrompt: `Generate 8 rigorous Olympiad multiple-choice questions for Nigerian students on the given subject. Return ONLY JSON: {"questions":[{"prompt":"...","options":["A","B","C","D"],"correctIndex":0,"explanation":"..."}]}`,
          userPrompt: `Subject: ${dto.subjectArea}\nOlympiad: ${dto.title}\nTarget Tiers: ${(dto.targetInstitutionTypes || ['ALL']).join(', ')}`,
        });
        const parsed = this.openAi.cleanJsonOutput<{ questions?: any[] }>(raw, {
          questions: [],
        });
        if (Array.isArray(parsed?.questions) && parsed.questions.length > 0) {
          questionRows = parsed.questions;
        }
      } catch {}
    }

    if (questionRows.length === 0) {
      questionRows = Array.from({ length: 5 }).map((_, idx) => ({
        prompt: `${dto.subjectArea} National Olympiad Challenge #${idx + 1}: Which principle best governs accurate problem solving in this unit?`,
        options: [
          'Systematic verification and domain fundamentals',
          'Arbitrary estimation without bounds',
          'Ignoring empirical constraints',
          'Skipping dimensional analysis',
        ],
        correctIndex: 0,
        explanation: 'Systematic verification ensures competition accuracy.',
      }));
    }

    const code = `OLY-HQ-${randomUUID().slice(0, 6).toUpperCase()}`;

    const tournament = await this.prisma.academicTournament.create({
      data: {
        code,
        title: dto.title.trim(),
        description: dto.description?.trim() || null,
        subjectArea: dto.subjectArea.trim(),
        status: dto.status || 'REGISTRATION_OPEN',
        targetInstitutionTypes: dto.targetInstitutionTypes || [],
        allowedDepartments: dto.allowedDepartments || [],
        allowedLevels: dto.allowedLevels || [],
        allowIndependentLearners: Boolean(dto.allowIndependentLearners),
        maxParticipantsPerSchool: Number(dto.maxParticipantsPerSchool) || 3,
        questionCount: questionRows.length,
        secondsPerQuestion: Number(dto.secondsPerQuestion) || 20,
        maxTabSwitchesAllowed: Number(dto.maxTabSwitchesAllowed) || 2,
        prizePoolText: dto.prizePoolText?.trim() || 'National Scholar Trophy + XP',
        hostSchoolId: null,
        createdById: actorId,
        questions: {
          create: questionRows.map((q, idx) => ({
            orderIndex: idx,
            prompt: q.prompt,
            optionsJson: q.options,
            correctIndex: Number(q.correctIndex) || 0,
            explanation: q.explanation || null,
            points: 100,
            timeLimitSeconds: Number(dto.secondsPerQuestion) || 20,
          })),
        },
      },
      include: { _count: { select: { questions: true } } },
    });

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_CREATE_NATIONAL_OLYMPIAD',
      entityType: 'AcademicTournament',
      entityId: tournament.id,
      metadata: { code, title: tournament.title },
    });

    return { success: true, tournament };
  }

  async updateOlympiadStatus(id: string, actorId: string, status: string) {
    const updated = await this.prisma.academicTournament.update({
      where: { id },
      data: { status },
    });

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_OLYMPIAD_STATUS',
      entityType: 'AcademicTournament',
      entityId: id,
      metadata: { status },
    });

    return { success: true, tournament: updated };
  }

  // =========================================================================
  // TAB 6: SUPPORT, SUG WELFARE ESCALATIONS & SYSTEM HEALTH
  // =========================================================================
  async listWelfareEscalations(query: {
    status?: string;
    category?: string;
    schoolId?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const where: any = {};
    if (query.status && query.status !== 'ALL') where.status = query.status;
    if (query.category && query.category !== 'ALL') where.category = query.category;
    if (query.schoolId) where.schoolId = query.schoolId;

    const [total, data] = await Promise.all([
      this.prisma.sugWelfareTicket.count({ where }),
      this.prisma.sugWelfareTicket.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          school: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
          reporter: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
        },
      }),
    ]);

    return {
      success: true,
      data,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async resolveWelfareTicket(
    id: string,
    actorId: string,
    dto: { status: string; resolutionNote: string },
  ) {
    const updated = await this.prisma.sugWelfareTicket.update({
      where: { id },
      data: {
        status: dto.status || 'RESOLVED',
        resolutionNote: dto.resolutionNote?.trim() || null,
      },
      include: { reporter: { select: { id: true } } },
    });

    if (updated.reporterId) {
      void this.notifications.dispatchNotification({
        userId: updated.reporterId,
        schoolId: updated.schoolId,
        title: `🛡️ Welfare Ticket Update: ${updated.title}`,
        body: `Status: ${updated.status}. ${updated.resolutionNote || ''}`,
        category: 'SCHOOL',
        deepLink: '/sugHub',
        channels: { inApp: true, push: true, email: false },
      });
    }

    void this.auditLog.record({
      schoolId: updated.schoolId,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_WELFARE_TICKET',
      entityType: 'SugWelfareTicket',
      entityId: id,
      metadata: { status: updated.status },
    });

    return { success: true, ticket: updated };
  }

  async getSystemHealth() {
    const startMs = Date.now();
    await this.prisma.$queryRaw`SELECT 1`;
    const dbLatencyMs = Date.now() - startMs;

    const [runtimeAi, recentRuns, schoolCount, userCount, opportunityCount, bookCount] =
      await Promise.all([
        this.openAi.getRuntimeAiConfig('RESEARCH'),
        this.prisma.aiResearchRun.findMany({
          orderBy: { createdAt: 'desc' },
          take: 8,
        }),
        this.prisma.school.count(),
        this.prisma.user.count(),
        this.prisma.curatedOpportunity.count(),
        this.prisma.marketplaceItem.count(),
      ]);

    const mem = process.memoryUsage();

    return {
      success: true,
      health: {
        status: 'HEALTHY',
        dbLatencyMs,
        uptimeSeconds: Math.round(process.uptime()),
        memoryMb: {
          rss: Math.round(mem.rss / 1024 / 1024),
          heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
          heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
        },
        activeAi: {
          provider: runtimeAi.provider,
          researchModel: runtimeAi.model,
        },
        integrations: {
          openaiConfigured: Boolean(
            process.env.OPENAI_API_KEY &&
              !process.env.OPENAI_API_KEY.includes('missing'),
          ),
          geminiConfigured: Boolean(
            runtimeAi.geminiApiKey || process.env.GEMINI_API_KEY,
          ),
          paystackConfigured: Boolean(
            process.env.PAYSTACK_SECRET_KEY &&
              !process.env.PAYSTACK_SECRET_KEY.includes('placeholder'),
          ),
          cloudinaryConfigured: Boolean(
            process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY,
          ),
          smtpConfigured: Boolean(
            (process.env.SMTP_HOST || process.env.EMAIL_HOST) &&
              (process.env.SMTP_USER || process.env.EMAIL_USER),
          ),
        },
        tableCounts: {
          schools: schoolCount,
          users: userCount,
          curatedOpportunities: opportunityCount,
          marketplaceBooks: bookCount,
        },
        recentAiRuns: recentRuns,
      },
    };
  }
}
