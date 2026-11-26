import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  InstitutionType,
  OpportunityStatus,
  OpportunityTargetScope,
  SchoolVacancyAudience,
  SchoolVacancyType,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service.js';
import { AuditLogService } from '../audit-log/audit-log.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { sanitizeOpportunityRecord } from '../../common/utils/html-text.util.js';

@Injectable()
export class PortalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly auditLog: AuditLogService,
  ) {}

  /** Sanitizes opportunity fields and strips internal moderation/scraping notes from public responses. */
  private toPublicOpportunity<T extends Record<string, any>>(item: T) {
    const { aiVerificationNotes: _omit, ...publicItem } =
      sanitizeOpportunityRecord(item);
    return publicItem;
  }

  private async resolveCallerContext(userId: string) {
    if (!userId) {
      throw new UnauthorizedException('Authenticated user ID is required');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        schoolId: true,
        school: {
          select: { id: true, name: true, institutionType: true, isActive: true, logoUrl: true },
        },
        memberships: {
          orderBy: { isDefault: 'desc' },
          take: 1,
          include: {
            school: {
              select: { id: true, name: true, institutionType: true, isActive: true, logoUrl: true },
            },
          },
        },
      },
    });

    if (!user) throw new UnauthorizedException('User account not found');

    const activeMembership = user.memberships?.[0] || null;
    const school = activeMembership?.school || user.school || null;
    const effectiveRole = activeMembership?.role || user.role;
    const schoolId = school?.id || user.schoolId || null;
    const isTertiary =
      school?.institutionType === InstitutionType.UNIVERSITY ||
      school?.institutionType === InstitutionType.POLYTECHNIC;

    return {
      userId: user.id,
      role: effectiveRole,
      schoolId,
      schoolName: school?.name || null,
      schoolLogoUrl: school?.logoUrl || null,
      institutionType: school?.institutionType || null,
      isTertiary,
      isIndependent: !schoolId && effectiveRole !== UserRole.SUPER_ADMIN,
    };
  }

  private buildOpportunityVisibilityWhere(
    ctx: Awaited<ReturnType<PortalsService['resolveCallerContext']>>,
  ) {
    if (ctx.role === UserRole.SUPER_ADMIN) {
      return {};
    }
    if (ctx.isIndependent || !ctx.schoolId) {
      return {
        targetScope: {
          in: [
            OpportunityTargetScope.ALL,
            OpportunityTargetScope.INDEPENDENT_ONLY,
          ],
        },
      };
    }

    const categoryScope = ctx.isTertiary
      ? OpportunityTargetScope.TERTIARY_ONLY
      : OpportunityTargetScope.NON_TERTIARY_ONLY;

    return {
      OR: [
        {
          targetScope: {
            in: [OpportunityTargetScope.ALL, categoryScope],
          },
        },
        {
          AND: [
            { targetScope: OpportunityTargetScope.SPECIFIC_SCHOOLS },
            { targetSchoolIds: { has: ctx.schoolId } },
          ],
        },
      ],
    };
  }

  async getCuratedFeed(
    userId: string,
    query: { category?: string; search?: string; page?: number; limit?: number },
  ) {
    const ctx = await this.resolveCallerContext(userId);
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const visibilityWhere = this.buildOpportunityVisibilityWhere(ctx);
    const andClauses: any[] = [
      { status: OpportunityStatus.APPROVED },
      visibilityWhere,
    ];

    if (query.category && query.category !== 'ALL') {
      andClauses.push({ category: query.category });
    }

    if (query.search?.trim()) {
      const q = query.search.trim();
      andClauses.push({
        OR: [
          { title: { contains: q, mode: 'insensitive' } },
          { summary: { contains: q, mode: 'insensitive' } },
          { organizationName: { contains: q, mode: 'insensitive' } },
          { locationOrCountry: { contains: q, mode: 'insensitive' } },
        ],
      });
    }

    const where = { AND: andClauses };

    const [total, items] = await Promise.all([
      this.prisma.curatedOpportunity.count({ where }),
      this.prisma.curatedOpportunity.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ isPinned: 'desc' }, { publishedAt: 'desc' }, { createdAt: 'desc' }],
      }),
    ]);

    return {
      success: true,
      data: items.map((item) => this.toPublicOpportunity(item)),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getOpportunityDetail(userId: string, id: string) {
    const ctx = await this.resolveCallerContext(userId);
    const item = await this.prisma.curatedOpportunity.findUnique({
      where: { id },
    });

    if (!item || item.status !== OpportunityStatus.APPROVED) {
      throw new NotFoundException('Opportunity or article not found');
    }

    if (ctx.role !== UserRole.SUPER_ADMIN) {
      const visible =
        item.targetScope === OpportunityTargetScope.ALL ||
        (ctx.isIndependent &&
          item.targetScope === OpportunityTargetScope.INDEPENDENT_ONLY) ||
        (!ctx.isIndependent &&
          ctx.isTertiary &&
          item.targetScope === OpportunityTargetScope.TERTIARY_ONLY) ||
        (!ctx.isIndependent &&
          !ctx.isTertiary &&
          ctx.schoolId &&
          item.targetScope === OpportunityTargetScope.NON_TERTIARY_ONLY) ||
        (ctx.schoolId &&
          item.targetScope === OpportunityTargetScope.SPECIFIC_SCHOOLS &&
          item.targetSchoolIds.includes(ctx.schoolId));

      if (!visible) {
        throw new ForbiddenException(
          'This item is targeted to a different institution group.',
        );
      }
    }

    void this.prisma.curatedOpportunity
      .update({
        where: { id },
        data: { viewsCount: { increment: 1 } },
      })
      .catch(() => undefined);

    return {
      success: true,
      item: this.toPublicOpportunity({ ...item, viewsCount: item.viewsCount + 1 }),
    };
  }

  async trackApplyClick(userId: string, id: string) {
    await this.resolveCallerContext(userId);
    const updated = await this.prisma.curatedOpportunity.update({
      where: { id },
      data: { applyClicksCount: { increment: 1 } },
      select: { id: true, applyClicksCount: true, applyUrl: true },
    });
    return { success: true, ...updated };
  }

  // =========================================================================
  // INSTITUTION-LOCAL VACANCIES (Posted strictly by School Admin for their school)
  // =========================================================================
  async listSchoolVacancies(
    userId: string,
    query: { vacancyType?: string; includeInactive?: string },
  ) {
    const ctx = await this.resolveCallerContext(userId);
    if (!ctx.schoolId) {
      return {
        success: true,
        isInstitutional: false,
        schoolName: null,
        data: [],
      };
    }

    const where: any = { schoolId: ctx.schoolId };

    const isAdmin =
      ctx.role === UserRole.SCHOOL_ADMIN || ctx.role === UserRole.SUPER_ADMIN;
    if (!isAdmin || query.includeInactive !== 'true') {
      where.isActive = true;
    }

    if (query.vacancyType && query.vacancyType !== 'ALL') {
      where.vacancyType = query.vacancyType;
    }

    if (ctx.role === UserRole.STUDENT) {
      where.targetAudience = {
        in: [SchoolVacancyAudience.ALL_SCHOOL, SchoolVacancyAudience.STUDENTS_ONLY],
      };
    } else if (ctx.role === UserRole.TEACHER) {
      where.targetAudience = {
        in: [SchoolVacancyAudience.ALL_SCHOOL, SchoolVacancyAudience.STAFF_ONLY],
      };
    }

    const data = await this.prisma.schoolVacancy.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        school: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
        postedBy: { select: { id: true, fullName: true, role: true, avatarUrl: true } },
      },
    });

    return {
      success: true,
      isInstitutional: true,
      schoolName: ctx.schoolName,
      schoolLogoUrl: ctx.schoolLogoUrl,
      data,
    };
  }

  async createSchoolVacancy(
    userId: string,
    dto: {
      title: string;
      departmentOrUnit?: string;
      vacancyType?: SchoolVacancyType;
      description: string;
      requirements?: string;
      salaryOrStipend?: string;
      applicationEmailOrLink?: string;
      deadlineAt?: string;
      targetAudience?: SchoolVacancyAudience;
    },
  ) {
    const ctx = await this.resolveCallerContext(userId);
    if (!ctx.schoolId) {
      throw new ForbiddenException(
        'Only School Administrators belonging to an institution can post school vacancies.',
      );
    }

    if (!dto.title?.trim() || !dto.description?.trim()) {
      throw new BadRequestException('Vacancy title and description are required');
    }

    const vacancy = await this.prisma.schoolVacancy.create({
      data: {
        schoolId: ctx.schoolId,
        postedById: userId,
        title: dto.title.trim(),
        departmentOrUnit: dto.departmentOrUnit?.trim() || null,
        vacancyType: dto.vacancyType || SchoolVacancyType.TEACHING,
        description: dto.description.trim(),
        requirements: dto.requirements?.trim() || null,
        salaryOrStipend: dto.salaryOrStipend?.trim() || null,
        applicationEmailOrLink: dto.applicationEmailOrLink?.trim() || null,
        deadlineAt: dto.deadlineAt ? new Date(dto.deadlineAt) : null,
        targetAudience: dto.targetAudience || SchoolVacancyAudience.ALL_SCHOOL,
        isActive: true,
      },
    });

    // Notify eligible members strictly under this institution
    const roleFilter: UserRole[] =
      vacancy.targetAudience === SchoolVacancyAudience.STUDENTS_ONLY
        ? [UserRole.STUDENT]
        : vacancy.targetAudience === SchoolVacancyAudience.STAFF_ONLY
          ? [UserRole.TEACHER, UserRole.SCHOOL_FINANCE]
          : [UserRole.STUDENT, UserRole.TEACHER, UserRole.SCHOOL_FINANCE];

    const recipients = await this.prisma.membership.findMany({
      where: { schoolId: ctx.schoolId, role: { in: roleFilter }, status: 'ACTIVE' },
      select: { userId: true },
      take: 300,
    });

    for (const r of recipients) {
      void this.notifications.dispatchNotification({
        userId: r.userId,
        schoolId: ctx.schoolId,
        title: `💼 ${ctx.schoolName} Vacancy: ${vacancy.title}`,
        body: vacancy.description.slice(0, 160),
        category: 'SCHOOL',
        deepLink: '/opportunities?tab=vacancies',
        channels: { inApp: true, push: true, email: false },
      });
    }

    void this.auditLog.record({
      schoolId: ctx.schoolId,
      userId,
      actorRole: String(ctx.role),
      action: 'SCHOOL_ADMIN_CREATE_VACANCY',
      entityType: 'SchoolVacancy',
      entityId: vacancy.id,
      metadata: { title: vacancy.title, vacancyType: vacancy.vacancyType },
    });

    return {
      success: true,
      vacancy,
      message: `Vacancy "${vacancy.title}" published to ${ctx.schoolName}.`,
    };
  }

  async updateSchoolVacancy(
    userId: string,
    vacancyId: string,
    dto: Record<string, any>,
  ) {
    const ctx = await this.resolveCallerContext(userId);
    const existing = await this.prisma.schoolVacancy.findUnique({
      where: { id: vacancyId },
    });
    if (!existing) throw new NotFoundException('School vacancy not found');

    if (ctx.role !== UserRole.SUPER_ADMIN && existing.schoolId !== ctx.schoolId) {
      throw new ForbiddenException(
        'Cannot modify a vacancy belonging to another institution.',
      );
    }

    const updated = await this.prisma.schoolVacancy.update({
      where: { id: vacancyId },
      data: {
        ...(dto.title !== undefined ? { title: String(dto.title).trim() } : {}),
        ...(dto.departmentOrUnit !== undefined
          ? { departmentOrUnit: dto.departmentOrUnit }
          : {}),
        ...(dto.vacancyType !== undefined ? { vacancyType: dto.vacancyType } : {}),
        ...(dto.description !== undefined
          ? { description: String(dto.description).trim() }
          : {}),
        ...(dto.requirements !== undefined ? { requirements: dto.requirements } : {}),
        ...(dto.salaryOrStipend !== undefined
          ? { salaryOrStipend: dto.salaryOrStipend }
          : {}),
        ...(dto.applicationEmailOrLink !== undefined
          ? { applicationEmailOrLink: dto.applicationEmailOrLink }
          : {}),
        ...(dto.deadlineAt !== undefined
          ? { deadlineAt: dto.deadlineAt ? new Date(dto.deadlineAt) : null }
          : {}),
        ...(dto.targetAudience !== undefined
          ? { targetAudience: dto.targetAudience }
          : {}),
        ...(dto.isActive !== undefined ? { isActive: Boolean(dto.isActive) } : {}),
      },
    });

    return { success: true, vacancy: updated };
  }

  async deleteSchoolVacancy(userId: string, vacancyId: string) {
    const ctx = await this.resolveCallerContext(userId);
    const existing = await this.prisma.schoolVacancy.findUnique({
      where: { id: vacancyId },
    });
    if (!existing) throw new NotFoundException('School vacancy not found');

    if (ctx.role !== UserRole.SUPER_ADMIN && existing.schoolId !== ctx.schoolId) {
      throw new ForbiddenException(
        'Cannot delete a vacancy belonging to another institution.',
      );
    }

    await this.prisma.schoolVacancy.delete({ where: { id: vacancyId } });
    return { success: true, message: 'Vacancy deleted.' };
  }

  // =========================================================================
  // SUPERADMIN BROADCASTS RECEIVED BY INSTITUTION ADMINS
  // =========================================================================
  async listAdminBroadcasts(userId: string) {
    const ctx = await this.resolveCallerContext(userId);

    const where: any =
      ctx.role === UserRole.SUPER_ADMIN
        ? {}
        : {
            OR: [
              { targetScope: 'ALL_ADMINS' },
              {
                targetScope: ctx.isTertiary
                  ? 'TERTIARY_ADMINS'
                  : 'NON_TERTIARY_ADMINS',
              },
              ...(ctx.schoolId
                ? [
                    {
                      AND: [
                        { targetScope: 'SPECIFIC_SCHOOLS' },
                        { targetSchoolIds: { has: ctx.schoolId } },
                      ],
                    },
                  ]
                : []),
            ],
          };

    const broadcasts = await this.prisma.superAdminBroadcast.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 30,
      include: {
        sender: { select: { id: true, fullName: true } },
      },
    });

    return {
      success: true,
      broadcasts,
    };
  }
}
