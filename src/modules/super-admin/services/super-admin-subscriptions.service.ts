import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  DEFAULT_CREDIT_COSTS,
  DEFAULT_CREDIT_PACKS,
  SparkCreditsService,
} from '../../credits/spark-credits.service.js';
import {
  BillingCycle,
  InstitutionCategory,
  SchoolModule,
  SchoolSubscriptionStatus,
  SubscriptionPlanType,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service.js';
import { AuditLogService } from '../../audit-log/audit-log.service.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import {
  INDEPENDENT_FEATURE_CATALOG,
  SCHOOL_MODULE_CATALOG,
  SchoolEntitlementsService,
} from '../../entitlements/school-entitlements.service.js';

@Injectable()
export class SuperAdminSubscriptionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: SchoolEntitlementsService,
    private readonly auditLog: AuditLogService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly credits?: SparkCreditsService,
  ) {}

  getModuleCatalog() {
    return {
      success: true,
      modules: SCHOOL_MODULE_CATALOG,
      grouped: {
        SHARED: SCHOOL_MODULE_CATALOG.filter((m) => m.category === 'SHARED'),
        TERTIARY_ONLY: SCHOOL_MODULE_CATALOG.filter(
          (m) => m.category === 'TERTIARY_ONLY',
        ),
        NON_TERTIARY_ONLY: SCHOOL_MODULE_CATALOG.filter(
          (m) => m.category === 'NON_TERTIARY_ONLY',
        ),
      },
    };
  }

  async listTiers(institutionCategory?: string) {
    const where: any = {};
    if (institutionCategory && institutionCategory !== 'ALL_FILTER') {
      where.institutionCategory = institutionCategory;
    }

    const tiers = await this.prisma.schoolSubscriptionTier.findMany({
      where,
      include: {
        _count: { select: { schools: true } },
      },
      orderBy: [{ institutionCategory: 'asc' }, { monthlyPriceNaira: 'asc' }],
    });

    return {
      success: true,
      tiers,
    };
  }

  /** One school term in days (Nigerian schools run 3 terms a year). */
  static readonly TERM_DAYS = 122;

  /** Students billed for a school: active student profiles, but never below the plan's minimum. */
  private async billableStudents(schoolId: string, minBillable: number) {
    const [profiles, members] = await Promise.all([
      this.prisma.studentProfile.count({ where: { schoolId } }),
      this.prisma.membership.count({ where: { schoolId, role: 'STUDENT' } }),
    ]);
    const students = Math.max(profiles, members);
    return { students, billable: Math.max(students, Math.max(0, minBillable || 0)) };
  }

  /**
   * Price for a school on a tier. PER_STUDENT_TERM: billable students x price per student x terms.
   * FLAT: the monthly / yearly price (terms are converted at 4 months each).
   */
  async quoteTierForSchool(
    tierId: string,
    opts: { schoolId?: string; studentCount?: number; terms?: number; billingCycle?: string },
  ) {
    const tier = await this.prisma.schoolSubscriptionTier.findUnique({ where: { id: tierId } });
    if (!tier) throw new NotFoundException('Subscription plan not found');
    return this.quote(tier, opts);
  }

  private async quote(
    tier: { isDefaultFree: boolean; pricingModel: string; pricePerStudentPerTermNaira: number; minBillableStudents: number; monthlyPriceNaira: number; yearlyPriceNaira: number; name: string },
    opts: { schoolId?: string; studentCount?: number; terms?: number; billingCycle?: string },
  ) {
    const terms = Math.min(6, Math.max(1, Math.round(Number(opts.terms) || 1)));
    let students = Math.max(0, Math.round(Number(opts.studentCount) || 0));
    if (!opts.studentCount && opts.schoolId) {
      students = (await this.billableStudents(opts.schoolId, 0)).students;
    }
    const billable = Math.max(students, Math.max(0, tier.minBillableStudents || 0));
    if (tier.isDefaultFree) {
      return { pricingModel: tier.pricingModel, students, billableStudents: billable, terms, amountNaira: 0, breakdown: `${tier.name} is free.` };
    }
    if (tier.pricingModel === 'PER_STUDENT_TERM') {
      const amountNaira = billable * tier.pricePerStudentPerTermNaira * terms;
      return {
        pricingModel: tier.pricingModel,
        students,
        billableStudents: billable,
        terms,
        pricePerStudentPerTermNaira: tier.pricePerStudentPerTermNaira,
        amountNaira,
        durationDays: SuperAdminSubscriptionsService.TERM_DAYS * terms,
        breakdown: `${billable} students x N${tier.pricePerStudentPerTermNaira.toLocaleString()} x ${terms} term${terms === 1 ? '' : 's'}${billable > students ? ` (minimum ${tier.minBillableStudents} students billed)` : ''}`,
      };
    }
    const yearly = opts.billingCycle === 'yearly';
    return {
      pricingModel: 'FLAT',
      students,
      billableStudents: billable,
      terms,
      amountNaira: yearly ? tier.yearlyPriceNaira : tier.monthlyPriceNaira,
      durationDays: yearly ? 365 : 30,
      breakdown: yearly ? 'Flat yearly price' : 'Flat monthly price',
    };
  }

  async createTier(
    actorId: string,
    dto: {
      code: string;
      name: string;
      description?: string;
      institutionCategory: InstitutionCategory;
      isDefaultFree?: boolean;
      monthlyPriceNaira: number;
      yearlyPriceNaira: number;
      maxStudentSeats: number;
      maxStaffSeats?: number;
      trialDays?: number;
      enabledModules: SchoolModule[];
      pricingModel?: 'FLAT' | 'PER_STUDENT_TERM';
      pricePerStudentPerTermNaira?: number;
      minBillableStudents?: number;
    },
  ) {
    const code = dto.code?.trim().toUpperCase().replace(/\s+/g, '_');
    const name = dto.name?.trim();
    if (!code || !name) {
      throw new BadRequestException('Plan code and name are required');
    }

    const existing = await this.prisma.schoolSubscriptionTier.findUnique({
      where: { code },
    });
    if (existing) {
      throw new ConflictException(`Plan code "${code}" already exists`);
    }

    const tier = await this.prisma.schoolSubscriptionTier.create({
      data: {
        code,
        name,
        description: dto.description?.trim() || null,
        institutionCategory: dto.institutionCategory || InstitutionCategory.ALL,
        isDefaultFree: Boolean(dto.isDefaultFree),
        monthlyPriceNaira: Math.max(0, Number(dto.monthlyPriceNaira) || 0),
        yearlyPriceNaira: Math.max(0, Number(dto.yearlyPriceNaira) || 0),
        maxStudentSeats: Math.max(10, Number(dto.maxStudentSeats) || 200),
        maxStaffSeats: Math.max(5, Number(dto.maxStaffSeats) || 50),
        trialDays: Math.max(0, Number(dto.trialDays) || 0),
        enabledModules: dto.enabledModules || [],
        pricingModel: dto.pricingModel === 'PER_STUDENT_TERM' ? 'PER_STUDENT_TERM' : 'FLAT',
        pricePerStudentPerTermNaira: Math.max(0, Math.round(Number(dto.pricePerStudentPerTermNaira) || 0)),
        minBillableStudents: Math.max(0, Math.round(Number(dto.minBillableStudents) || 0)),
        isActive: true,
      },
    });

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_CREATE_TIER',
      entityType: 'SchoolSubscriptionTier',
      entityId: tier.id,
      metadata: { code: tier.code, name: tier.name, enabledModules: tier.enabledModules },
    });

    return {
      success: true,
      tier,
    };
  }

  async updateTier(
    tierId: string,
    actorId: string,
    dto: {
      name?: string;
      description?: string;
      institutionCategory?: InstitutionCategory;
      isDefaultFree?: boolean;
      monthlyPriceNaira?: number;
      yearlyPriceNaira?: number;
      maxStudentSeats?: number;
      maxStaffSeats?: number;
      trialDays?: number;
      enabledModules?: SchoolModule[];
      isActive?: boolean;
      pricingModel?: 'FLAT' | 'PER_STUDENT_TERM';
      pricePerStudentPerTermNaira?: number;
      minBillableStudents?: number;
    },
  ) {
    const tier = await this.prisma.schoolSubscriptionTier.findUnique({
      where: { id: tierId },
    });
    if (!tier) throw new NotFoundException('Subscription plan not found');

    const updated = await this.prisma.schoolSubscriptionTier.update({
      where: { id: tierId },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description?.trim() || null } : {}),
        ...(dto.institutionCategory !== undefined ? { institutionCategory: dto.institutionCategory } : {}),
        ...(dto.isDefaultFree !== undefined ? { isDefaultFree: Boolean(dto.isDefaultFree) } : {}),
        ...(dto.monthlyPriceNaira !== undefined ? { monthlyPriceNaira: Math.max(0, Number(dto.monthlyPriceNaira)) } : {}),
        ...(dto.yearlyPriceNaira !== undefined ? { yearlyPriceNaira: Math.max(0, Number(dto.yearlyPriceNaira)) } : {}),
        ...(dto.maxStudentSeats !== undefined ? { maxStudentSeats: Math.max(10, Number(dto.maxStudentSeats)) } : {}),
        ...(dto.maxStaffSeats !== undefined ? { maxStaffSeats: Math.max(5, Number(dto.maxStaffSeats)) } : {}),
        ...(dto.trialDays !== undefined ? { trialDays: Math.max(0, Number(dto.trialDays)) } : {}),
        ...(dto.enabledModules !== undefined ? { enabledModules: dto.enabledModules } : {}),
        ...(dto.isActive !== undefined ? { isActive: Boolean(dto.isActive) } : {}),
        ...(dto.pricingModel !== undefined
          ? { pricingModel: dto.pricingModel === 'PER_STUDENT_TERM' ? 'PER_STUDENT_TERM' : 'FLAT' }
          : {}),
        ...(dto.pricePerStudentPerTermNaira !== undefined
          ? { pricePerStudentPerTermNaira: Math.max(0, Math.round(Number(dto.pricePerStudentPerTermNaira) || 0)) }
          : {}),
        ...(dto.minBillableStudents !== undefined
          ? { minBillableStudents: Math.max(0, Math.round(Number(dto.minBillableStudents) || 0)) }
          : {}),
      },
    });

    if (dto.enabledModules !== undefined || dto.maxStudentSeats !== undefined) {
      await this.prisma.school.updateMany({
        where: { tierId },
        data: {
          ...(dto.enabledModules !== undefined ? { enabledModules: updated.enabledModules } : {}),
          ...(dto.maxStudentSeats !== undefined ? { maxSeats: updated.maxStudentSeats } : {}),
        },
      });
    }

    this.entitlements.invalidateAll();

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_TIER',
      entityType: 'SchoolSubscriptionTier',
      entityId: tierId,
      metadata: dto,
    });

    return {
      success: true,
      tier: updated,
    };
  }

  async toggleTierActive(tierId: string, actorId: string, isActive: boolean) {
    const updated = await this.prisma.schoolSubscriptionTier.update({
      where: { id: tierId },
      data: { isActive: Boolean(isActive) },
    });

    this.entitlements.invalidateAll();

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: isActive ? 'SUPERADMIN_ENABLE_TIER' : 'SUPERADMIN_DEACTIVATE_TIER',
      entityType: 'SchoolSubscriptionTier',
      entityId: tierId,
    });

    return {
      success: true,
      tier: updated,
      message: isActive
        ? `Plan "${updated.name}" activated.`
        : `Plan "${updated.name}" deactivated — institutions on this plan are downgraded to Free features until restored.`,
    };
  }

  async deleteTier(tierId: string, actorId: string) {
    const tier = await this.prisma.schoolSubscriptionTier.findUnique({
      where: { id: tierId },
      include: { _count: { select: { schools: true } } },
    });
    if (!tier) throw new NotFoundException('Subscription plan not found');

    if (tier.isDefaultFree) {
      throw new BadRequestException('Cannot delete a default Free starter tier.');
    }
    if (tier._count.schools > 0) {
      throw new BadRequestException(
        `${tier._count.schools} institution(s) are currently assigned to this plan. Reassign them before deleting.`,
      );
    }

    await this.prisma.schoolSubscriptionTier.delete({ where: { id: tierId } });

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_DELETE_TIER',
      entityType: 'SchoolSubscriptionTier',
      entityId: tierId,
      metadata: { code: tier.code },
    });

    return { success: true, message: `Plan "${tier.name}" deleted.` };
  }

  async assignPlanToInstitutions(
    actorId: string,
    dto: {
      tierId: string;
      schoolIds?: string[];
      institutionCategory?: 'ALL' | 'TERTIARY' | 'NON_TERTIARY';
      billingCycle?: 'free' | 'monthly' | 'yearly' | 'termly';
      /** termly: how many terms this payment covers (1-6). */
      terms?: number;
      startDate?: string;
      endDate?: string;
      durationDays?: number;
      amountPaidNaira?: number;
      notes?: string;
    },
  ) {
    const tier = await this.prisma.schoolSubscriptionTier.findUnique({
      where: { id: dto.tierId },
    });
    if (!tier) throw new NotFoundException('Target subscription plan not found');

    let targetSchools: Array<{ id: string; name: string; tierId: string | null; isActive: boolean }> = [];

    if (dto.schoolIds && dto.schoolIds.length > 0) {
      targetSchools = await this.prisma.school.findMany({
        where: { id: { in: dto.schoolIds } },
        select: { id: true, name: true, tierId: true, isActive: true },
      });
    } else if (dto.institutionCategory) {
      const catWhere: any = {};
      if (dto.institutionCategory === 'TERTIARY') {
        catWhere.institutionType = { in: ['UNIVERSITY', 'POLYTECHNIC'] };
      } else if (dto.institutionCategory === 'NON_TERTIARY') {
        catWhere.institutionType = { in: ['SECONDARY', 'OTHER'] };
      }
      targetSchools = await this.prisma.school.findMany({
        where: catWhere,
        select: { id: true, name: true, tierId: true, isActive: true },
      });
    } else {
      throw new BadRequestException(
        'Provide either schoolIds[] or institutionCategory to assign this plan.',
      );
    }

    if (targetSchools.length === 0) {
      throw new BadRequestException('No matching institutions found to assign.');
    }

    const startDate = dto.startDate ? new Date(dto.startDate) : new Date();
    const billingCycle =
      dto.billingCycle ||
      (tier.isDefaultFree ? 'free' : tier.pricingModel === 'PER_STUDENT_TERM' ? 'termly' : 'monthly');
    const terms = Math.min(6, Math.max(1, Math.round(Number(dto.terms) || 1)));

    let endDate: Date | null = null;
    if (dto.endDate) {
      endDate = new Date(dto.endDate);
    } else if (!tier.isDefaultFree) {
      const days =
        Number(dto.durationDays) ||
        (billingCycle === 'yearly'
          ? 365
          : billingCycle === 'termly'
            ? SuperAdminSubscriptionsService.TERM_DAYS * terms
            : 30);
      endDate = new Date(startDate.getTime() + days * 86_400_000);
    }

    const amountPaidNaira =
      dto.amountPaidNaira !== undefined
        ? Number(dto.amountPaidNaira)
        : tier.isDefaultFree || billingCycle === 'free'
          ? 0
          : billingCycle === 'yearly'
            ? tier.yearlyPriceNaira
            : tier.monthlyPriceNaira;

    for (const school of targetSchools) {
      // Per-student plans: each school pays for its own student count.
      const schoolAmount =
        dto.amountPaidNaira === undefined && tier.pricingModel === 'PER_STUDENT_TERM' && billingCycle === 'termly'
          ? (await this.quote(tier, { schoolId: school.id, terms })).amountNaira
          : amountPaidNaira;
      await this.prisma.school.update({
        where: { id: school.id },
        data: {
          tierId: tier.id,
          enabledModules: tier.enabledModules,
          maxSeats: tier.maxStudentSeats,
          billingCycle,
          subscriptionStart: startDate,
          subscriptionEnd: endDate,
          subscriptionStatus: school.isActive
            ? SchoolSubscriptionStatus.ACTIVE
            : SchoolSubscriptionStatus.SUSPENDED,
        },
      });

      await this.prisma.schoolSubscriptionHistory.create({
        data: {
          schoolId: school.id,
          previousTierId: school.tierId,
          newTierId: tier.id,
          action: 'ASSIGNED',
          amountPaidNaira: schoolAmount,
          startDate,
          endDate,
          performedById: actorId,
          notes:
            dto.notes ||
            `Assigned to ${tier.name} (${billingCycle === 'termly' ? `${terms} term${terms === 1 ? '' : 's'}` : billingCycle})`,
        },
      });

      this.entitlements.invalidateSchool(school.id);

      const admins = await this.prisma.membership.findMany({
        where: { schoolId: school.id, role: 'SCHOOL_ADMIN' },
        select: { userId: true },
      });
      for (const adm of admins) {
        void this.notifications.dispatchNotification({
          userId: adm.userId,
          schoolId: school.id,
          title: `💎 Subscription Plan Updated: ${tier.name}`,
          body: `${school.name} is now active on "${tier.name}" (${billingCycle}) with ${tier.enabledModules.length} enabled modules.`,
          category: 'SYSTEM',
          deepLink: '/(main)/adminPortalTab',
          channels: { inApp: true, push: true, email: false },
        });
      }
    }

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_ASSIGN_SUBSCRIPTION',
      entityType: 'SchoolSubscriptionTier',
      entityId: tier.id,
      metadata: {
        tierCode: tier.code,
        assignedCount: targetSchools.length,
        billingCycle,
        startDate,
        endDate,
      },
    });

    // Schools already above the new plan's seats keep their members but can't add more.
    const overCapacity: Array<{ schoolId: string; name: string; students: number; limit: number }> = [];
    for (const school of targetSchools) {
      const [profiles, members] = await Promise.all([
        this.prisma.studentProfile.count({ where: { schoolId: school.id } }),
        this.prisma.membership.count({ where: { schoolId: school.id, role: 'STUDENT' } }),
      ]);
      const students = Math.max(profiles, members);
      if (students > tier.maxStudentSeats) {
        overCapacity.push({ schoolId: school.id, name: school.name, students, limit: tier.maxStudentSeats });
      }
    }

    return {
      success: true,
      assignedCount: targetSchools.length,
      tierName: tier.name,
      overCapacity,
      message:
        `Assigned "${tier.name}" to ${targetSchools.length} institution(s).` +
        (overCapacity.length
          ? ` Warning: ${overCapacity.map((o) => `${o.name} has ${o.students} students (plan allows ${o.limit})`).join('; ')}. They keep their students but can't add new ones until upgraded.`
          : ''),
    };
  }

  async setCustomFreeModules(
    schoolId: string,
    actorId: string,
    dto: {
      modules: SchoolModule[];
      expiresAt?: string | null;
      notes?: string;
    },
  ) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
    });
    if (!school) throw new NotFoundException('Institution not found');

    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;

    const updated = await this.prisma.school.update({
      where: { id: schoolId },
      data: {
        customFreeModules: dto.modules || [],
        customFreeModulesExpiresAt: expiresAt,
      },
    });

    await this.prisma.schoolSubscriptionHistory.create({
      data: {
        schoolId,
        previousTierId: school.tierId,
        newTierId: school.tierId,
        action: 'OVERRIDE_GRANTED',
        amountPaidNaira: 0,
        endDate: expiresAt,
        performedById: actorId,
        notes:
          dto.notes ||
          `Custom free modules updated: ${(dto.modules || []).join(', ') || 'Cleared'}`,
      },
    });

    this.entitlements.invalidateSchool(schoolId);

    void this.auditLog.record({
      schoolId,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_CUSTOM_MODULES_OVERRIDE',
      entityType: 'School',
      entityId: schoolId,
      metadata: { modules: dto.modules, expiresAt },
    });

    return {
      success: true,
      school: updated,
      entitlements: await this.entitlements.getSchoolEntitlementSnapshot(schoolId),
      message: `Custom free feature overrides saved for ${school.name}.`,
    };
  }

  async renewInstitutionSubscription(
    schoolId: string,
    actorId: string,
    dto: {
      durationDays?: number;
      billingCycle?: 'monthly' | 'yearly' | 'termly';
      terms?: number;
      amountPaidNaira?: number;
      notes?: string;
    },
  ) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      include: { tier: true },
    });
    if (!school) throw new NotFoundException('Institution not found');

    const billingCycle =
      dto.billingCycle ||
      (school.billingCycle === 'yearly' || school.billingCycle === 'termly' ? school.billingCycle : 'monthly');
    const terms = Math.min(6, Math.max(1, Math.round(Number(dto.terms) || 1)));
    const days =
      Number(dto.durationDays) ||
      (billingCycle === 'yearly' ? 365 : billingCycle === 'termly' ? SuperAdminSubscriptionsService.TERM_DAYS * terms : 30);

    const now = new Date();
    const baseTime =
      school.subscriptionEnd && new Date(school.subscriptionEnd).getTime() > now.getTime()
        ? new Date(school.subscriptionEnd).getTime()
        : now.getTime();

    const newEndDate = new Date(baseTime + days * 86_400_000);
    const amountPaidNaira =
      dto.amountPaidNaira !== undefined
        ? Number(dto.amountPaidNaira)
        : !school.tier || school.tier.isDefaultFree
          ? 0
          : billingCycle === 'termly'
            ? (await this.quote(school.tier, { schoolId, terms })).amountNaira
            : billingCycle === 'yearly'
              ? school.tier.yearlyPriceNaira
              : school.tier.monthlyPriceNaira;

    const updated = await this.prisma.school.update({
      where: { id: schoolId },
      data: {
        billingCycle,
        subscriptionStart: school.subscriptionStart || now,
        subscriptionEnd: newEndDate,
        subscriptionStatus: school.isActive
          ? SchoolSubscriptionStatus.ACTIVE
          : SchoolSubscriptionStatus.SUSPENDED,
      },
    });

    await this.prisma.schoolSubscriptionHistory.create({
      data: {
        schoolId,
        previousTierId: school.tierId,
        newTierId: school.tierId,
        action: 'RENEWED',
        amountPaidNaira,
        startDate: now,
        endDate: newEndDate,
        performedById: actorId,
        notes:
          dto.notes ||
          (billingCycle === 'termly'
            ? `Renewed for ${terms} term${terms === 1 ? '' : 's'} (${days} days).`
            : `Renewed for ${days} days (${billingCycle}).`),
      },
    });

    this.entitlements.invalidateSchool(schoolId);

    void this.auditLog.record({
      schoolId,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_RENEW_SUBSCRIPTION',
      entityType: 'School',
      entityId: schoolId,
      metadata: { days, newEndDate, amountPaidNaira },
    });

    return {
      success: true,
      school: updated,
      message: `Subscription renewed until ${newEndDate.toDateString()}.`,
    };
  }

  async getSubscriptionHistory(query: { schoolId?: string; page?: number; limit?: number }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;
    const where: any = {};
    if (query.schoolId) where.schoolId = query.schoolId;

    const [total, history] = await Promise.all([
      this.prisma.schoolSubscriptionHistory.count({ where }),
      this.prisma.schoolSubscriptionHistory.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          school: { select: { id: true, name: true, schoolCode: true, institutionType: true, logoUrl: true } },
          previousTier: { select: { id: true, name: true, code: true } },
          newTier: { select: { id: true, name: true, code: true } },
          performedBy: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
        },
      }),
    ]);

    return {
      success: true,
      data: history,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getExpiringSubscriptions(daysAhead = 14) {
    const now = new Date();
    const horizon = new Date(now.getTime() + Number(daysAhead) * 86_400_000);

    const schools = await this.prisma.school.findMany({
      where: {
        subscriptionEnd: { lte: horizon },
        tier: { isDefaultFree: false },
      },
      include: { tier: true },
      orderBy: { subscriptionEnd: 'asc' },
    });

    return {
      success: true,
      // Never ship institution master secret keys in list responses.
      schools: schools.map(({ masterSecretKey: _msk, ...rest }) => rest),
    };
  }

  // =========================================================================
  // BILLING ENFORCEMENT SWITCHES & INDEPENDENT LEARNER PLANS
  // =========================================================================
  async getBillingEnforcement() {
    const flags = await this.entitlements.getBillingEnforcementFlags();
    return {
      success: true,
      enforceInstitutionSubscriptions: flags.enforceInstitutionSubscriptions,
      enforceIndependentSubscriptions: flags.enforceIndependentSubscriptions,
    };
  }

  async updateBillingEnforcement(
    actorId: string,
    dto: {
      enforceInstitutionSubscriptions?: boolean;
      enforceIndependentSubscriptions?: boolean;
    },
  ) {
    const updateData: Record<string, boolean> = {};
    if (dto.enforceInstitutionSubscriptions !== undefined) {
      updateData.enforceInstitutionSubscriptions = Boolean(
        dto.enforceInstitutionSubscriptions,
      );
    }
    if (dto.enforceIndependentSubscriptions !== undefined) {
      updateData.enforceIndependentSubscriptions = Boolean(
        dto.enforceIndependentSubscriptions,
      );
    }

    const saved = await this.prisma.platformConfig.upsert({
      where: { key: 'GLOBAL' },
      create: { key: 'GLOBAL', ...updateData },
      update: updateData,
    });

    this.entitlements.invalidateAll();

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_BILLING_ENFORCEMENT',
      entityType: 'PlatformConfig',
      entityId: saved.id,
      metadata: {
        enforceInstitutionSubscriptions: saved.enforceInstitutionSubscriptions,
        enforceIndependentSubscriptions: saved.enforceIndependentSubscriptions,
      },
    });

    return {
      success: true,
      enforceInstitutionSubscriptions: saved.enforceInstitutionSubscriptions,
      enforceIndependentSubscriptions: saved.enforceIndependentSubscriptions,
      message: 'Subscription enforcement rules updated immediately across platform.',
    };
  }

  getIndependentFeatureCatalog() {
    return {
      success: true,
      features: INDEPENDENT_FEATURE_CATALOG,
    };
  }

  private async ensureDefaultIndependentPlans() {
    const count = await this.prisma.subscriptionPlan.count();
    if (count > 0) return;

    const defaults = [
      {
        code: 'free',
        name: 'Free Starter',
        description:
          'Essential study tools and national communities for independent learners.',
        price: 0,
        yearlyPriceNaira: 0,
        isDefaultFree: true,
        enabledModules: [
          'AI_STUDY_TOOLS',
          'STUDY_PLANNER',
          'STUDY_COMMUNITIES',
          'ELIBRARY_MARKETPLACE',
          'GAMES_ARCADE',
        ],
        dailyNoteLimit: 2,
        dailyStudyPlanLimit: 1,
        dailyQuizLimit: 2,
        dailyPqLimit: 2,
        dailyAiTutorLimit: 15,
        features: [
          '2 AI Note Summaries per day',
          '1 AI Study Plan per day',
          '2 AI Quiz & PQ Generations per day',
          'Access to Free E-Library Handouts',
          'Educative Brain Games Arcade',
        ],
      },
      {
        code: 'premium',
        name: 'Premium Scholar',
        description:
          'Higher daily AI limits, Past Question Predictor, and Vision OCR.',
        price: 3000,
        yearlyPriceNaira: 27000,
        isDefaultFree: false,
        enabledModules: [
          'AI_STUDY_TOOLS',
          'STUDY_PLANNER',
          'PQ_PREDICTOR',
          'VISION_OCR',
          'STUDY_COMMUNITIES',
          'ELIBRARY_MARKETPLACE',
          'GAMES_ARCADE',
          'INTER_SCHOOL_OLYMPIADS',
        ],
        dailyNoteLimit: 5,
        dailyStudyPlanLimit: 3,
        dailyQuizLimit: 5,
        dailyPqLimit: 5,
        dailyAiTutorLimit: 50,
        features: [
          '5 AI Note Summaries per day',
          '3 AI Study Plans per day',
          '5 AI Quiz & PQ Generations per day',
          'Scanned PDF Vision OCR Support',
          'Priority Study Community Creation',
        ],
      },
      {
        code: 'pro',
        name: 'Unlimited Pro',
        description:
          'Unlimited AI Tutor, Vision OCR, PQ Predictions, and Olympiad access.',
        price: 5000,
        yearlyPriceNaira: 45000,
        isDefaultFree: false,
        enabledModules: [
          'AI_STUDY_TOOLS',
          'STUDY_PLANNER',
          'PQ_PREDICTOR',
          'VISION_OCR',
          'STUDY_COMMUNITIES',
          'ELIBRARY_MARKETPLACE',
          'GAMES_ARCADE',
          'INTER_SCHOOL_OLYMPIADS',
        ],
        dailyNoteLimit: -1,
        dailyStudyPlanLimit: -1,
        dailyQuizLimit: -1,
        dailyPqLimit: -1,
        dailyAiTutorLimit: -1,
        features: [
          'Unlimited AI Note Summaries & Vision OCR',
          'Unlimited AI Study Plans & Smart Reminders',
          'Unlimited AI Quizzes & Exam PQ Predictions',
          'Full 1v1 Live Quiz Battle & Scholar Ladder',
          'Zero Seller Fee Boost on E-Library Uploads',
        ],
      },
    ];

    for (const item of defaults) {
      await this.prisma.subscriptionPlan
        .upsert({
          where: { code: item.code },
          update: {},
          create: {
            code: item.code,
            name: item.name,
            description: item.description,
            price: item.price,
            yearlyPriceNaira: item.yearlyPriceNaira,
            isDefaultFree: item.isDefaultFree,
            enabledModules: item.enabledModules,
            dailyNoteLimit: item.dailyNoteLimit,
            dailyStudyPlanLimit: item.dailyStudyPlanLimit,
            dailyQuizLimit: item.dailyQuizLimit,
            dailyPqLimit: item.dailyPqLimit,
            dailyAiTutorLimit: item.dailyAiTutorLimit,
            features: {
              create: item.features.map((feature) => ({ feature })),
            },
          },
        })
        .catch(() => undefined);
    }
  }

  async listIndependentPlans() {
    await this.ensureDefaultIndependentPlans();

    const [plans, userPlanCounts] = await Promise.all([
      this.prisma.subscriptionPlan.findMany({
        include: { features: { orderBy: { createdAt: 'asc' } } },
        orderBy: { price: 'asc' },
      }),
      this.prisma.user.groupBy({
        by: ['plan'],
        where: { schoolId: null, role: { not: UserRole.SUPER_ADMIN } },
        _count: { id: true },
      }),
    ]);

    const countMap = new Map<string, number>();
    for (const row of userPlanCounts) {
      countMap.set(String(row.plan), row._count.id);
    }

    return {
      success: true,
      plans: plans.map((p) => ({
        ...p,
        featuresList: p.features.map((f) => f.feature),
        subscribersCount: countMap.get(p.code) || 0,
      })),
    };
  }

  async updateIndependentPlan(
    planId: string,
    actorId: string,
    dto: {
      name?: string;
      description?: string;
      price?: number;
      yearlyPriceNaira?: number;
      isDefaultFree?: boolean;
      isActive?: boolean;
      enabledModules?: string[];
      dailyNoteLimit?: number;
      dailyStudyPlanLimit?: number;
      dailyQuizLimit?: number;
      dailyPqLimit?: number;
      dailyAiTutorLimit?: number;
      features?: string[];
    },
  ) {
    const existing = await this.prisma.subscriptionPlan.findUnique({
      where: { id: planId },
    });
    if (!existing) throw new NotFoundException('Independent plan not found');

    const updated = await this.prisma.$transaction(async (tx) => {
      const plan = await tx.subscriptionPlan.update({
        where: { id: planId },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description?.trim() || null }
            : {}),
          ...(dto.price !== undefined
            ? { price: Math.max(0, Number(dto.price)) }
            : {}),
          ...(dto.yearlyPriceNaira !== undefined
            ? { yearlyPriceNaira: Math.max(0, Number(dto.yearlyPriceNaira)) }
            : {}),
          ...(dto.isDefaultFree !== undefined
            ? { isDefaultFree: Boolean(dto.isDefaultFree) }
            : {}),
          ...(dto.isActive !== undefined
            ? { isActive: Boolean(dto.isActive) }
            : {}),
          ...(dto.enabledModules !== undefined
            ? { enabledModules: dto.enabledModules }
            : {}),
          ...(dto.dailyNoteLimit !== undefined
            ? { dailyNoteLimit: Number(dto.dailyNoteLimit) }
            : {}),
          ...(dto.dailyStudyPlanLimit !== undefined
            ? { dailyStudyPlanLimit: Number(dto.dailyStudyPlanLimit) }
            : {}),
          ...(dto.dailyQuizLimit !== undefined
            ? { dailyQuizLimit: Number(dto.dailyQuizLimit) }
            : {}),
          ...(dto.dailyPqLimit !== undefined
            ? { dailyPqLimit: Number(dto.dailyPqLimit) }
            : {}),
          ...(dto.dailyAiTutorLimit !== undefined
            ? { dailyAiTutorLimit: Number(dto.dailyAiTutorLimit) }
            : {}),
        },
        include: { features: true },
      });

      if (Array.isArray(dto.features)) {
        await tx.planFeature.deleteMany({ where: { planId } });
        const cleanFeatures = dto.features.map((f) => f.trim()).filter(Boolean);
        if (cleanFeatures.length > 0) {
          await tx.planFeature.createMany({
            data: cleanFeatures.map((feature) => ({ planId, feature })),
          });
        }
      }

      return tx.subscriptionPlan.findUnique({
        where: { id: plan.id },
        include: { features: { orderBy: { createdAt: 'asc' } } },
      });
    });

    this.entitlements.invalidateAll();

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_INDEPENDENT_PLAN',
      entityType: 'SubscriptionPlan',
      entityId: planId,
      metadata: { code: existing.code, ...dto },
    });

    return {
      success: true,
      plan: updated
        ? { ...updated, featuresList: updated.features.map((f) => f.feature) }
        : updated,
      message: `Independent plan "${updated?.name || existing.name}" updated.`,
    };
  }

  async toggleIndependentPlanActive(
    planId: string,
    actorId: string,
    isActive: boolean,
  ) {
    const existing = await this.prisma.subscriptionPlan.findUnique({
      where: { id: planId },
    });
    if (!existing) throw new NotFoundException('Independent plan not found');
    if (existing.isDefaultFree && !isActive) {
      throw new BadRequestException('Cannot deactivate the default Free plan.');
    }

    const updated = await this.prisma.subscriptionPlan.update({
      where: { id: planId },
      data: { isActive: Boolean(isActive) },
    });

    this.entitlements.invalidateAll();

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: isActive
        ? 'SUPERADMIN_ENABLE_INDEPENDENT_PLAN'
        : 'SUPERADMIN_DEACTIVATE_INDEPENDENT_PLAN',
      entityType: 'SubscriptionPlan',
      entityId: planId,
      metadata: { code: existing.code },
    });

    return {
      success: true,
      plan: updated,
      message: isActive
        ? `Plan "${updated.name}" activated.`
        : `Plan "${updated.name}" deactivated.`,
    };
  }

  async assignIndependentPlan(
    actorId: string,
    dto: {
      planCode: SubscriptionPlanType;
      userIds?: string[];
      applyToAllIndependents?: boolean;
      billingCycle?: 'monthly' | 'yearly';
      startDate?: string;
      durationDays?: number;
      notes?: string;
    },
  ) {
    const planCode = String(dto.planCode || '').toLowerCase() as SubscriptionPlanType;
    if (!['free', 'premium', 'pro'].includes(planCode)) {
      throw new BadRequestException('planCode must be free, premium, or pro');
    }

    const targetWhere: any = {
      schoolId: null,
      role: { not: UserRole.SUPER_ADMIN },
    };

    if (dto.userIds && dto.userIds.length > 0) {
      targetWhere.id = { in: dto.userIds };
    } else if (!dto.applyToAllIndependents) {
      throw new BadRequestException(
        'Select independent learner(s) or choose "All Independent Learners".',
      );
    }

    const targets = await this.prisma.user.findMany({
      where: targetWhere,
      select: { id: true, email: true },
    });

    if (targets.length === 0) {
      throw new BadRequestException('No matching independent learners found.');
    }

    const startDate = dto.startDate ? new Date(dto.startDate) : new Date();
    const billingCycle: BillingCycle =
      dto.billingCycle === 'yearly' ? BillingCycle.yearly : BillingCycle.monthly;
    let endDate: Date | null = null;
    if (planCode !== 'free') {
      const days =
        Number(dto.durationDays) || (billingCycle === BillingCycle.yearly ? 365 : 30);
      endDate = new Date(startDate.getTime() + days * 86_400_000);
    }

    await this.prisma.user.updateMany({
      where: { id: { in: targets.map((t) => t.id) } },
      data: {
        plan: planCode,
        billingCycle: planCode === 'free' ? null : billingCycle,
        subscriptionStart: planCode === 'free' ? null : startDate,
        subscriptionEnd: endDate,
      },
    });

    for (const u of targets) {
      this.entitlements.invalidateUser(u.id);
      void this.notifications.dispatchNotification({
        userId: u.id,
        title: `💎 Subscription Plan Updated: ${planCode.toUpperCase()}`,
        body:
          planCode === 'free'
            ? 'Your independent account has been updated to the Free Starter tier.'
            : `SuperAdmin assigned you to ${planCode.toUpperCase()} (${billingCycle}) until ${endDate?.toLocaleDateString('en-GB')}.`,
        category: 'SYSTEM',
        deepLink: '/Plans',
        channels: { inApp: true, push: true, email: false },
      });
    }

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_ASSIGN_INDEPENDENT_PLAN',
      entityType: 'SubscriptionPlan',
      entityId: planCode,
      metadata: {
        assignedCount: targets.length,
        planCode,
        billingCycle,
        notes: dto.notes,
      },
    });

    return {
      success: true,
      assignedCount: targets.length,
      message: `Assigned "${planCode.toUpperCase()}" to ${targets.length} independent learner(s).`,
    };
  }

  async setIndependentCustomFeatures(
    userId: string,
    actorId: string,
    dto: { features: string[]; expiresAt?: string | null; notes?: string },
  ) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;

    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: {
        customFreeFeatures: dto.features || [],
        customFreeFeaturesExpiresAt: expiresAt,
      },
      select: {
        id: true,
        email: true,
        fullName: true,
        customFreeFeatures: true,
        customFreeFeaturesExpiresAt: true,
      },
    });

    this.entitlements.invalidateUser(userId);

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_INDEPENDENT_CUSTOM_FEATURES',
      entityType: 'User',
      entityId: userId,
      metadata: { features: dto.features, expiresAt, notes: dto.notes },
    });

    return {
      success: true,
      user: updated,
      independentEntitlements:
        await this.entitlements.getIndependentEntitlementSnapshot(userId),
      message: `Custom free features updated for ${user.fullName || user.email}.`,
    };
  }
  /**
   * The recommended pricing from the StudentSpark subscription guide, applied in one click.
   * dryRun (default) only lists what would change. Never flips the FREE LAUNCH MODE switches.
   */
  async applyRecommendedSetup(actorId: string, opts: { dryRun: boolean }) {
    await this.ensureDefaultIndependentPlans();
    const changes: string[] = [];

    // ---------- Independent learners: 3 tiers, fair-use caps (no truly unlimited AI)
    const independent = [
      {
        code: 'free',
        name: 'Free Starter',
        description: 'Try every study tool every day. Top up Spark Credits when you need more.',
        price: 0,
        yearlyPriceNaira: 0,
        addModules: ['PQ_PREDICTOR'],
        limits: { dailyNoteLimit: 1, dailyStudyPlanLimit: 1, dailyQuizLimit: 2, dailyPqLimit: 1, dailyAiTutorLimit: 10 },
        features: [
          '1 AI note summary a day',
          '2 AI quizzes and 1 past-question prediction a day',
          '1 study plan and 10 AI tutor messages a day',
          '3 free plays a day on each AI game; Speed Math unlimited',
          'Chats, communities and free e-library handouts',
        ],
      },
      {
        code: 'premium',
        name: 'Premium Scholar',
        description: 'Everything most students need for daily study.',
        price: 1000,
        yearlyPriceNaira: 10000,
        addModules: [],
        limits: { dailyNoteLimit: 5, dailyStudyPlanLimit: 3, dailyQuizLimit: 10, dailyPqLimit: 10, dailyAiTutorLimit: 50 },
        features: [
          '5 AI note summaries a day (scanned PDFs too)',
          '10 AI quizzes and 10 past-question predictions a day',
          '3 study plans and 50 AI tutor messages a day',
          'Unlimited games and group battles',
          'Yearly: 2 months free',
        ],
      },
      {
        code: 'pro',
        name: 'Pro Scholar',
        description: 'For heavy users and exam season.',
        price: 2500,
        yearlyPriceNaira: 25000,
        addModules: [],
        limits: { dailyNoteLimit: 15, dailyStudyPlanLimit: 10, dailyQuizLimit: 30, dailyPqLimit: 30, dailyAiTutorLimit: 150 },
        features: [
          '15 AI note summaries a day',
          '30 AI quizzes and 30 past-question predictions a day',
          '10 study plans and 150 AI tutor messages a day',
          'Unlimited games, bigger group battles, olympiads',
          'Yearly: 2 months free',
        ],
      },
    ];
    for (const plan of independent) {
      const current = await this.prisma.subscriptionPlan.findUnique({ where: { code: plan.code } });
      if (!current) {
        changes.push(`Independent plan "${plan.code}" not found (skipped).`);
        continue;
      }
      const modules = Array.from(new Set([...(current.enabledModules || []), ...plan.addModules]));
      changes.push(
        `Independent "${current.name}" -> "${plan.name}": N${plan.price.toLocaleString()}/month, N${plan.yearlyPriceNaira.toLocaleString()}/year; ` +
          `notes ${plan.limits.dailyNoteLimit}/day, quizzes ${plan.limits.dailyQuizLimit}/day, study plans ${plan.limits.dailyStudyPlanLimit}/day, ` +
          `PQ ${plan.limits.dailyPqLimit}/day, AI tutor ${plan.limits.dailyAiTutorLimit}/day`,
      );
      if (opts.dryRun) continue;
      await this.prisma.$transaction(async (tx) => {
        await tx.subscriptionPlan.update({
          where: { id: current.id },
          data: {
            name: plan.name,
            description: plan.description,
            price: plan.price,
            yearlyPriceNaira: plan.yearlyPriceNaira,
            enabledModules: modules,
            ...plan.limits,
          },
        });
        await tx.planFeature.deleteMany({ where: { planId: current.id } });
        await tx.planFeature.createMany({ data: plan.features.map((feature) => ({ planId: current.id, feature })) });
      });
    }

    // ---------- Schools: free starter + per-student-per-term tiers
    const starter: SchoolModule[] = ['CLASS_NOTES', 'ATTENDANCE', 'STUDY_COMMUNITIES', 'GAMES_ARCADE'];
    const standard: SchoolModule[] = [
      ...starter,
      'CBT_ASSESSMENTS',
      'AUTO_GRADING_REPORT_CARDS',
      'PARENT_TERMINAL_REPORTS',
      'FEE_COLLECTION',
      'ELIBRARY_MARKETPLACE',
    ];
    const premium: SchoolModule[] = [
      ...standard,
      'AI_STUDY_TOOLS',
      'EXAM_PAPER_GENERATOR',
      'INTER_SCHOOL_OLYMPIADS',
      'PROMOTIONS_ENGINE',
      'INSTITUTION_VACANCIES',
    ];
    const university: SchoolModule[] = [...premium, 'SUG_GOVERNANCE', 'COURSE_REP_PORTAL', 'LECTURER_ROYALTIES'];
    const tiers = [
      {
        code: 'STARTER_FREE',
        name: 'Starter (Free)',
        description: 'Get started free: notes, attendance, chats and games for up to 100 students.',
        institutionCategory: InstitutionCategory.ALL,
        isDefaultFree: true,
        pricingModel: 'FLAT',
        pricePerStudentPerTermNaira: 0,
        minBillableStudents: 0,
        maxStudentSeats: 100,
        maxStaffSeats: 15,
        trialDays: 0,
        enabledModules: starter,
      },
      {
        code: 'STANDARD_TERM',
        name: 'Standard',
        description: 'Run the school: CBT, report cards, parent reports, fee collection and e-library.',
        institutionCategory: InstitutionCategory.ALL,
        isDefaultFree: false,
        pricingModel: 'PER_STUDENT_TERM',
        pricePerStudentPerTermNaira: 500,
        minBillableStudents: 50,
        maxStudentSeats: 3000,
        maxStaffSeats: 300,
        trialDays: 30,
        enabledModules: standard,
      },
      {
        code: 'PREMIUM_TERM',
        name: 'Premium',
        description: 'Standard + AI study tools for every student, olympiads, promotions and vacancies.',
        institutionCategory: InstitutionCategory.ALL,
        isDefaultFree: false,
        pricingModel: 'PER_STUDENT_TERM',
        pricePerStudentPerTermNaira: 1000,
        minBillableStudents: 50,
        maxStudentSeats: 3000,
        maxStaffSeats: 300,
        trialDays: 30,
        enabledModules: premium,
      },
      {
        code: 'UNIVERSITY_TERM',
        name: 'University Complete',
        description: 'Premium + SUG governance, course reps and lecturer royalties for tertiary institutions.',
        institutionCategory: InstitutionCategory.TERTIARY,
        isDefaultFree: false,
        pricingModel: 'PER_STUDENT_TERM',
        pricePerStudentPerTermNaira: 800,
        minBillableStudents: 300,
        maxStudentSeats: 50000,
        maxStaffSeats: 3000,
        trialDays: 30,
        enabledModules: university,
      },
    ];
    for (const t of tiers) {
      const existing = await this.prisma.schoolSubscriptionTier.findUnique({ where: { code: t.code } });
      const priceText = t.isDefaultFree ? 'free' : `N${t.pricePerStudentPerTermNaira.toLocaleString()} per student per term (min ${t.minBillableStudents} students)`;
      changes.push(`${existing ? 'Update' : 'Create'} school plan "${t.name}": ${priceText}; ${t.enabledModules.length} modules; ${t.trialDays ? `${t.trialDays}-day trial` : 'no trial'}`);
      if (opts.dryRun) continue;
      const data = { ...t, monthlyPriceNaira: 0, yearlyPriceNaira: 0, isActive: true };
      if (existing) {
        const { code: _code, ...rest } = data;
        await this.prisma.schoolSubscriptionTier.update({ where: { id: existing.id }, data: rest });
        await this.prisma.school.updateMany({
          where: { tierId: existing.id },
          data: { enabledModules: t.enabledModules, maxSeats: t.maxStudentSeats },
        });
      } else {
        await this.prisma.schoolSubscriptionTier.create({ data });
      }
    }

    // ---------- Games: AI games get 3 free plays a day (then credits or a plan); cheap ones stay open
    const gameRules = {
      QUIZ: { enabled: true, subscribersOnly: true, freeDailyPlays: 3 },
      MEMORY_MATCH: { enabled: true, subscribersOnly: true, freeDailyPlays: 3 },
      CONCEPT_SCRAMBLE: { enabled: true, subscribersOnly: true, freeDailyPlays: 3 },
      ORDER_IT: { enabled: true, subscribersOnly: true, freeDailyPlays: 3 },
      TRUE_FALSE: { enabled: true, subscribersOnly: true, freeDailyPlays: 3 },
      SPEED_MATH: { enabled: true, subscribersOnly: false, freeDailyPlays: 0 },
      BATTLE_1V1: { enabled: true, subscribersOnly: false, freeDailyPlays: 0 },
      GROUP_BATTLE: { enabled: true, subscribersOnly: false, freeDailyPlays: 0 },
    };
    changes.push('Games: Quiz, Memory Match, Concept Scramble, Order It, True/False = 3 free plays a day, then Spark Credits or a plan. Speed Math, 1v1 and group battles stay open.');
    changes.push('Spark Credits: on. Packs N300 = 20, N700 = 50, N1,500 = 120. Costs: note 3, study plan 2, past-question upload 2, quiz 1, PQ 1, extra game 1, hint 1.');
    changes.push('Not changed: the FREE LAUNCH MODE switches. Flip them yourself when you are ready to charge.');

    if (!opts.dryRun) {
      await this.prisma.platformConfig.upsert({
        where: { key: 'GLOBAL' },
        update: {
          gameAccessJson: gameRules as any,
          creditsEnabled: true,
          creditPacksJson: DEFAULT_CREDIT_PACKS as any,
          creditCostsJson: DEFAULT_CREDIT_COSTS as any,
        },
        create: {
          key: 'GLOBAL',
          gameAccessJson: gameRules as any,
          creditsEnabled: true,
          creditPacksJson: DEFAULT_CREDIT_PACKS as any,
          creditCostsJson: DEFAULT_CREDIT_COSTS as any,
        },
      });
      this.credits?.invalidate();
      this.entitlements.invalidateAll();
      void this.auditLog.record({
        userId: actorId,
        actorRole: 'SUPER_ADMIN',
        action: 'SUPERADMIN_APPLY_RECOMMENDED_PRICING',
        entityType: 'PlatformConfig',
        entityId: 'GLOBAL',
        metadata: { changes },
      });
    }
    return { success: true, dryRun: opts.dryRun, changes };
  }
}
