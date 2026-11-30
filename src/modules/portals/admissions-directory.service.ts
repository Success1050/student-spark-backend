import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AdmissionApplicationStatus,
  MembershipStatus,
  SchoolAdStatus,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service.js';
import { AuditLogService } from '../audit-log/audit-log.service.js';
import { EmailNotificationProvider } from '../notifications/providers/email-notification.provider.js';
import { NotificationsService } from '../notifications/notifications.service.js';

const ALLOWED_APPLICATION_ROLES = [
  'STUDENT',
  'TEACHER',
  'CLEANER',
  'NON_TEACHING',
] as const;

type AllowedApplicationRole = (typeof ALLOWED_APPLICATION_ROLES)[number];

const ROLE_DISPLAY_LABEL: Record<AllowedApplicationRole, string> = {
  STUDENT: 'Student Admission',
  TEACHER: 'Teacher / Educator Application',
  CLEANER: 'Cleaner / Sanitation Application',
  NON_TEACHING: 'Non-Teaching / Support Staff Application',
};

@Injectable()
export class AdmissionsDirectoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly emailProvider: EmailNotificationProvider,
    private readonly auditLog: AuditLogService,
  ) { }

  private async resolveCaller(userId: string) {
    if (!userId) throw new UnauthorizedException('Authentication required');
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        school: true,
        memberships: {
          where: { status: { not: MembershipStatus.SUSPENDED } },
          include: { school: true },
          orderBy: { isDefault: 'desc' },
        },
      },
    });
    if (!user) throw new UnauthorizedException('User account not found');
    const activeMembership = user.memberships?.[0] || null;
    const school = activeMembership?.school || user.school || null;
    const role = activeMembership?.role || user.role;
    const schoolId = school?.id || user.schoolId || null;

    return {
      user,
      userId: user.id,
      role,
      schoolId,
      schoolName: school?.name || null,
    };
  }

  private generateApplicationNumber(): string {
    const num = Math.floor(10000 + Math.random() * 90000);
    return `ADM-${new Date().getFullYear()}-${num}`;
  }

  async browsePublicSchoolsDirectory(
    query: {
      search?: string;
      institutionType?: string;
      admissionsOpenOnly?: string;
      stateOrRegion?: string;
      page?: number;
      limit?: number;
    } = {},
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: any = {
      isActive: true,
      subscriptionStatus: { not: 'SUSPENDED' },
    };

    if (query.institutionType && query.institutionType !== 'ALL') {
      where.institutionType = query.institutionType;
    }
    if (query.admissionsOpenOnly !== 'false') {
      where.admissionsOpen = true;
    }
    if (query.stateOrRegion?.trim()) {
      where.stateOrRegion = {
        contains: query.stateOrRegion.trim(),
        mode: 'insensitive',
      };
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { schoolCode: { contains: q, mode: 'insensitive' } },
        { tagline: { contains: q, mode: 'insensitive' } },
        { address: { contains: q, mode: 'insensitive' } },
        { stateOrRegion: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [total, schools] = await Promise.all([
      this.prisma.school.count({ where }),
      this.prisma.school.findMany({
        where,
        skip,
        take: limit,
        orderBy: [
          { admissionsOpen: 'desc' },
          { ratingScore: 'desc' },
          { createdAt: 'desc' },
        ],
        select: {
          id: true,
          name: true,
          slug: true,
          schoolCode: true,
          institutionType: true,
          logoUrl: true,
          bannerUrl: true,
          galleryImages: true,
          primaryColor: true,
          secondaryColor: true,
          tagline: true,
          aboutDescription: true,
          address: true,
          stateOrRegion: true,
          contactEmail: true,
          contactPhone: true,
          websiteUrl: true,
          admissionsOpen: true,
          admissionsOpenRoles: true,
          admissionsHiringNote: true,
          admissionsSessionLabel: true,
          admissionsRequirements: true,
          admissionsFeeNaira: true,
          admissionsDeadlineAt: true,
          tuitionRangeLabel: true,
          facilitiesList: true,
          ratingScore: true,
          _count: {
            select: {
              studentProfiles: true,
              teacherProfiles: true,
              departments: true,
              classes: true,
            },
          },
        },
      }),
    ]);

    return {
      success: true,
      data: schools,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async getSchoolDirectoryProfile(schoolId: string) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: {
        id: true,
        name: true,
        slug: true,
        schoolCode: true,
        institutionType: true,
        logoUrl: true,
        bannerUrl: true,
        galleryImages: true,
        primaryColor: true,
        secondaryColor: true,
        tagline: true,
        aboutDescription: true,
        address: true,
        stateOrRegion: true,
        contactEmail: true,
        contactPhone: true,
        websiteUrl: true,
        admissionsOpen: true,
        admissionsOpenRoles: true,
        admissionsHiringNote: true,
        admissionsSessionLabel: true,
        admissionsRequirements: true,
        admissionsFeeNaira: true,
        admissionsDeadlineAt: true,
        tuitionRangeLabel: true,
        facilitiesList: true,
        ratingScore: true,
        academicUnits: {
          select: { id: true, name: true, code: true },
          orderBy: { name: 'asc' },
        },
        departments: {
          select: { id: true, name: true, code: true },
          orderBy: { name: 'asc' },
        },
        classes: {
          select: { id: true, name: true, levelCode: true },
          orderBy: { name: 'asc' },
        },
        schoolAds: {
          where: { status: SchoolAdStatus.ACTIVE },
          orderBy: { createdAt: 'desc' },
          take: 3,
        },
        _count: {
          select: {
            studentProfiles: true,
            teacherProfiles: true,
            departments: true,
            classes: true,
            admissionApplications: true,
          },
        },
      },
    });

    if (!school) throw new NotFoundException('Institution not found');

    return {
      success: true,
      school,
    };
  }

  async updateMySchoolDirectoryProfile(
    userId: string,
    dto: {
      tagline?: string;
      aboutDescription?: string;
      logoUrl?: string;
      bannerUrl?: string;
      galleryImages?: string[];
      websiteUrl?: string;
      stateOrRegion?: string;
      address?: string;
      contactEmail?: string;
      contactPhone?: string;
      admissionsOpen?: boolean;
      admissionsOpenRoles?: string[];
      admissionsHiringNote?: string;
      admissionsSessionLabel?: string;
      admissionsRequirements?: string;
      admissionsFeeNaira?: number;
      admissionsDeadlineAt?: string | null;
      tuitionRangeLabel?: string;
      facilitiesList?: string[];
    },
  ) {
    const caller = await this.resolveCaller(userId);
    if (
      !caller.schoolId ||
      (caller.role !== UserRole.SCHOOL_ADMIN &&
        caller.role !== UserRole.SUPER_ADMIN)
    ) {
      throw new ForbiddenException(
        'Only School Administrators can update the institution directory profile.',
      );
    }

    const updated = await this.prisma.school.update({
      where: { id: caller.schoolId },
      data: {
        ...(dto.tagline !== undefined ? { tagline: dto.tagline?.trim() || null } : {}),
        ...(dto.aboutDescription !== undefined
          ? { aboutDescription: dto.aboutDescription?.trim() || null }
          : {}),
        ...(dto.logoUrl !== undefined ? { logoUrl: dto.logoUrl?.trim() || null } : {}),
        ...(dto.bannerUrl !== undefined
          ? { bannerUrl: dto.bannerUrl?.trim() || null }
          : {}),
        ...(dto.galleryImages !== undefined
          ? {
            galleryImages: Array.isArray(dto.galleryImages)
              ? dto.galleryImages.map((u) => String(u).trim()).filter(Boolean)
              : [],
          }
          : {}),
        ...(dto.websiteUrl !== undefined
          ? { websiteUrl: dto.websiteUrl?.trim() || null }
          : {}),
        ...(dto.stateOrRegion !== undefined
          ? { stateOrRegion: dto.stateOrRegion?.trim() || null }
          : {}),
        ...(dto.address !== undefined ? { address: dto.address?.trim() || null } : {}),
        ...(dto.contactEmail !== undefined
          ? { contactEmail: dto.contactEmail?.trim() || null }
          : {}),
        ...(dto.contactPhone !== undefined
          ? { contactPhone: dto.contactPhone?.trim() || null }
          : {}),
        ...(dto.admissionsOpen !== undefined
          ? { admissionsOpen: Boolean(dto.admissionsOpen) }
          : {}),
        ...(dto.admissionsOpenRoles !== undefined
          ? {
            admissionsOpenRoles: (() => {
              const cleaned = Array.isArray(dto.admissionsOpenRoles)
                ? Array.from(
                  new Set(
                    dto.admissionsOpenRoles
                      .map((r) => String(r).trim().toUpperCase())
                      .filter((r): r is AllowedApplicationRole =>
                        (ALLOWED_APPLICATION_ROLES as readonly string[]).includes(r),
                      ),
                  ),
                )
                : [];
              return cleaned.length > 0 ? cleaned : ['STUDENT'];
            })(),
          }
          : {}),
        ...(dto.admissionsHiringNote !== undefined
          ? { admissionsHiringNote: dto.admissionsHiringNote?.trim() || null }
          : {}),
        ...(dto.admissionsSessionLabel !== undefined
          ? { admissionsSessionLabel: dto.admissionsSessionLabel?.trim() || null }
          : {}),
        ...(dto.admissionsRequirements !== undefined
          ? { admissionsRequirements: dto.admissionsRequirements?.trim() || null }
          : {}),
        ...(dto.admissionsFeeNaira !== undefined
          ? { admissionsFeeNaira: Math.max(0, Number(dto.admissionsFeeNaira) || 0) }
          : {}),
        ...(dto.admissionsDeadlineAt !== undefined
          ? {
            admissionsDeadlineAt: dto.admissionsDeadlineAt
              ? new Date(dto.admissionsDeadlineAt)
              : null,
          }
          : {}),
        ...(dto.tuitionRangeLabel !== undefined
          ? { tuitionRangeLabel: dto.tuitionRangeLabel?.trim() || null }
          : {}),
        ...(dto.facilitiesList !== undefined
          ? {
            facilitiesList: Array.isArray(dto.facilitiesList)
              ? dto.facilitiesList.map((f) => String(f).trim()).filter(Boolean)
              : [],
          }
          : {}),
      },
    });

    void this.auditLog.record({
      schoolId: caller.schoolId,
      userId,
      actorRole: String(caller.role),
      action: 'SCHOOL_ADMIN_UPDATE_DIRECTORY_PROFILE',
      entityType: 'School',
      entityId: caller.schoolId,
      metadata: { admissionsOpen: updated.admissionsOpen },
    });

    return {
      success: true,
      school: updated,
      message: 'School directory & admissions profile updated.',
    };
  }

  async submitAdmissionApplication(
    userId: string,
    schoolId: string,
    dto: {
      applicantFullName: string;
      applicantEmail: string;
      applicantPhone: string;
      applicantRole?: string;
      dateOfBirth?: string;
      gender?: string;
      applyingForClassOrLevel?: string;
      preferredDepartment?: string;
      previousSchoolName?: string;
      academicSummaryOrGrades?: string;
      homeAddress?: string;
      subjectsOrSpecialty?: string;
      yearsOfExperience?: string;
      qualificationOrExperience?: string;
      guarantorName?: string;
      guarantorPhone?: string;
      guardianName?: string;
      guardianPhone?: string;
      guardianEmail?: string;
      statementOfInterest?: string;
      sourceAdId?: string;
    },
  ) {
    const caller = await this.resolveCaller(userId);
    if (caller.schoolId && caller.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException(
        'Only independent users not currently enrolled in a partner school can submit applications through the Schools Directory.',
      );
    }

    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
    });
    if (!school || !school.isActive) {
      throw new NotFoundException('Institution not found');
    }
    if (!school.admissionsOpen) {
      throw new BadRequestException(
        'This institution has not opened online admissions or intake applications yet.',
      );
    }

    const rawRole = String(dto.applicantRole || 'STUDENT').trim().toUpperCase();
    if (!(ALLOWED_APPLICATION_ROLES as readonly string[]).includes(rawRole)) {
      throw new BadRequestException(
        `Invalid applicant role "${rawRole}". Allowed roles: ${ALLOWED_APPLICATION_ROLES.join(', ')}.`,
      );
    }
    const role = rawRole as AllowedApplicationRole;

    const openRoles =
      Array.isArray(school.admissionsOpenRoles) && school.admissionsOpenRoles.length > 0
        ? school.admissionsOpenRoles.map((r) => String(r).trim().toUpperCase())
        : ['STUDENT'];
    if (!openRoles.includes(role)) {
      throw new BadRequestException(
        `${school.name} is not currently accepting ${ROLE_DISPLAY_LABEL[role]}s. Open categories: ${openRoles.join(', ')}.`,
      );
    }

    if (
      !dto.applicantFullName?.trim() ||
      !dto.applicantEmail?.trim() ||
      !dto.applicantPhone?.trim()
    ) {
      throw new BadRequestException(
        'Full name, email address, and phone number are required.',
      );
    }

    if (role === 'STUDENT' && !dto.applyingForClassOrLevel?.trim()) {
      throw new BadRequestException(
        'Applying class or level is required for student admissions.',
      );
    }
    if (
      role === 'TEACHER' &&
      (!dto.subjectsOrSpecialty?.trim() || !dto.qualificationOrExperience?.trim())
    ) {
      throw new BadRequestException(
        'Subjects/courses taught and qualification are required for teacher applications.',
      );
    }
    if (
      (role === 'CLEANER' || role === 'NON_TEACHING') &&
      (!dto.homeAddress?.trim() || !dto.guarantorName?.trim() || !dto.guarantorPhone?.trim())
    ) {
      throw new BadRequestException(
        'Home address, guarantor name, and guarantor phone are required for cleaner / support staff applications.',
      );
    }

    const resolvedApplyingLevel =
      dto.applyingForClassOrLevel?.trim() ||
      (role === 'TEACHER'
        ? 'Teaching Staff'
        : role === 'CLEANER'
          ? 'Cleaner / Sanitation'
          : 'Non-Teaching / Support Staff');

    const applicationNumber = this.generateApplicationNumber();

    const application = await this.prisma.admissionApplication.create({
      data: {
        applicationNumber,
        schoolId: school.id,
        applicantUserId: caller.userId,
        sourceAdId: dto.sourceAdId || null,
        applicantFullName: dto.applicantFullName.trim(),
        applicantEmail: dto.applicantEmail.trim().toLowerCase(),
        applicantPhone: dto.applicantPhone.trim(),
        applicantRole: role,
        dateOfBirth: dto.dateOfBirth?.trim() || null,
        gender: dto.gender?.trim() || null,
        applyingForClassOrLevel: resolvedApplyingLevel,
        preferredDepartment: dto.preferredDepartment?.trim() || null,
        previousSchoolName: dto.previousSchoolName?.trim() || null,
        academicSummaryOrGrades: dto.academicSummaryOrGrades?.trim() || null,
        homeAddress: dto.homeAddress?.trim() || null,
        subjectsOrSpecialty: dto.subjectsOrSpecialty?.trim() || null,
        yearsOfExperience: dto.yearsOfExperience?.trim() || null,
        qualificationOrExperience: dto.qualificationOrExperience?.trim() || null,
        guarantorName: dto.guarantorName?.trim() || null,
        guarantorPhone: dto.guarantorPhone?.trim() || null,
        guardianName: dto.guardianName?.trim() || null,
        guardianPhone: dto.guardianPhone?.trim() || null,
        guardianEmail: dto.guardianEmail?.trim() || null,
        statementOfInterest: dto.statementOfInterest?.trim() || null,
        status: AdmissionApplicationStatus.SUBMITTED,
      },
      include: {
        school: {
          select: {
            id: true,
            name: true,
            schoolCode: true,
            institutionType: true,
            logoUrl: true,
          },
        },
      },
    });

    if (dto.sourceAdId) {
      void this.prisma.schoolAdCampaign
        .update({
          where: { id: dto.sourceAdId },
          data: { applicationsCount: { increment: 1 } },
        })
        .catch(() => undefined);
    }

    // Notify target School Admins
    const admins = await this.prisma.membership.findMany({
      where: {
        schoolId: school.id,
        role: UserRole.SCHOOL_ADMIN,
        status: MembershipStatus.ACTIVE,
      },
      select: { userId: true },
    });

    const roleLabel = ROLE_DISPLAY_LABEL[role];

    for (const adm of admins) {
      void this.notifications.dispatchNotification({
        userId: adm.userId,
        schoolId: school.id,
        title: `🎓 New ${roleLabel} (${applicationNumber})`,
        body: `${application.applicantFullName} applied as ${role} (${application.applyingForClassOrLevel}).`,
        category: 'SCHOOL',
        deepLink: '/schoolAdmin/parentCirculars?tab=admissions',
        channels: { inApp: true, push: true, email: true },
      });
    }

    // Confirmation notification to applicant
    void this.notifications.dispatchNotification({
      userId: caller.userId,
      schoolId: school.id,
      title: `✅ ${roleLabel} Submitted to ${school.name}`,
      body: `Your ${roleLabel.toLowerCase()} (${applicationNumber}) for ${application.applyingForClassOrLevel} has been received.`,
      category: 'SCHOOL',
      deepLink: '/schoolsDirectory?tab=applications',
      channels: { inApp: true, push: true, email: true },
    });

    return {
      success: true,
      application,
      message: `${roleLabel} (${applicationNumber}) submitted to ${school.name}!`,
    };
  }

  async listMySubmittedApplications(userId: string) {
    await this.resolveCaller(userId);
    const applications = await this.prisma.admissionApplication.findMany({
      where: { applicantUserId: userId },
      include: {
        school: {
          select: {
            id: true,
            name: true,
            schoolCode: true,
            institutionType: true,
            logoUrl: true,
            contactEmail: true,
            contactPhone: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      success: true,
      applications,
    };
  }

  async listSchoolAdmissionApplications(
    userId: string,
    query: { status?: string } = {},
  ) {
    const caller = await this.resolveCaller(userId);
    if (!caller.schoolId) {
      throw new ForbiddenException('Institution context required');
    }

    const where: any = { schoolId: caller.schoolId };
    if (query.status && query.status !== 'ALL') {
      where.status = query.status;
    }

    const applications = await this.prisma.admissionApplication.findMany({
      where,
      include: {
        reviewedBy: { select: { id: true, fullName: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return {
      success: true,
      applications,
    };
  }

  async reviewAdmissionApplication(
    userId: string,
    applicationId: string,
    dto: {
      status: AdmissionApplicationStatus;
      adminDecisionNotes?: string;
    },
  ) {
    const caller = await this.resolveCaller(userId);
    const existing = await this.prisma.admissionApplication.findUnique({
      where: { id: applicationId },
      include: { school: { select: { id: true, name: true } } },
    });
    if (!existing) throw new NotFoundException('Admission application not found');

    if (
      caller.role !== UserRole.SUPER_ADMIN &&
      (caller.role !== UserRole.SCHOOL_ADMIN ||
        existing.schoolId !== caller.schoolId)
    ) {
      throw new ForbiddenException(
        'Only the institution School Administrator can review this application.',
      );
    }

    const updated = await this.prisma.admissionApplication.update({
      where: { id: applicationId },
      data: {
        status: dto.status,
        adminDecisionNotes: dto.adminDecisionNotes?.trim() || null,
        reviewedById: userId,
        reviewedAt: new Date(),
      },
    });

    if (existing.applicantUserId) {
      const statusLabel =
        dto.status === AdmissionApplicationStatus.ACCEPTED
          ? '🎉 Congratulations! Offer of Provisional Admission'
          : dto.status === AdmissionApplicationStatus.REJECTED
            ? 'Admission Application Update'
            : 'Application Under Review';

      void this.notifications.dispatchNotification({
        userId: existing.applicantUserId,
        schoolId: existing.schoolId,
        title: `${statusLabel} — ${existing.school.name}`,
        body:
          dto.adminDecisionNotes?.trim() ||
          `Your application (${existing.applicationNumber}) status is now ${dto.status}.`,
        category: 'SCHOOL',
        deepLink: '/schoolsDirectory?tab=applications',
        channels: { inApp: true, push: true, email: true },
      });
    }

    return {
      success: true,
      application: updated,
      message: `Application ${existing.applicationNumber} marked as ${dto.status}.`,
    };
  }
}
