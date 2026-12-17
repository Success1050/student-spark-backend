import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  InstitutionType,
  MembershipStatus,
  SchoolModule,
  SchoolSubscriptionStatus,
  UserRole,
} from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { randomBytes, randomUUID } from 'crypto';
import { StorageService } from '../../storage/storage.service.js';
import { generateInitialPassword, requireDeliverableEmail } from '../../../common/utils/credentials.util.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { AuditLogService } from '../../audit-log/audit-log.service.js';
import { EmailNotificationProvider } from '../../notifications/providers/email-notification.provider.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import { SchoolEntitlementsService } from '../../entitlements/school-entitlements.service.js';
import { schoolAcademicCache } from '../../assessments-grading/school-academic-cache.js';

const TERMINOLOGY_BY_TYPE: Record<string, Record<string, string>> = {
  UNIVERSITY: {
    unitLabel: 'Faculty / College',
    departmentLabel: 'Department',
    levelLabel: 'Level',
    courseLabel: 'Course',
    educatorLabel: 'Lecturer',
    studentIdLabel: 'Matriculation No',
    periodLabel: 'Semester',
    degreeOrCertificateLabel: 'Degree',
  },
  POLYTECHNIC: {
    unitLabel: 'School / Faculty',
    departmentLabel: 'Department',
    levelLabel: 'Programme & Level',
    courseLabel: 'Course',
    educatorLabel: 'Lecturer',
    studentIdLabel: 'Matriculation No',
    periodLabel: 'Semester',
    degreeOrCertificateLabel: 'Diploma / HND',
  },
  SECONDARY: {
    unitLabel: 'Section',
    departmentLabel: 'Department',
    levelLabel: 'Class & Arm',
    courseLabel: 'Subject',
    educatorLabel: 'Teacher',
    studentIdLabel: 'Admission No',
    periodLabel: 'Term',
    degreeOrCertificateLabel: 'Report Card',
  },
  OTHER: {
    unitLabel: 'Division',
    departmentLabel: 'Department',
    levelLabel: 'Cohort / Level',
    courseLabel: 'Module / Course',
    educatorLabel: 'Instructor',
    studentIdLabel: 'Student ID',
    periodLabel: 'Term',
    degreeOrCertificateLabel: 'Certificate',
  },
};

export interface OnboardInstitutionDto {
  name: string;
  institutionType: InstitutionType;
  schoolCode?: string;
  address?: string;
  contactEmail?: string;
  contactPhone?: string;
  primaryColor?: string;
  secondaryColor?: string;
  tierId?: string;
  billingCycle?: 'free' | 'monthly' | 'yearly';
  subscriptionStart?: string;
  subscriptionEnd?: string;
  customFreeModules?: SchoolModule[];
  initialSessionName?: string;
  initialTermName?: string;
  adminFullName: string;
  adminEmail: string;
  /** Optional hosted URLs from POST /super-admin/uploads/image */
  logoUrl?: string;
  adminAvatarUrl?: string;
  adminPassword?: string;
  includeFinanceOfficer?: boolean;
  financeFullName?: string;
  financeEmail?: string;
  financePassword?: string;
}

@Injectable()
export class SuperAdminInstitutionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: SchoolEntitlementsService,
    private readonly auditLog: AuditLogService,
    private readonly emailProvider: EmailNotificationProvider,
    private readonly notifications: NotificationsService,
    private readonly storage: StorageService,
  ) {}

  private static readonly SAFE_IMAGE_URL = /^https:\/\/res\.cloudinary\.com\//i;

  private cleanImageUrl(url?: string | null): string | null {
    const trimmed = (url || '').trim();
    return trimmed && SuperAdminInstitutionsService.SAFE_IMAGE_URL.test(trimmed) ? trimmed : null;
  }

  async uploadOnboardingImage(
    file: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
    kind: 'logo' | 'avatar',
  ) {
    const url = await this.storage.uploadProfileImage(
      file,
      kind === 'logo' ? 'school-logos' : 'avatars',
      `onboard_${kind}_${randomUUID().slice(0, 8)}`,
    );
    return { success: true, url };
  }

  async updateInstitutionLogo(
    schoolId: string,
    actorId: string,
    file: { buffer?: Buffer; mimetype?: string; size?: number } | undefined | null,
  ) {
    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { id: true } });
    if (!school) throw new NotFoundException('Institution not found');
    const logoUrl =
      file === null
        ? null
        : await this.storage.uploadProfileImage(file, 'school-logos', `school_${schoolId}`);
    await this.prisma.school.update({ where: { id: schoolId }, data: { logoUrl } });
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: logoUrl ? 'SUPERADMIN_UPDATE_SCHOOL_LOGO' : 'SUPERADMIN_REMOVE_SCHOOL_LOGO',
      entityType: 'School',
      entityId: schoolId,
    });
    return { success: true, logoUrl };
  }

  async updateUserAvatar(
    userId: string,
    actorId: string,
    file: { buffer?: Buffer; mimetype?: string; size?: number } | undefined | null,
  ) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new NotFoundException('User not found');
    const avatarUrl =
      file === null ? null : await this.storage.uploadProfileImage(file, 'avatars', `user_${userId}`);
    await this.prisma.user.update({ where: { id: userId }, data: { avatarUrl } });
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: avatarUrl ? 'SUPERADMIN_UPDATE_USER_PHOTO' : 'SUPERADMIN_REMOVE_USER_PHOTO',
      entityType: 'User',
      entityId: userId,
    });
    return { success: true, avatarUrl };
  }

  private generateReadableTempPassword(): string {
    // Cryptographically random (was Math.random), unique per account.
    return generateInitialPassword();
  }

  private buildSchoolSlug(name: string): string {
    return (
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 42) || `school-${Date.now().toString(36)}`
    );
  }

  private buildAutoSchoolCode(name: string): string {
    const words = name
      .replace(/[^a-zA-Z0-9\s]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    let prefix = '';
    if (words.length >= 2) {
      prefix = words
        .slice(0, 4)
        .map((w) => w[0])
        .join('')
        .toUpperCase();
    } else if (words.length === 1) {
      prefix = words[0].slice(0, 4).toUpperCase();
    } else {
      prefix = 'SCH';
    }
    const rand = Math.floor(100 + Math.random() * 900);
    return `${prefix}-${rand}`;
  }

  private async sendCredentialHandoverEmail(params: {
    to: string;
    recipientName: string;
    roleTitle: string;
    schoolName: string;
    schoolCode: string;
    institutionType: string;
    loginId: string;
    temporaryPassword: string;
    masterSecretKey: string;
    tierName: string;
  }) {
    const html = this.emailProvider.buildBrandedEmailHtml({
      recipientName: params.recipientName,
      title: `Your Institution Portal Is Live — ${params.schoolName}`,
      category: `INSTITUTION ONBOARDING • ${params.roleTitle}`,
      body: [
        `Your institution (${params.schoolName} — ${params.institutionType}) has been onboarded onto StudentSpark 2.0.`,
        ``,
        `Portal Login Credentials (${params.roleTitle}):`,
        `• Institution Code: ${params.schoolCode}`,
        `• Staff / Admin ID: ${params.loginId}`,
        `• Email Address: ${params.to}`,
        `• Temporary Password: ${params.temporaryPassword}`,
        `• Subscription Plan: ${params.tierName}`,
        ...(params.roleTitle === 'School Administrator'
          ? [`• Institution Master Secret Key: ${params.masterSecretKey} (Keep confidential)`]
          : []),
        ``,
        `How to Sign In:`,
        `1. Open StudentSpark -> Switch to "Campus Portal" tab.`,
        `2. Enter School Code (${params.schoolCode}), your Email or Login ID (${params.loginId}), and Temporary Password above.`,
        `3. Verify the 6-digit OTP sent to this email and set your permanent password immediately.`,
      ].join('\n'),
    });

    await this.emailProvider
      .sendEmail({
        to: params.to,
        subject: `🎓 Welcome to StudentSpark: ${params.schoolName} Portal Credentials (${params.schoolCode})`,
        html,
      })
      .catch(() => undefined);
  }

  async listInstitutions(query: {
    search?: string;
    category?: string;
    institutionType?: string;
    status?: string;
    tierId?: string;
    sortBy?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: any = {};

    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { schoolCode: { contains: q, mode: 'insensitive' } },
        { slug: { contains: q, mode: 'insensitive' } },
        { contactEmail: { contains: q, mode: 'insensitive' } },
      ];
    }

    if (query.institutionType && query.institutionType !== 'ALL') {
      where.institutionType = query.institutionType;
    } else if (query.category === 'TERTIARY') {
      where.institutionType = { in: ['UNIVERSITY', 'POLYTECHNIC'] };
    } else if (query.category === 'NON_TERTIARY') {
      where.institutionType = { in: ['SECONDARY', 'OTHER'] };
    }

    if (query.status === 'ACTIVE') {
      where.isActive = true;
      where.subscriptionStatus = { not: 'SUSPENDED' };
    } else if (query.status === 'SUSPENDED') {
      where.OR = [
        ...(where.OR ? [{ OR: where.OR }] : []),
        { isActive: false },
        { subscriptionStatus: 'SUSPENDED' },
      ];
      if (where.OR && query.search?.trim()) {
        // Combine cleanly with AND
        delete where.OR;
        const q = query.search.trim();
        where.AND = [
          {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { schoolCode: { contains: q, mode: 'insensitive' } },
              { slug: { contains: q, mode: 'insensitive' } },
              { contactEmail: { contains: q, mode: 'insensitive' } },
            ],
          },
          { OR: [{ isActive: false }, { subscriptionStatus: 'SUSPENDED' }] },
        ];
      }
    } else if (query.status === 'EXPIRED') {
      where.subscriptionStatus = 'EXPIRED';
    }

    if (query.tierId) {
      where.tierId = query.tierId;
    }

    let orderBy: any = { createdAt: 'desc' };
    if (query.sortBy === 'RATING') orderBy = { ratingScore: 'desc' };
    else if (query.sortBy === 'NAME') orderBy = { name: 'asc' };
    else if (query.sortBy === 'USERS') orderBy = { users: { _count: 'desc' } };
    else if (query.sortBy === 'OLDEST') orderBy = { createdAt: 'asc' };

    const [total, schools, groupedTypes] = await Promise.all([
      this.prisma.school.count({ where }),
      this.prisma.school.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          tier: {
            select: {
              id: true,
              code: true,
              name: true,
              isDefaultFree: true,
              monthlyPriceNaira: true,
              yearlyPriceNaira: true,
              institutionCategory: true,
            },
          },
          _count: {
            select: {
              users: true,
              studentProfiles: true,
              teacherProfiles: true,
              classes: true,
              departments: true,
            },
          },
        },
      }),
      this.prisma.school.groupBy({
        by: ['institutionType'],
        _count: { id: true },
      }),
    ]);

    const byType: Record<string, number> = { UNIVERSITY: 0, POLYTECHNIC: 0, SECONDARY: 0, OTHER: 0 };
    for (const row of groupedTypes) {
      byType[row.institutionType] = row._count.id;
    }
    const categoryCounts = {
      tertiary: byType.UNIVERSITY + byType.POLYTECHNIC,
      nonTertiary: byType.SECONDARY + byType.OTHER,
      total:
        byType.UNIVERSITY +
        byType.POLYTECHNIC +
        byType.SECONDARY +
        byType.OTHER,
      byType,
    };

    const enriched = await Promise.all(
      schools.map(async (s) => {
        const snap = await this.entitlements.getSchoolEntitlementSnapshot(s.id);
        return {
          ...s,
          masterSecretKey: undefined,
          hasMasterSecretKey: Boolean(s.masterSecretKey),
          entitlements: snap,
        };
      }),
    );

    return {
      success: true,
      data: enriched,
      categoryCounts,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * End-to-end Institution Creation & Admin Credential Handover from Web SuperAdmin Portal.
   */
  async onboardInstitution(actorId: string, dto: OnboardInstitutionDto) {
    const name = dto.name?.trim();
    const adminEmail = dto.adminEmail?.trim().toLowerCase();
    const adminFullName = dto.adminFullName?.trim();

    if (!name || !adminEmail || !adminFullName) {
      throw new BadRequestException(
        'Institution name, primary Admin full name, and Admin email are required',
      );
    }
    // Admins sign in with an emailed code, so the address must be a real inbox (e.g. Gmail).
    requireDeliverableEmail(adminEmail, 'School admin email');

    const institutionType = dto.institutionType || InstitutionType.SECONDARY;
    const isTertiary =
      institutionType === InstitutionType.UNIVERSITY ||
      institutionType === InstitutionType.POLYTECHNIC;

    const existingAdmin = await this.prisma.user.findUnique({
      where: { email: adminEmail },
    });
    if (existingAdmin) {
      throw new ConflictException(
        `A user with email "${adminEmail}" already exists.`,
      );
    }

    const financeEmail = dto.includeFinanceOfficer
      ? dto.financeEmail?.trim().toLowerCase()
      : undefined;

    if (dto.includeFinanceOfficer) {
      if (financeEmail) requireDeliverableEmail(financeEmail, 'Bursar email');
      if (!financeEmail || !dto.financeFullName?.trim()) {
        throw new BadRequestException(
          'Finance officer full name and email are required when adding a bursar account',
        );
      }
      if (financeEmail === adminEmail) {
        throw new BadRequestException(
          'Admin email and Finance Officer email must be different.',
        );
      }
      const existingFinance = await this.prisma.user.findUnique({
        where: { email: financeEmail },
      });
      if (existingFinance) {
        throw new ConflictException(
          `A user with email "${financeEmail}" already exists.`,
        );
      }
    }

    let schoolCode = dto.schoolCode?.trim().toUpperCase().replace(/\s+/g, '-');
    if (!schoolCode) {
      schoolCode = this.buildAutoSchoolCode(name);
    }

    const codeCollision = await this.prisma.school.findUnique({
      where: { schoolCode },
    });
    if (codeCollision) {
      throw new ConflictException(
        `Institution code "${schoolCode}" is already taken.`,
      );
    }

    let slug = this.buildSchoolSlug(name);
    const slugExists = await this.prisma.school.findUnique({ where: { slug } });
    if (slugExists) {
      slug = `${slug}-${randomUUID().slice(0, 4)}`;
    }

    // Resolve Subscription Tier (requested or category default Free)
    let tier = dto.tierId
      ? await this.prisma.schoolSubscriptionTier.findUnique({
          where: { id: dto.tierId },
        })
      : null;

    if (!tier) {
      tier = await this.prisma.schoolSubscriptionTier.findFirst({
        where: {
          isDefaultFree: true,
          isActive: true,
          institutionCategory: {
            in: [isTertiary ? 'TERTIARY' : 'NON_TERTIARY', 'ALL'],
          },
        },
        orderBy: { createdAt: 'asc' },
      });
    }

    // No plan: leave the list empty so the school follows the live Default Free plan.
    const enabledModules: SchoolModule[] = tier?.enabledModules || [];
    const billingCycle =
      dto.billingCycle || (tier?.isDefaultFree || !tier ? 'free' : 'monthly');

    const subscriptionStart = dto.subscriptionStart
      ? new Date(dto.subscriptionStart)
      : new Date();
    let subscriptionEnd: Date | null = dto.subscriptionEnd
      ? new Date(dto.subscriptionEnd)
      : null;
    if (!subscriptionEnd && tier && !tier.isDefaultFree) {
      const days = billingCycle === 'yearly' ? 365 : 30;
      subscriptionEnd = new Date(
        subscriptionStart.getTime() + days * 86_400_000,
      );
    }

    const masterSecretKey = `SSP-${schoolCode.slice(0, 6)}-${randomBytes(4)
      .toString('hex')
      .toUpperCase()}`;

    const tempAdminPassword =
      dto.adminPassword?.trim() || this.generateReadableTempPassword();
    const adminPasswordHash = await bcrypt.hash(tempAdminPassword, 10);
    const adminLoginId = `ADM-${schoolCode}`;

    const tempFinancePassword = dto.includeFinanceOfficer
      ? dto.financePassword?.trim() || this.generateReadableTempPassword()
      : null;
    const financePasswordHash = tempFinancePassword
      ? await bcrypt.hash(tempFinancePassword, 10)
      : null;
    const financeLoginId = dto.includeFinanceOfficer
      ? `BUR-${schoolCode}`
      : null;

    const sessionName = dto.initialSessionName?.trim() || '2026/2027 Session';
    const termName =
      dto.initialTermName?.trim() ||
      (isTertiary ? 'First Semester' : 'First Term');

    const created = await this.prisma.$transaction(async (tx) => {
      const school = await tx.school.create({
        data: {
          name,
          slug,
          schoolCode,
          institutionType,
          address: dto.address?.trim() || null,
          contactEmail: dto.contactEmail?.trim().toLowerCase() || adminEmail,
          contactPhone: dto.contactPhone?.trim() || null,
          primaryColor: dto.primaryColor || '#4F46E5',
          secondaryColor: dto.secondaryColor || '#0F172A',
          logoUrl: this.cleanImageUrl(dto.logoUrl),
          tierId: tier?.id || null,
          enabledModules,
          customFreeModules: dto.customFreeModules || [],
          maxSeats: tier?.maxStudentSeats || 200,
          billingCycle,
          subscriptionStatus: SchoolSubscriptionStatus.ACTIVE,
          subscriptionStart,
          subscriptionEnd,
          isActive: true,
          masterSecretKey,
          secretKeyCreatedAt: new Date(),
          terminologyConfig:
            TERMINOLOGY_BY_TYPE[institutionType] ||
            TERMINOLOGY_BY_TYPE.SECONDARY,
        },
        include: { tier: true },
      });

      const academicSession = await tx.academicSession.create({
        data: {
          schoolId: school.id,
          name: sessionName,
          isCurrent: true,
        },
      });

      await tx.academicTerm.create({
        data: {
          sessionId: academicSession.id,
          name: termName,
          isCurrent: true,
          isEnabled: true,
          isClosed: false,
          startDate: new Date(),
        },
      });

      const adminUser = await tx.user.create({
        data: {
          email: adminEmail,
          passwordHash: adminPasswordHash,
          fullName: adminFullName,
          username: adminFullName.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
          role: UserRole.SCHOOL_ADMIN,
          schoolId: school.id,
          avatarUrl: this.cleanImageUrl(dto.adminAvatarUrl),
          loginId: adminLoginId,
          mustChangePassword: true,
          referralCode: `SPARK-ADM-${randomUUID().slice(0, 6).toUpperCase()}`,
          wallet: {
            create: {
              availableBalanceKobo: 0,
              pendingBalanceKobo: 0,
              totalWithdrawnKobo: 0,
            },
          },
        },
      });

      await tx.membership.create({
        data: {
          userId: adminUser.id,
          schoolId: school.id,
          role: UserRole.SCHOOL_ADMIN,
          loginId: adminLoginId,
          status: MembershipStatus.ACTIVE,
          isDefault: true,
          mustChangePassword: true,
        },
      });

      let financeUser: { id: string; email: string; fullName: string | null } | null =
        null;
      if (
        dto.includeFinanceOfficer &&
        financeEmail &&
        financePasswordHash &&
        financeLoginId
      ) {
        financeUser = await tx.user.create({
          data: {
            email: financeEmail,
            passwordHash: financePasswordHash,
            fullName: dto.financeFullName!.trim(),
            username: dto.financeFullName!
              .trim()
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '_'),
            role: UserRole.SCHOOL_FINANCE,
            schoolId: school.id,
            loginId: financeLoginId,
            mustChangePassword: true,
            referralCode: `SPARK-BUR-${randomUUID().slice(0, 6).toUpperCase()}`,
            wallet: {
              create: {
                availableBalanceKobo: 0,
                pendingBalanceKobo: 0,
                totalWithdrawnKobo: 0,
              },
            },
          },
        });

        await tx.membership.create({
          data: {
            userId: financeUser.id,
            schoolId: school.id,
            role: UserRole.SCHOOL_FINANCE,
            loginId: financeLoginId,
            status: MembershipStatus.ACTIVE,
            isDefault: true,
            mustChangePassword: true,
          },
        });
      }

      const amountPaidNaira =
        !tier || tier.isDefaultFree || billingCycle === 'free'
          ? 0
          : billingCycle === 'yearly'
            ? tier.yearlyPriceNaira
            : tier.monthlyPriceNaira;

      await tx.schoolSubscriptionHistory.create({
        data: {
          schoolId: school.id,
          newTierId: tier?.id || null,
          action: 'CREATED',
          amountPaidNaira,
          startDate: subscriptionStart,
          endDate: subscriptionEnd,
          performedById: actorId,
          notes: `Onboarded ${name} onto ${tier?.name || 'Free Starter'} plan.`,
        },
      });

      return { school, adminUser, financeUser };
    });
    schoolAcademicCache.invalidate(created.school.id);

    const tierName = created.school.tier?.name || 'Free Starter';

    // Dispatch branded Credentials Handover Emails
    void this.sendCredentialHandoverEmail({
      to: adminEmail,
      recipientName: adminFullName,
      roleTitle: 'School Administrator',
      schoolName: created.school.name,
      schoolCode: created.school.schoolCode,
      institutionType: created.school.institutionType,
      loginId: adminLoginId,
      temporaryPassword: tempAdminPassword,
      masterSecretKey,
      tierName,
    });

    if (created.financeUser && financeEmail && tempFinancePassword && financeLoginId) {
      void this.sendCredentialHandoverEmail({
        to: financeEmail,
        recipientName: created.financeUser.fullName || 'Finance Officer',
        roleTitle: 'School Bursar / Finance Officer',
        schoolName: created.school.name,
        schoolCode: created.school.schoolCode,
        institutionType: created.school.institutionType,
        loginId: financeLoginId,
        temporaryPassword: tempFinancePassword,
        masterSecretKey,
        tierName,
      });
    }

    void this.auditLog.record({
      schoolId: created.school.id,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_ONBOARD_INSTITUTION',
      entityType: 'School',
      entityId: created.school.id,
      metadata: {
        name: created.school.name,
        schoolCode: created.school.schoolCode,
        institutionType: created.school.institutionType,
        tierName,
        adminEmail,
        includeFinanceOfficer: Boolean(dto.includeFinanceOfficer),
      },
    });

    return {
      success: true,
      message: `${created.school.name} onboarded successfully. Credentials dispatched via email.`,
      school: {
        ...created.school,
        masterSecretKey: undefined,
      },
      credentialsHandover: {
        schoolName: created.school.name,
        schoolCode: created.school.schoolCode,
        slug: created.school.slug,
        institutionType: created.school.institutionType,
        masterSecretKey,
        tierName,
        admin: {
          id: created.adminUser.id,
          fullName: adminFullName,
          email: adminEmail,
          loginId: adminLoginId,
          temporaryPassword: tempAdminPassword,
          role: 'SCHOOL_ADMIN',
        },
        financeOfficer: created.financeUser
          ? {
              id: created.financeUser.id,
              fullName: created.financeUser.fullName,
              email: financeEmail,
              loginId: financeLoginId,
              temporaryPassword: tempFinancePassword,
              role: 'SCHOOL_FINANCE',
            }
          : null,
        emailDispatched: true,
      },
    };
  }

  async resendInstitutionCredentials(
    schoolId: string,
    actorId: string,
    dto: { resetPassword?: boolean; targetUserId?: string },
  ) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      include: { tier: true },
    });
    if (!school) throw new NotFoundException('Institution not found');

    const membership = await this.prisma.membership.findFirst({
      where: {
        schoolId,
        ...(dto.targetUserId
          ? { userId: dto.targetUserId }
          : { role: { in: [UserRole.SCHOOL_ADMIN, UserRole.SCHOOL_FINANCE] } }),
      },
      orderBy: { createdAt: 'asc' },
      include: { user: true },
    });

    if (!membership || !membership.user) {
      throw new NotFoundException(
        'No School Admin or Finance officer found for this institution',
      );
    }

    let temporaryPassword: string | null = null;
    if (dto.resetPassword !== false) {
      temporaryPassword = this.generateReadableTempPassword();
      const hash = await bcrypt.hash(temporaryPassword, 10);
      await this.prisma.$transaction([
        this.prisma.user.update({
          where: { id: membership.userId },
          data: { passwordHash: hash, mustChangePassword: true },
        }),
        this.prisma.membership.update({
          where: { id: membership.id },
          data: { mustChangePassword: true },
        }),
      ]);
    }

    const loginId = membership.loginId || membership.user.loginId || `ADM-${school.schoolCode}`;

    await this.sendCredentialHandoverEmail({
      to: membership.user.email,
      recipientName: membership.user.fullName || 'Administrator',
      roleTitle:
        membership.role === UserRole.SCHOOL_FINANCE
          ? 'School Bursar / Finance Officer'
          : 'School Administrator',
      schoolName: school.name,
      schoolCode: school.schoolCode,
      institutionType: school.institutionType,
      loginId,
      temporaryPassword:
        temporaryPassword || '[Unchanged — Use your existing password]',
      masterSecretKey: school.masterSecretKey || 'Not generated',
      tierName: school.tier?.name || 'Free Starter',
    });

    void this.auditLog.record({
      schoolId,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_RESEND_CREDENTIALS',
      entityType: 'School',
      entityId: schoolId,
      metadata: {
        targetUserId: membership.userId,
        email: membership.user.email,
        passwordReset: dto.resetPassword !== false,
      },
    });

    return {
      success: true,
      message: `Credentials handover sent to ${membership.user.email}`,
      credentialsHandover: {
        schoolName: school.name,
        schoolCode: school.schoolCode,
        masterSecretKey: school.masterSecretKey,
        admin: {
          id: membership.userId,
          fullName: membership.user.fullName,
          email: membership.user.email,
          loginId,
          role: membership.role,
          temporaryPassword,
        },
      },
    };
  }

  async regenerateMasterKey(schoolId: string, actorId: string) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
    });
    if (!school) throw new NotFoundException('Institution not found');

    const newKey = `SSP-${school.schoolCode.slice(0, 6)}-${randomBytes(4)
      .toString('hex')
      .toUpperCase()}`;

    await this.prisma.school.update({
      where: { id: schoolId },
      data: {
        masterSecretKey: newKey,
        secretKeyCreatedAt: new Date(),
      },
    });

    void this.auditLog.record({
      schoolId,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_ROTATE_MASTER_KEY',
      entityType: 'School',
      entityId: schoolId,
    });

    return {
      success: true,
      masterSecretKey: newKey,
      message: 'Institution master secret key rotated successfully.',
    };
  }

  async getInstitutionDetails(schoolId: string) {
    const [
      school,
      entitlements,
      unitsCount,
      departmentsCount,
      classesCount,
      subjectsCount,
      marketplaceCount,
      vacanciesCount,
      teacherProfiles,
      studentProfiles,
      adminMemberships,
      subscriptionHistory,
      auditLogs,
      gradeGroups,
      parentChildLinks,
      circularsCount,
      schoolAdsCount,
      admissionApplicationsCount,
    ] = await Promise.all([
      this.prisma.school.findUnique({
        where: { id: schoolId },
        include: { tier: true },
      }),
      this.entitlements.getSchoolEntitlementSnapshot(schoolId),
      this.prisma.academicUnit.count({ where: { schoolId } }),
      this.prisma.department.count({ where: { schoolId } }),
      this.prisma.schoolClass.count({ where: { schoolId } }),
      this.prisma.schoolSubject.count({ where: { schoolId } }),
      this.prisma.marketplaceItem.count({ where: { schoolId, status: { not: 'REMOVED' } } }),
      this.prisma.schoolVacancy.count({ where: { schoolId } }),
      this.prisma.teacherProfile.findMany({
        where: { schoolId },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              loginId: true,
              avatarUrl: true,
              lastLoginAt: true,
              createdAt: true,
            },
          },
          department: { select: { id: true, name: true, code: true } },
          _count: { select: { assignedClasses: true, assignedSubjects: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.studentProfile.findMany({
        where: { schoolId },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              loginId: true,
              avatarUrl: true,
              xpPoints: true,
              streak: true,
              lastLoginAt: true,
              createdAt: true,
            },
          },
          department: { select: { id: true, name: true, code: true } },
          schoolClass: { select: { id: true, name: true, levelCode: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.membership.findMany({
        where: {
          schoolId,
          role: { in: [UserRole.SCHOOL_ADMIN, UserRole.SCHOOL_FINANCE] },
        },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              loginId: true,
              lastLoginAt: true,
              mustChangePassword: true,
              createdAt: true,
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.schoolSubscriptionHistory.findMany({
        where: { schoolId },
        orderBy: { createdAt: 'desc' },
        take: 20,
        include: {
          previousTier: { select: { name: true, code: true } },
          newTier: { select: { name: true, code: true } },
        },
      }),
      this.prisma.auditLog.findMany({
        where: { schoolId },
        orderBy: { createdAt: 'desc' },
        take: 25,
        include: {
          user: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
        },
      }),
      this.prisma.studentSubjectGrade.groupBy({
        by: ['studentId'],
        where: { schoolId },
        _avg: { totalScore: true },
        _count: { id: true },
      }),
      this.prisma.parentChildLink.findMany({
        where: { schoolId },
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
                  schoolClass: { select: { name: true } },
                  department: { select: { name: true } },
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.schoolCircular.count({ where: { schoolId } }),
      this.prisma.schoolAdCampaign.count({ where: { schoolId } }),
      this.prisma.admissionApplication.count({ where: { schoolId } }),
    ]);

    if (!school) {
      throw new NotFoundException(`Institution ${schoolId} not found`);
    }

    const gradeAvgMap = new Map<string, { avgScore: number; subjectsCount: number }>();
    for (const g of gradeGroups) {
      gradeAvgMap.set(g.studentId, {
        avgScore: Number(Number(g._avg.totalScore || 0).toFixed(1)),
        subjectsCount: g._count.id,
      });
    }

    const enrichedStudents = studentProfiles.map((sp) => {
      const academic = gradeAvgMap.get(sp.userId);
      return {
        profileId: sp.id,
        userId: sp.userId,
        fullName: sp.user.fullName || sp.user.email,
        email: sp.user.email,
        avatarUrl: sp.user.avatarUrl ?? null,
        matricOrAdmissionNo: sp.matricOrAdmissionNo || sp.user.loginId || 'N/A',
        level: sp.level,
        cgpa: sp.cgpa,
        avgScore: academic?.avgScore ?? null,
        subjectsGraded: academic?.subjectsCount ?? 0,
        xpPoints: sp.user.xpPoints,
        streak: sp.user.streak,
        academicStatus: sp.academicStatus,
        isCourseRep: sp.isCourseRep,
        department: sp.department,
        schoolClass: sp.schoolClass,
        lastLoginAt: sp.user.lastLoginAt,
        createdAt: sp.createdAt,
      };
    });

    const topStudents = [...enrichedStudents]
      .sort((a, b) => {
        const scoreA = a.avgScore ?? a.cgpa * 20;
        const scoreB = b.avgScore ?? b.cgpa * 20;
        if (scoreB !== scoreA) return scoreB - scoreA;
        return (b.xpPoints || 0) - (a.xpPoints || 0);
      })
      .slice(0, 10);

    // Seats shown in the dossier = the plan's (or default free plan's) limit, same as the school admin sees.
    const seatLimits = await this.entitlements.getSeatLimits(schoolId).catch(() => null);
    return {
      success: true,
      school: {
        ...school,
        maxSeats: seatLimits?.students ?? school.maxSeats,
        masterSecretKey: school.masterSecretKey,
      },
      entitlements,
      counts: {
        unitsCount,
        departmentsCount,
        classesCount,
        subjectsCount,
        teachersCount: teacherProfiles.length,
        studentsCount: studentProfiles.length,
        adminsCount: adminMemberships.length,
        parentsCount: new Set(parentChildLinks.map((l) => l.parentId)).size,
        parentLinksCount: parentChildLinks.length,
        circularsCount,
        schoolAdsCount,
        admissionApplicationsCount,
        marketplaceCount,
        vacanciesCount,
      },
      parents: parentChildLinks.map((l) => ({
        linkId: l.id,
        parentId: l.parentId,
        parentName: l.parent.fullName || l.parent.email,
        parentEmail: l.parent.email,
        parentAvatarUrl: l.parent.avatarUrl ?? null,
        parentLoginId: l.parent.loginId,
        relationship: l.relationship,
        studentId: l.studentId,
        studentName: l.student.fullName || l.student.email,
        studentAvatarUrl: l.student.avatarUrl ?? null,
        matricOrAdmissionNo:
          l.student.studentProfile?.matricOrAdmissionNo || '—',
        classOrLevel:
          l.student.studentProfile?.schoolClass?.name ||
          l.student.studentProfile?.level ||
          '—',
        departmentName: l.student.studentProfile?.department?.name || null,
        lastLoginAt: l.parent.lastLoginAt,
        createdAt: l.createdAt,
      })),
      topStudents,
      adminsAndFinance: adminMemberships.map((m) => ({
        membershipId: m.id,
        userId: m.userId,
        role: m.role,
        status: m.status,
        loginId: m.loginId || m.user.loginId,
        fullName: m.user.fullName,
        email: m.user.email,
        avatarUrl: m.user.avatarUrl ?? null,
        mustChangePassword: m.mustChangePassword || m.user.mustChangePassword,
        lastLoginAt: m.user.lastLoginAt,
        createdAt: m.createdAt,
      })),
      staff: teacherProfiles.map((t) => ({
        profileId: t.id,
        userId: t.userId,
        fullName: t.user.fullName || t.user.email,
        email: t.user.email,
        avatarUrl: t.user.avatarUrl ?? null,
        staffId: t.staffId || t.user.loginId || 'N/A',
        title: t.title,
        specialization: t.specialization,
        educationLevel: t.educationLevel,
        department: t.department,
        assignedClassesCount: t._count.assignedClasses,
        assignedSubjectsCount: t._count.assignedSubjects,
        lastLoginAt: t.user.lastLoginAt,
        createdAt: t.createdAt,
      })),
      students: enrichedStudents,
      subscriptionHistory,
      recentAuditLogs: auditLogs,
    };
  }

  async suspendInstitution(schoolId: string, actorId: string, reason: string) {
    const cleanReason = reason?.trim();
    if (!cleanReason) {
      throw new BadRequestException('A suspension reason is required.');
    }

    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
    });
    if (!school) throw new NotFoundException('Institution not found');

    const updated = await this.prisma.school.update({
      where: { id: schoolId },
      data: {
        isActive: false,
        subscriptionStatus: SchoolSubscriptionStatus.SUSPENDED,
        suspendedAt: new Date(),
        suspendedById: actorId,
        suspensionReason: cleanReason,
      },
    });

    this.entitlements.invalidateSchool(schoolId);

    await this.prisma.schoolSubscriptionHistory.create({
      data: {
        schoolId,
        previousTierId: school.tierId,
        newTierId: school.tierId,
        action: 'SUSPENDED',
        performedById: actorId,
        notes: cleanReason,
      },
    });

    void this.auditLog.record({
      schoolId,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_SUSPEND_INSTITUTION',
      entityType: 'School',
      entityId: schoolId,
      metadata: { reason: cleanReason },
    });

    const admins = await this.prisma.membership.findMany({
      where: { schoolId, role: UserRole.SCHOOL_ADMIN },
      include: { user: { select: { id: true, email: true, fullName: true, avatarUrl: true } } },
    });

    for (const adm of admins) {
      void this.notifications.dispatchNotification({
        userId: adm.userId,
        schoolId,
        title: '⚠️ Institution Access Suspended',
        body: `${school.name} has been suspended by StudentSpark Administration. Reason: ${cleanReason}`,
        category: 'SYSTEM',
        channels: { inApp: true, push: false, email: true },
        emailSubject: `Urgent Notice: ${school.name} Account Suspended`,
      });
    }

    return {
      success: true,
      message: `${school.name} has been suspended. All users under this institution are now blocked from logging in or making requests.`,
      school: updated,
    };
  }

  async reactivateInstitution(schoolId: string, actorId: string, notes?: string) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
    });
    if (!school) throw new NotFoundException('Institution not found');

    const isExpired =
      school.subscriptionEnd &&
      new Date(school.subscriptionEnd).getTime() < Date.now();

    const restoredStatus = isExpired
      ? SchoolSubscriptionStatus.EXPIRED
      : SchoolSubscriptionStatus.ACTIVE;

    const updated = await this.prisma.school.update({
      where: { id: schoolId },
      data: {
        isActive: true,
        subscriptionStatus: restoredStatus,
        suspendedAt: null,
        suspendedById: null,
        suspensionReason: null,
      },
    });

    this.entitlements.invalidateSchool(schoolId);

    await this.prisma.schoolSubscriptionHistory.create({
      data: {
        schoolId,
        previousTierId: school.tierId,
        newTierId: school.tierId,
        action: 'REACTIVATED',
        performedById: actorId,
        notes: notes || 'Reinstated by SuperAdmin',
      },
    });

    void this.auditLog.record({
      schoolId,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_REACTIVATE_INSTITUTION',
      entityType: 'School',
      entityId: schoolId,
      metadata: { notes },
    });

    return {
      success: true,
      message: `${school.name} has been reactivated (${restoredStatus}).`,
      school: updated,
    };
  }

  async listGlobalUsers(query: {
    search?: string;
    role?: string;
    schoolId?: string;
    plan?: string;
    category?: string;
    status?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const andClauses: any[] = [];

    if (query.search?.trim()) {
      const q = query.search.trim();
      andClauses.push({
        OR: [
          { fullName: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
          { loginId: { contains: q, mode: 'insensitive' } },
          { studentProfile: { matricOrAdmissionNo: { contains: q, mode: 'insensitive' } } },
          { teacherProfile: { staffId: { contains: q, mode: 'insensitive' } } },
        ],
      });
    }

    if (query.role && query.role !== 'ALL') {
      if (query.role === 'INDEPENDENT') {
        andClauses.push({ schoolId: null, role: { not: UserRole.SUPER_ADMIN } });
      } else if (query.role === 'PARENT') {
        andClauses.push({
          OR: [
            { role: UserRole.PARENT },
            { parentLinks: { some: {} } },
          ],
        });
      } else {
        andClauses.push({ role: query.role });
      }
    }

    if (query.schoolId) {
      andClauses.push({ schoolId: query.schoolId });
    }

    if (query.plan && query.plan !== 'ALL') {
      andClauses.push({ plan: query.plan });
    }

    if (query.category === 'TERTIARY') {
      andClauses.push({ school: { institutionType: { in: ['UNIVERSITY', 'POLYTECHNIC'] } } });
    } else if (query.category === 'NON_TERTIARY') {
      andClauses.push({ school: { institutionType: { in: ['SECONDARY', 'OTHER'] } } });
    } else if (query.category === 'INDEPENDENT') {
      andClauses.push({ schoolId: null, role: { not: UserRole.SUPER_ADMIN } });
    } else if (query.category === 'INSTITUTIONAL') {
      andClauses.push({ schoolId: { not: null } });
    } else if (query.category === 'PARENTS') {
      andClauses.push({
        OR: [
          { role: UserRole.PARENT },
          { parentLinks: { some: {} } },
        ],
      });
    }

    if (query.status === 'SUSPENDED') {
      andClauses.push({
        OR: [
          { isSuspended: true },
          { memberships: { some: { status: MembershipStatus.SUSPENDED } } },
        ],
      });
    } else if (query.status === 'ACTIVE') {
      andClauses.push({
        isSuspended: false,
        NOT: { memberships: { some: { status: MembershipStatus.SUSPENDED } } },
      });
    }

    const where = andClauses.length > 0 ? { AND: andClauses } : {};

    const [
      total,
      users,
      totalAll,
      institutionalCount,
      independentCount,
      suspendedCount,
      parentsCount,
    ] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          email: true,
          fullName: true,
          username: true,
          avatarUrl: true,
          role: true,
          schoolId: true,
          loginId: true,
          plan: true,
          billingCycle: true,
          subscriptionEnd: true,
          customFreeFeatures: true,
          isSuspended: true,
          suspendedAt: true,
          suspensionReason: true,
          xpPoints: true,
          streak: true,
          lastLoginAt: true,
          createdAt: true,
          school: {
            select: {
              id: true,
              name: true,
              schoolCode: true,
              logoUrl: true,
              institutionType: true,
              isActive: true,
            },
          },
          studentProfile: {
            select: {
              matricOrAdmissionNo: true,
              level: true,
              cgpa: true,
              guardianName: true,
              guardianPhone: true,
              department: { select: { name: true } },
              schoolClass: { select: { name: true } },
            },
          },
          teacherProfile: {
            select: {
              staffId: true,
              title: true,
              department: { select: { name: true } },
            },
          },
          parentLinks: {
            select: {
              id: true,
              relationship: true,
              student: {
                select: {
                  id: true,
                  fullName: true,
                  avatarUrl: true,
                },
              },
            },
          },
          memberships: {
            take: 1,
            select: { status: true },
          },
        },
      }),
      this.prisma.user.count(),
      this.prisma.user.count({ where: { schoolId: { not: null } } }),
      this.prisma.user.count({
        where: { schoolId: null, role: { not: UserRole.SUPER_ADMIN } },
      }),
      this.prisma.user.count({
        where: {
          OR: [
            { isSuspended: true },
            { memberships: { some: { status: MembershipStatus.SUSPENDED } } },
          ],
        },
      }),
      this.prisma.user.count({
        where: {
          OR: [{ role: UserRole.PARENT }, { parentLinks: { some: {} } }],
        },
      }),
    ]);

    return {
      success: true,
      data: users,
      segmentCounts: {
        total: totalAll,
        institutional: institutionalCount,
        independent: independentCount,
        suspended: suspendedCount,
        parents: parentsCount,
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getUserFullDetails(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        school: {
          include: { tier: { select: { id: true, name: true, code: true } } },
        },
        memberships: {
          include: {
            school: { select: { id: true, name: true, schoolCode: true, institutionType: true, logoUrl: true } },
          },
        },
        studentProfile: {
          include: {
            department: true,
            schoolClass: true,
          },
        },
        teacherProfile: {
          include: {
            department: true,
            assignedClasses: { select: { id: true, name: true } },
            assignedSubjects: { select: { id: true, name: true, courseCode: true } },
          },
        },
        parentLinks: {
          include: {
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
            school: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
          },
        },
        childLinks: {
          include: {
            parent: {
              select: { id: true, fullName: true, email: true, loginId: true, avatarUrl: true },
            },
          },
        },
        wallet: {
          include: {
            transactions: { orderBy: { createdAt: 'desc' }, take: 15 },
          },
        },
        withdrawalRequests: { orderBy: { createdAt: 'desc' }, take: 10 },
        marketplacePurchases: {
          include: { item: { select: { id: true, title: true, priceKobo: true } } },
          orderBy: { purchasedAt: 'desc' },
          take: 15,
        },
        marketplaceItems: {
          select: { id: true, title: true, status: true, priceKobo: true, salesCount: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: 15,
        },
      },
    });

    if (!user) throw new NotFoundException(`User ${userId} not found`);

    const [
      notesCount,
      quizzesCount,
      cbtSubmissionsCount,
      grades,
      attendanceRecords,
      communitiesCount,
      referralsCount,
      usageRows,
      recentAuditLogs,
    ] = await Promise.all([
      this.prisma.note.count({ where: { userId } }),
      this.prisma.quiz.count({ where: { userId } }),
      this.prisma.cbtSubmission.count({ where: { studentId: userId } }),
      this.prisma.studentSubjectGrade.findMany({
        where: { studentId: userId },
        include: {
          subject: { select: { name: true, courseCode: true } },
          term: { select: { name: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 25,
      }),
      this.prisma.attendanceRecord.findMany({
        where: { studentId: userId },
        select: { status: true },
      }),
      this.prisma.communityMember.count({ where: { userId } }),
      this.prisma.referral.count({ where: { referrerId: userId } }),
      this.prisma.usageTracking.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
      this.prisma.auditLog.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
    ]);

    const avgGradeScore =
      grades.length > 0
        ? Number(
            (
              grades.reduce((s, g) => s + Number(g.totalScore || 0), 0) /
              grades.length
            ).toFixed(1),
          )
        : null;

    const presentCount = attendanceRecords.filter(
      (r) => r.status === 'PRESENT' || r.status === 'LATE',
    ).length;
    const attendanceRate =
      attendanceRecords.length > 0
        ? Number(((presentCount / attendanceRecords.length) * 100).toFixed(1))
        : null;

    const independentEntitlements =
      !user.schoolId && user.role !== UserRole.SUPER_ADMIN
        ? await this.entitlements.getIndependentEntitlementSnapshot(userId)
        : null;

    const { passwordHash: _pw, ...safeUserBase } = user;
    // Never leak the institution master secret key through the user dossier.
    const safeUser = {
      ...safeUserBase,
      school: safeUserBase.school
        ? (({ masterSecretKey: _msk, ...rest }) => rest)(safeUserBase.school)
        : null,
    };

    return {
      success: true,
      user: safeUser,
      independentEntitlements,
      metrics: {
        notesCount,
        quizzesCount,
        cbtSubmissionsCount,
        gradesCount: grades.length,
        avgGradeScore,
        attendanceTotal: attendanceRecords.length,
        attendanceRate,
        communitiesCount,
        referralsCount,
      },
      grades,
      usageRows,
      recentAuditLogs,
    };
  }

  async suspendUser(userId: string, actorId: string, reason: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    if (user.role === UserRole.SUPER_ADMIN) {
      throw new BadRequestException(
        'Manage SuperAdmin operators from Platform Settings.',
      );
    }

    const cleanReason =
      reason?.trim() || 'Account suspended by StudentSpark Administration.';

    const [updated] = await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: {
          isSuspended: true,
          suspendedAt: new Date(),
          suspendedById: actorId,
          suspensionReason: cleanReason,
        },
        select: {
          id: true,
          email: true,
          fullName: true,
          isSuspended: true,
          suspendedAt: true,
          suspensionReason: true,
        },
      }),
      this.prisma.membership.updateMany({
        where: { userId },
        data: { status: MembershipStatus.SUSPENDED },
      }),
      this.prisma.refreshToken.deleteMany({
        where: { userId },
      }),
    ]);

    this.entitlements.invalidateUser(userId);

    void this.auditLog.record({
      schoolId: user.schoolId,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_SUSPEND_USER',
      entityType: 'User',
      entityId: userId,
      metadata: { reason: cleanReason, targetEmail: user.email },
    });

    const html = this.emailProvider.buildBrandedEmailHtml({
      recipientName: user.fullName || 'Scholar',
      title: 'StudentSpark Account Suspended',
      category: 'ACCOUNT NOTICE',
      body: [
        `Your StudentSpark account (${user.email}) has been suspended by StudentSpark Administration.`,
        ``,
        `Reason: ${cleanReason}`,
        ``,
        `You will not be able to sign in until your account is reinstated.`,
      ].join('\n'),
    });

    void this.emailProvider
      .sendEmail({
        to: user.email,
        subject: '🚫 StudentSpark Account Suspended',
        html,
      })
      .catch(() => undefined);

    return {
      success: true,
      user: updated,
      message: `${user.fullName || user.email} has been suspended and blocked from logging in.`,
    };
  }

  async reactivateUser(userId: string, actorId: string, notes?: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    if (user.role === UserRole.SUPER_ADMIN) {
      throw new BadRequestException(
        'Manage SuperAdmin operators from Platform Settings.',
      );
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: {
          isSuspended: false,
          suspendedAt: null,
          suspendedById: null,
          suspensionReason: null,
        },
        select: {
          id: true,
          email: true,
          fullName: true,
          isSuspended: true,
        },
      }),
      this.prisma.membership.updateMany({
        where: { userId },
        data: { status: MembershipStatus.ACTIVE },
      }),
    ]);

    this.entitlements.invalidateUser(userId);

    void this.auditLog.record({
      schoolId: user.schoolId,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_REACTIVATE_USER',
      entityType: 'User',
      entityId: userId,
      metadata: { notes: notes || 'Reinstated by SuperAdmin', targetEmail: user.email },
    });

    return {
      success: true,
      user: updated,
      message: `${user.fullName || user.email} has been reinstated and can now sign in.`,
    };
  }

  async updateUserMembershipStatus(
    userId: string,
    actorId: string,
    dto: { status?: MembershipStatus; resetPassword?: boolean },
  ) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    if (user.role === UserRole.SUPER_ADMIN) {
      throw new BadRequestException(
        'Manage SuperAdmin operators from Platform Settings.',
      );
    }

    let temporaryPassword: string | null = null;

    if (dto.status) {
      await this.prisma.membership.updateMany({
        where: { userId },
        data: { status: dto.status },
      });

      if (dto.status === MembershipStatus.SUSPENDED) {
        await this.prisma.user.update({
          where: { id: userId },
          data: {
            isSuspended: true,
            suspendedAt: new Date(),
            suspendedById: actorId,
            suspensionReason:
              user.suspensionReason || 'Account suspended by SuperAdmin.',
          },
        });
        await this.prisma.refreshToken.deleteMany({ where: { userId } });
      } else if (dto.status === MembershipStatus.ACTIVE) {
        await this.prisma.user.update({
          where: { id: userId },
          data: {
            isSuspended: false,
            suspendedAt: null,
            suspendedById: null,
            suspensionReason: null,
          },
        });
      }
      this.entitlements.invalidateUser(userId);
    }

    if (dto.resetPassword) {
      temporaryPassword = this.generateReadableTempPassword();
      const passwordHash = await bcrypt.hash(temporaryPassword, 10);
      await this.prisma.user.update({
        where: { id: userId },
        data: { passwordHash, mustChangePassword: true },
      });
      await this.prisma.membership.updateMany({
        where: { userId },
        data: { mustChangePassword: true },
      });
    }

    void this.auditLog.record({
      schoolId: user.schoolId,
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_USER_STATUS',
      entityType: 'User',
      entityId: userId,
      metadata: { status: dto.status, resetPassword: Boolean(dto.resetPassword) },
    });

    return {
      success: true,
      message: 'User account updated successfully.',
      temporaryPassword,
    };
  }
}
