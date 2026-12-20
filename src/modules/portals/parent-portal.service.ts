import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  CircularTargetAudience,
  MembershipStatus,
  UserRole,
} from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import {
  generateInitialPassword,
  isDeliverableEmail,
  normalizeNigerianPhone,
  requireDeliverableEmail,
  resolveAccountEmail,
} from '../../common/utils/credentials.util.js';
import { PrismaService } from '../../database/prisma.service.js';
import { AuditLogService } from '../audit-log/audit-log.service.js';
import { FinanceService } from '../finance/finance.service.js';
import { EmailNotificationProvider } from '../notifications/providers/email-notification.provider.js';
import { NotificationsService } from '../notifications/notifications.service.js';

@Injectable()
export class ParentPortalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly emailProvider: EmailNotificationProvider,
    private readonly auditLog: AuditLogService,
    private readonly financeService: FinanceService,
  ) {}

  private generateTempPassword(): string {
    return generateInitialPassword('Par');
  }

  private generateParentLoginId(): string {
    const num = Math.floor(1000 + Math.random() * 9000);
    return `PAR-${new Date().getFullYear()}-${num}`;
  }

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
    return {
      user,
      userId: user.id,
      role,
      schoolId: school?.id || user.schoolId || null,
      schoolName: school?.name || null,
      schoolCode: school?.schoolCode || null,
    };
  }

  private async buildChildAcademicAndFeeSnapshot(studentId: string, schoolId: string) {
    const [
      attendanceRecords,
      subjectGrades,
      reportCards,
      invoices,
      receipts,
      school,
    ] = await Promise.all([
      this.prisma.attendanceRecord.findMany({
        where: { studentId },
        include: {
          session: {
            select: {
              id: true,
              sessionDate: true,
              subject: { select: { name: true, courseCode: true } },
            },
          },
        },
        orderBy: { checkedInAt: 'desc' },
        take: 40,
      }),
      this.prisma.studentSubjectGrade.findMany({
        where: { studentId, schoolId },
        include: {
          subject: {
            select: { id: true, name: true, courseCode: true, creditUnits: true },
          },
          term: { select: { id: true, name: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 40,
      }),
      this.prisma.terminalReportCard.findMany({
        where: { studentId, schoolId },
        include: {
          term: { select: { id: true, name: true } },
          schoolClass: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      this.financeService
        .getStudentInvoices(schoolId, studentId)
        .catch(() =>
          this.prisma.studentInvoice.findMany({
            where: { studentId, schoolId },
            include: {
              feeStructure: {
                include: {
                  feeItems: true,
                  paymentAccount: true,
                  term: { select: { id: true, name: true } },
                },
              },
              payments: {
                where: { status: 'VERIFIED' },
                orderBy: { paidAt: 'desc' },
                include: { receipt: true },
              },
              receipts: {
                orderBy: { issuedAt: 'desc' },
              },
            },
            orderBy: { createdAt: 'desc' },
            take: 25,
          }),
        ),
      this.prisma.financeReceipt.findMany({
        where: { studentId, schoolId },
        include: {
          payment: true,
          invoice: {
            include: {
              feeStructure: {
                select: {
                  id: true,
                  title: true,
                  sessionName: true,
                  termOrSemester: true,
                  term: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
        orderBy: { issuedAt: 'desc' },
        take: 30,
      }),
      this.prisma.school.findUnique({
        where: { id: schoolId },
        select: {
          id: true,
          name: true,
          schoolCode: true,
          institutionType: true,
          logoUrl: true,
          primaryColor: true,
          defaultMinAttendancePercent: true,
          terminologyConfig: true,
          contactEmail: true,
          contactPhone: true,
          address: true,
        },
      }),
    ]);

    const totalSessions = attendanceRecords.length;
    const presentCount = attendanceRecords.filter(
      (r) => r.status === 'PRESENT' || r.status === 'LATE',
    ).length;
    const absentCount = attendanceRecords.filter((r) => r.status === 'ABSENT').length;
    const attendanceRatePercent =
      totalSessions > 0
        ? Number(((presentCount / totalSessions) * 100).toFixed(1))
        : 100;
    const minRequiredPercent = school?.defaultMinAttendancePercent ?? 75;

    const avgScore =
      subjectGrades.length > 0
        ? Number(
            (
              subjectGrades.reduce((acc, g) => acc + Number(g.totalScore || 0), 0) /
              subjectGrades.length
            ).toFixed(1),
          )
        : 0;

    const totalBilledKobo = invoices.reduce(
      (acc, inv) => acc + Number(inv.totalAmountKobo || 0),
      0,
    );
    const totalPaidKobo = invoices.reduce(
      (acc, inv) => acc + Number(inv.paidAmountKobo || 0),
      0,
    );
    const balanceKobo = Math.max(0, totalBilledKobo - totalPaidKobo);
    const clearanceStatus =
      totalBilledKobo === 0 || balanceKobo === 0
        ? 'CLEARED'
        : totalPaidKobo > 0
          ? 'PARTIAL'
          : 'OUTSTANDING';

    return {
      school,
      attendance: {
        totalSessions,
        presentCount,
        absentCount,
        attendanceRatePercent,
        minRequiredPercent,
        isEligibleForExam: attendanceRatePercent >= minRequiredPercent,
        recentRecords: attendanceRecords.slice(0, 12),
      },
      academics: {
        averageScore: avgScore,
        subjectsCount: subjectGrades.length,
        subjectGrades,
        reportCards,
      },
      finance: {
        totalBilledNaira: Math.round(totalBilledKobo / 100),
        totalPaidNaira: Math.round(totalPaidKobo / 100),
        balanceNaira: Math.round(balanceKobo / 100),
        clearanceStatus,
        invoices,
        receipts,
      },
    };
  }

  async getParentDashboard(userId: string) {
    const caller = await this.resolveCaller(userId);

    const links = await this.prisma.parentChildLink.findMany({
      where: { parentId: userId },
      include: {
        student: {
          select: {
            id: true,
            fullName: true,
            email: true,
            avatarUrl: true,
            loginId: true,
            studentProfile: {
              include: {
                department: { select: { id: true, name: true, code: true } },
                schoolClass: { select: { id: true, name: true, levelCode: true } },
              },
            },
          },
        },
        school: {
          select: {
            id: true,
            name: true,
            schoolCode: true,
            institutionType: true,
            logoUrl: true,
            primaryColor: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    const childrenWithSnapshots = await Promise.all(
      links.map(async (link) => {
        const snap = await this.buildChildAcademicAndFeeSnapshot(
          link.studentId,
          link.schoolId,
        );
        return {
          linkId: link.id,
          relationship: link.relationship,
          permissions: {
            canViewGrades: link.canViewGrades,
            canViewAttendance: link.canViewAttendance,
            canViewFees: link.canViewFees,
          },
          student: {
            id: link.student.id,
            fullName: link.student.fullName,
            email: link.student.email,
            avatarUrl: link.student.avatarUrl,
            matricOrAdmissionNo:
              link.student.studentProfile?.matricOrAdmissionNo ||
              link.student.loginId ||
              '—',
            level: link.student.studentProfile?.level || '—',
            cgpa: link.student.studentProfile?.cgpa || 0,
            classId: link.student.studentProfile?.classId || null,
            className: link.student.studentProfile?.schoolClass?.name || null,
            departmentName: link.student.studentProfile?.department?.name || null,
          },
          school: snap.school || link.school,
          attendance: link.canViewAttendance ? snap.attendance : null,
          academics: link.canViewGrades ? snap.academics : null,
          finance: link.canViewFees ? snap.finance : null,
        };
      }),
    );

    const schoolIds = Array.from(
      new Set(
        [
          ...links.map((l) => l.schoolId),
          ...(caller.schoolId ? [caller.schoolId] : []),
        ].filter(Boolean),
      ),
    );
    const childClassIds = links
      .map((l) => l.student.studentProfile?.classId)
      .filter((cid): cid is string => Boolean(cid));

    const circulars =
      schoolIds.length > 0
        ? await this.prisma.schoolCircular.findMany({
            where: {
              schoolId: { in: schoolIds },
              OR: [
                {
                  targetAudience: {
                    in: [
                      CircularTargetAudience.ALL_PARENTS_AND_STUDENTS,
                      CircularTargetAudience.PARENTS_ONLY,
                    ],
                  },
                },
                ...(childClassIds.length > 0
                  ? [
                      {
                        targetAudience: CircularTargetAudience.SPECIFIC_CLASSES,
                        targetClassIds: { hasSome: childClassIds },
                      },
                    ]
                  : []),
              ],
            },
            include: {
              school: {
                select: {
                  id: true,
                  name: true,
                  schoolCode: true,
                  logoUrl: true,
                  address: true,
                  contactEmail: true,
                  contactPhone: true,
                },
              },
              author: { select: { id: true, fullName: true, role: true, avatarUrl: true } },
            },
            orderBy: [{ isPinned: 'desc' }, { publishedAt: 'desc' }],
            take: 30,
          })
        : [];

    return {
      success: true,
      parent: {
        id: caller.user.id,
        fullName: caller.user.fullName,
        email: caller.user.email,
        avatarUrl: caller.user.avatarUrl ?? null,
        role: caller.role,
        loginId: caller.user.loginId,
      },
      children: childrenWithSnapshots,
      circulars,
    };
  }

  async getChildFullReport(userId: string, studentId: string) {
    const caller = await this.resolveCaller(userId);
    const link = await this.prisma.parentChildLink.findUnique({
      where: {
        parentId_studentId: { parentId: userId, studentId },
      },
    });

    const student = await this.prisma.user.findUnique({
      where: { id: studentId },
      include: {
        studentProfile: {
          include: {
            department: true,
            schoolClass: true,
          },
        },
      },
    });
    if (!student || !student.schoolId) {
      throw new NotFoundException('Student record not found');
    }

    const isAuthorizedAdmin =
      caller.role === UserRole.SUPER_ADMIN ||
      (caller.role === UserRole.SCHOOL_ADMIN &&
        caller.schoolId === student.schoolId);

    if (!link && !isAuthorizedAdmin) {
      throw new ForbiddenException(
        'You do not have guardian permission to view this student record.',
      );
    }

    const snap = await this.buildChildAcademicAndFeeSnapshot(
      student.id,
      student.schoolId,
    );

    return {
      success: true,
      student: {
        id: student.id,
        fullName: student.fullName,
        email: student.email,
        avatarUrl: student.avatarUrl,
        matricOrAdmissionNo:
          student.studentProfile?.matricOrAdmissionNo || student.loginId || '—',
        level: student.studentProfile?.level || '—',
        cgpa: student.studentProfile?.cgpa || 0,
        className: student.studentProfile?.schoolClass?.name || null,
        departmentName: student.studentProfile?.department?.name || null,
      },
      relationship: link?.relationship || 'School Administrator View',
      ...snap,
    };
  }

  async linkChildByCodeOrVerify(
    userId: string,
    dto: {
      schoolCode: string;
      matricOrAdmissionNo: string;
      guardianPhoneOrEmail?: string;
      relationship?: string;
    },
  ) {
    const caller = await this.resolveCaller(userId);
    const cleanSchoolCode = dto.schoolCode?.trim().toUpperCase();
    const cleanMatric = dto.matricOrAdmissionNo?.trim();

    if (!cleanSchoolCode || !cleanMatric) {
      throw new BadRequestException(
        'School Code and Student Matric / Admission Number are required.',
      );
    }

    const school = await this.prisma.school.findFirst({
      where: {
        OR: [
          { schoolCode: { equals: cleanSchoolCode, mode: 'insensitive' } },
          { slug: { equals: cleanSchoolCode.toLowerCase(), mode: 'insensitive' } },
        ],
      },
    });
    if (!school) {
      throw new NotFoundException(
        `No institution found with code "${cleanSchoolCode}".`,
      );
    }

    const studentProfile = await this.prisma.studentProfile.findFirst({
      where: {
        schoolId: school.id,
        OR: [
          { matricOrAdmissionNo: { equals: cleanMatric, mode: 'insensitive' } },
          { user: { loginId: { equals: cleanMatric, mode: 'insensitive' } } },
          { user: { email: { equals: cleanMatric, mode: 'insensitive' } } },
        ],
      },
      include: {
        user: { select: { id: true, fullName: true, email: true } },
      },
    });

    if (!studentProfile) {
      throw new NotFoundException(
        `No student found with Matric/Admission No "${cleanMatric}" in ${school.name}.`,
      );
    }

    // If guardianEmail or guardianPhone is configured on StudentProfile, verify match if provided
    const storedEmail = studentProfile.guardianEmail?.trim().toLowerCase();
    const storedPhone = studentProfile.guardianPhone?.replace(/\D/g, '');
    const providedVerify = dto.guardianPhoneOrEmail?.trim().toLowerCase() || '';
    const providedDigits = providedVerify.replace(/\D/g, '');

    if ((storedEmail || storedPhone) && providedVerify) {
      const emailMatches = storedEmail && storedEmail === providedVerify;
      const phoneMatches =
        storedPhone &&
        providedDigits.length >= 7 &&
        (storedPhone.endsWith(providedDigits.slice(-7)) ||
          providedDigits.endsWith(storedPhone.slice(-7)));

      if (!emailMatches && !phoneMatches && caller.user.email.toLowerCase() !== storedEmail) {
        throw new ForbiddenException(
          'The guardian email or phone provided does not match the guardian contact on file for this student.',
        );
      }
    }

    const link = await this.prisma.parentChildLink.upsert({
      where: {
        parentId_studentId: {
          parentId: userId,
          studentId: studentProfile.userId,
        },
      },
      update: {
        relationship: dto.relationship?.trim() || 'Parent / Guardian',
      },
      create: {
        parentId: userId,
        studentId: studentProfile.userId,
        schoolId: school.id,
        relationship: dto.relationship?.trim() || 'Parent / Guardian',
        linkedById: userId,
      },
    });

    // Ensure user has PARENT role or membership in the school if they aren't a teacher/admin
    if (caller.user.role === UserRole.STUDENT && !caller.user.schoolId) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { role: UserRole.PARENT, schoolId: school.id },
      });
    }

    await this.prisma.membership
      .upsert({
        where: {
          schoolId_userId: {
            schoolId: school.id,
            userId,
          },
        },
        update: {},
        create: {
          userId,
          schoolId: school.id,
          role: UserRole.PARENT,
          loginId: caller.user.loginId || this.generateParentLoginId(),
          status: MembershipStatus.ACTIVE,
        },
      })
      .catch(() => undefined);

    void this.auditLog.record({
      schoolId: school.id,
      userId,
      actorRole: 'PARENT',
      action: 'PARENT_SELF_LINK_CHILD',
      entityType: 'ParentChildLink',
      entityId: link.id,
      metadata: {
        studentId: studentProfile.userId,
        studentName: studentProfile.user.fullName,
        matricOrAdmissionNo: studentProfile.matricOrAdmissionNo,
      },
    });

    return {
      success: true,
      link,
      studentName: studentProfile.user.fullName,
      schoolName: school.name,
      message: `Successfully linked to ${studentProfile.user.fullName} (${school.name}).`,
    };
  }

  // =========================================================================
  // SCHOOL ADMIN: MANAGE PARENTS, CHILD LINKS & AUTO-PROVISION FROM ROSTER
  // =========================================================================
  async listSchoolParents(userId: string, query: { search?: string } = {}) {
    const caller = await this.resolveCaller(userId);
    if (!caller.schoolId) {
      throw new ForbiddenException('Institution context required');
    }

    const q = query.search?.trim();
    const linksWhere: any = { schoolId: caller.schoolId };
    if (q) {
      linksWhere.OR = [
        { parent: { fullName: { contains: q, mode: 'insensitive' } } },
        { parent: { email: { contains: q, mode: 'insensitive' } } },
        { student: { fullName: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const [links, studentProfilesWithGuardians] = await Promise.all([
      this.prisma.parentChildLink.findMany({
        where: linksWhere,
        include: {
          parent: {
            select: {
              id: true,
              fullName: true,
              email: true,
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
              studentProfile: {
                select: {
                  matricOrAdmissionNo: true,
                  level: true,
                  guardianPhone: true,
                  guardianEmail: true,
                  schoolClass: { select: { name: true } },
                  department: { select: { name: true } },
                },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.studentProfile.findMany({
        where: {
          schoolId: caller.schoolId,
          OR: [
            { guardianName: { not: null } },
            { guardianEmail: { not: null } },
            { guardianPhone: { not: null } },
          ],
        },
        include: {
          user: { select: { id: true, fullName: true, email: true } },
          schoolClass: { select: { name: true } },
          department: { select: { name: true } },
        },
        take: 250,
      }),
    ]);

    const linkedStudentIds = new Set(links.map((l) => l.studentId));
    const unlinkedRosterGuardians = studentProfilesWithGuardians
      .filter((sp) => !linkedStudentIds.has(sp.userId))
      .map((sp) => ({
        studentId: sp.userId,
        studentName: sp.user.fullName,
        matricOrAdmissionNo: sp.matricOrAdmissionNo,
        classOrLevel: sp.schoolClass?.name || sp.level || '—',
        departmentName: sp.department?.name || null,
        guardianName: sp.guardianName,
        guardianRelationship: sp.guardianRelationship || 'Parent / Guardian',
        guardianEmail: sp.guardianEmail,
        guardianPhone: sp.guardianPhone,
      }));

    return {
      success: true,
      links,
      unlinkedRosterGuardians,
      stats: {
        totalLinks: links.length,
        uniqueParents: new Set(links.map((l) => l.parentId)).size,
        unlinkedGuardiansCount: unlinkedRosterGuardians.length,
      },
    };
  }

  async provisionOrLinkParent(
    actorId: string,
    dto: {
      parentFullName: string;
      parentEmail?: string;
      parentPhone?: string;
      relationship?: string;
      studentIds: string[];
      password?: string;
      resetExistingPassword?: boolean;
    },
  ) {
    const caller = await this.resolveCaller(actorId);
    if (
      !caller.schoolId ||
      (caller.role !== UserRole.SCHOOL_ADMIN &&
        caller.role !== UserRole.SUPER_ADMIN)
    ) {
      throw new ForbiddenException(
        'Only School Administrators can provision parent accounts.',
      );
    }

    const fullName = dto.parentFullName?.trim();
    if (!fullName || !Array.isArray(dto.studentIds) || dto.studentIds.length === 0) {
      throw new BadRequestException(
        'Parent full name and at least one student are required.',
      );
    }
    // Email OR phone: many parents have no email. Without one they sign in with their phone number.
    const phone = normalizeNigerianPhone(dto.parentPhone);
    if (!dto.parentEmail?.trim() && !phone) {
      throw new BadRequestException(
        dto.parentPhone?.trim()
          ? `"${dto.parentPhone.trim()}" is not a valid Nigerian phone number. Use e.g. 0803 123 4567.`
          : "Enter the parent's phone number or email address.",
      );
    }
    const hasEmail = Boolean(dto.parentEmail?.trim());
    let email = hasEmail ? requireDeliverableEmail(dto.parentEmail, 'Parent email') : '';
    const contactLabel = hasEmail ? email : (phone as string);

    // A personal (independent) account with this email stays separate: the school gets its own
    // parent account. Reuse only this school's account, or a parent account from another school.
    let parentUser = hasEmail
      ? ((await this.prisma.user.findFirst({ where: { email, deletedAt: null, schoolId: caller.schoolId } })) ??
        (await this.prisma.user.findFirst({
          where: { email, deletedAt: null, role: UserRole.PARENT, schoolId: { not: null } },
          orderBy: { createdAt: 'asc' },
        })))
      : await this.prisma.user.findFirst({
          where: { deletedAt: null, OR: [{ loginId: phone }, { memberships: { some: { loginId: phone } } }] },
        });
    if (!parentUser && !hasEmail) {
      email = (
        await resolveAccountEmail(null, phone, 'Parent email', async (e) =>
          Boolean(await this.prisma.user.findFirst({ where: { email: e }, select: { id: true } })),
        )
      ).email;
    }
    if (parentUser?.role === UserRole.SUPER_ADMIN) {
      throw new BadRequestException(
        `"${contactLabel}" is already used by another account. Please use a different ${hasEmail ? 'email' : 'phone number'}.`,
      );
    }
    // SECURITY: a school may only (re)set the password of a PARENT account that belongs to it.
    // Any other existing account (a teacher, another school's user...) is linked as-is and keeps
    // its own password — otherwise an admin could take over someone else's account by email.
    const canManagePassword =
      !parentUser ||
      (parentUser.role === UserRole.PARENT &&
        (!parentUser.schoolId || parentUser.schoolId === caller.schoolId));
    const desiredPassword = dto.password?.trim() || this.generateTempPassword();
    let temporaryPassword: string | null = desiredPassword;
    const loginId = parentUser?.loginId || (!hasEmail && phone) || this.generateParentLoginId();

    if (!parentUser) {
      const passwordHash = await bcrypt.hash(desiredPassword, 10);
      parentUser = await this.prisma.user.create({
        data: {
          email,
          fullName,
          username: fullName,
          passwordHash,
          role: UserRole.PARENT,
          schoolId: caller.schoolId,
          loginId,
          mustChangePassword: true,
          referralCode: `PAR-${randomUUID().slice(0, 6).toUpperCase()}`,
        },
      });
    } else if (
      canManagePassword &&
      (dto.password?.trim() || dto.resetExistingPassword || parentUser.mustChangePassword)
    ) {
      const passwordHash = await bcrypt.hash(desiredPassword, 10);
      parentUser = await this.prisma.user.update({
        where: { id: parentUser.id },
        data: {
          passwordHash,
          loginId,
          fullName: parentUser.fullName || fullName,
          schoolId: parentUser.schoolId || caller.schoolId,
        },
      });
    } else {
      temporaryPassword = null;
    }

    // Tenant rule: one role per school. Never turn a teacher / admin / student of this school into a parent.
    const existingHere = await this.prisma.membership.findUnique({
      where: { schoolId_userId: { schoolId: caller.schoolId, userId: parentUser.id } },
      select: { role: true },
    });
    if (existingHere && existingHere.role !== UserRole.PARENT) {
      throw new BadRequestException(
        `"${contactLabel}" already belongs to someone with a ${String(existingHere.role).replace('SCHOOL_', '').toLowerCase()} role in this school. ` +
          'Each person can have only one role in a school. Please use a different email or phone number for the parent.',
      );
    }

    await this.prisma.membership
      .upsert({
        where: {
          schoolId_userId: {
            schoolId: caller.schoolId,
            userId: parentUser.id,
          },
        },
        update: {
          role: UserRole.PARENT,
          status: MembershipStatus.ACTIVE,
        },
        create: {
          userId: parentUser.id,
          schoolId: caller.schoolId,
          role: UserRole.PARENT,
          loginId,
          status: MembershipStatus.ACTIVE,
          mustChangePassword: Boolean(temporaryPassword),
        },
      })
      .catch(() => undefined);

    const createdLinks = [];
    for (const sid of dto.studentIds) {
      const student = await this.prisma.user.findFirst({
        where: { id: sid, schoolId: caller.schoolId },
        include: { studentProfile: true },
      });
      if (!student) continue;

      const link = await this.prisma.parentChildLink.upsert({
        where: {
          parentId_studentId: {
            parentId: parentUser.id,
            studentId: student.id,
          },
        },
        update: {
          relationship: dto.relationship?.trim() || 'Parent / Guardian',
        },
        create: {
          parentId: parentUser.id,
          studentId: student.id,
          schoolId: caller.schoolId,
          relationship: dto.relationship?.trim() || 'Parent / Guardian',
          linkedById: actorId,
        },
      });
      createdLinks.push(link);

      // Sync guardian details back onto StudentProfile if missing
      if (student.studentProfile) {
        await this.prisma.studentProfile
          .update({
            where: { id: student.studentProfile.id },
            data: {
              guardianName: student.studentProfile.guardianName || fullName,
              guardianEmail: student.studentProfile.guardianEmail || (isDeliverableEmail(email) ? email : null),
              guardianPhone:
                student.studentProfile.guardianPhone || phone || dto.parentPhone?.trim() || null,
              guardianRelationship:
                student.studentProfile.guardianRelationship ||
                dto.relationship?.trim() ||
                'Parent / Guardian',
            },
          })
          .catch(() => undefined);
      }
    }

    if (temporaryPassword && isDeliverableEmail(parentUser.email)) {
      const html = this.emailProvider.buildBrandedEmailHtml({
        recipientName: fullName,
        title: `Parent & Guardian Portal Access — ${caller.schoolName}`,
        category: 'PARENT PORTAL CREDENTIALS',
        body: [
          `You have been granted Parent/Guardian Portal access at ${caller.schoolName} on StudentSpark.`,
          ``,
          `School Code: ${caller.schoolCode}`,
          `Login Email / ID: ${parentUser.email} (or ${loginId})`,
          `Temporary Password: ${temporaryPassword}`,
          ``,
          `Sign in on the StudentSpark mobile app to monitor your child's live attendance, terminal report cards, school fees, and official circulars.`,
        ].join('\n'),
      });
      void this.emailProvider
        .sendEmail({
          to: parentUser.email,
          subject: `👨‍👩‍👧 Parent Portal Credentials — ${caller.schoolName}`,
          html,
        })
        .catch(() => undefined);
    }

    void this.auditLog.record({
      schoolId: caller.schoolId,
      userId: actorId,
      actorRole: String(caller.role),
      action: 'SCHOOL_ADMIN_PROVISION_PARENT',
      entityType: 'ParentChildLink',
      entityId: parentUser.id,
      metadata: {
        parentEmail: isDeliverableEmail(parentUser.email) ? parentUser.email : null,
        parentPhone: phone,
        linkedStudentsCount: createdLinks.length,
      },
    });

    return {
      success: true,
      parent: {
        id: parentUser.id,
        fullName: parentUser.fullName,
        email: isDeliverableEmail(parentUser.email) ? parentUser.email : null,
        hasEmail: isDeliverableEmail(parentUser.email),
        phone,
        loginId,
        temporaryPassword,
        schoolCode: caller.schoolCode,
      },
      linksCount: createdLinks.length,
      message: temporaryPassword
        ? `Parent account created & linked (${createdLinks.length} child(ren)). ${
            isDeliverableEmail(parentUser.email)
              ? 'Credentials emailed and ready to share.'
              : `They sign in with ${loginId} and the temporary password.`
          }`
        : `Existing parent account linked to ${createdLinks.length} child(ren).`,
    };
  }

  async autoProvisionParentsFromRoster(
    actorId: string,
    dto?: { defaultPassword?: string },
  ) {
    const caller = await this.resolveCaller(actorId);
    if (
      !caller.schoolId ||
      (caller.role !== UserRole.SCHOOL_ADMIN &&
        caller.role !== UserRole.SUPER_ADMIN)
    ) {
      throw new ForbiddenException(
        'Only School Administrators can auto-provision parent accounts.',
      );
    }

    // An explicit default chosen by the admin is honoured; otherwise every parent gets their
    // own random first-login password.
    const explicitDefaultPassword = dto?.defaultPassword?.trim() || null;

    const profiles = await this.prisma.studentProfile.findMany({
      where: {
        schoolId: caller.schoolId,
        OR: [
          { guardianEmail: { not: null } },
          { guardianPhone: { not: null } },
        ],
      },
      include: {
        user: { select: { id: true, fullName: true } },
      },
    });

    // Group siblings by guardianEmail or normalized guardianPhone
    const groups = new Map<
      string,
      {
        guardianName: string;
        guardianEmail: string | null;
        guardianPhone?: string | null;
        relationship: string;
        studentIds: string[];
      }
    >();

    const skippedNoEmail: string[] = [];
    for (const sp of profiles) {
      const rawEmail = sp.guardianEmail?.trim().toLowerCase();
      const cleanEmail = rawEmail && isDeliverableEmail(rawEmail) ? rawEmail : null;
      const normPhone = normalizeNigerianPhone(sp.guardianPhone);
      // A real email, or else a valid Nigerian phone (the parent then signs in with the phone).
      const key = cleanEmail || (normPhone ? `phone:${normPhone}` : null);
      if (!key) {
        if (rawEmail || sp.guardianPhone?.trim()) {
          skippedNoEmail.push(sp.guardianName?.trim() || `Guardian of ${sp.user.fullName || 'student'}`);
        }
        continue;
      }
      const fallbackEmail = cleanEmail;

      const existing = groups.get(key);
      if (existing) {
        if (!existing.studentIds.includes(sp.userId)) {
          existing.studentIds.push(sp.userId);
        }
      } else {
        groups.set(key, {
          guardianName:
            sp.guardianName?.trim() || `Parent of ${sp.user.fullName || 'Student'}`,
          guardianEmail: fallbackEmail,
          guardianPhone: sp.guardianPhone,
          relationship: sp.guardianRelationship || 'Parent / Guardian',
          studentIds: [sp.userId],
        });
      }
    }

    const provisionedCredentials: Array<{
      parentName: string;
      email: string;
      loginId: string;
      temporaryPassword: string | null;
      schoolCode: string | null;
      childrenCount: number;
    }> = [];

    for (const grp of groups.values()) {
      const parentPassword = explicitDefaultPassword || this.generateTempPassword();
      const res = await this.provisionOrLinkParent(actorId, {
        parentFullName: grp.guardianName,
        parentEmail: grp.guardianEmail || undefined,
        parentPhone: grp.guardianPhone || undefined,
        relationship: grp.relationship,
        studentIds: grp.studentIds,
        password: parentPassword,
        resetExistingPassword: true,
      });
      provisionedCredentials.push({
        parentName: grp.guardianName,
        email: grp.guardianEmail || '',
        loginId: res.parent.loginId,
        temporaryPassword: res.parent.temporaryPassword || null,
        schoolCode: caller.schoolCode,
        childrenCount: res.linksCount,
      });
    }

    return {
      success: true,
      provisionedCount: provisionedCredentials.length,
      defaultPasswordUsed: explicitDefaultPassword,
      credentials: provisionedCredentials,
      skippedWithoutEmail: skippedNoEmail,
      message:
        (provisionedCredentials.length > 0
          ? `Provisioned & linked ${provisionedCredentials.length} parent/guardian account(s). Each has their own first-login password (see credentials).`
          : 'No guardians with a valid email address or phone number were found.') +
        (skippedNoEmail.length
          ? ` Skipped ${skippedNoEmail.length} guardian(s) without a valid email or Nigerian phone number — fix it on the student record, then run this again.`
          : ''),
    };
  }

  async resetParentPassword(
    actorId: string,
    parentUserId: string,
    dto?: { password?: string },
  ) {
    const caller = await this.resolveCaller(actorId);
    if (
      !caller.schoolId ||
      (caller.role !== UserRole.SCHOOL_ADMIN &&
        caller.role !== UserRole.SUPER_ADMIN)
    ) {
      throw new ForbiddenException(
        'Only School Administrators can reset parent passwords.',
      );
    }

    const parentUser = await this.prisma.user.findUnique({
      where: { id: parentUserId },
    });
    if (!parentUser) {
      throw new NotFoundException('Parent account not found.');
    }
    // SECURITY: only parent accounts that belong to the caller's school can be reset here.
    if (caller.role !== UserRole.SUPER_ADMIN) {
      const belongsHere =
        parentUser.role === UserRole.PARENT &&
        (parentUser.schoolId === caller.schoolId ||
          (await this.prisma.membership.findFirst({
            where: { userId: parentUser.id, schoolId: caller.schoolId, role: UserRole.PARENT },
            select: { id: true },
          })) !== null);
      if (!belongsHere) {
        throw new NotFoundException('Parent account not found.');
      }
    }

    const newTempPassword = dto?.password?.trim() || this.generateTempPassword();
    const passwordHash = await bcrypt.hash(newTempPassword, 10);
    const loginId = parentUser.loginId || this.generateParentLoginId();

    await this.prisma.user.update({
      where: { id: parentUser.id },
      data: {
        passwordHash,
        loginId,
        mustChangePassword: true,
      },
    });

    return {
      success: true,
      parent: {
        id: parentUser.id,
        fullName: parentUser.fullName,
        email: isDeliverableEmail(parentUser.email) ? parentUser.email : null,
        hasEmail: isDeliverableEmail(parentUser.email),
        loginId,
        temporaryPassword: newTempPassword,
        schoolCode: caller.schoolCode,
      },
      message: `Password for ${parentUser.fullName || parentUser.email} set to "${newTempPassword}".`,
    };
  }

  async unlinkParentChild(actorId: string, linkId: string) {
    const caller = await this.resolveCaller(actorId);
    const link = await this.prisma.parentChildLink.findUnique({
      where: { id: linkId },
    });
    if (!link) throw new NotFoundException('Parent-child link not found');

    const canDelete =
      caller.role === UserRole.SUPER_ADMIN ||
      link.parentId === actorId ||
      (caller.role === UserRole.SCHOOL_ADMIN && caller.schoolId === link.schoolId);

    if (!canDelete) {
      throw new ForbiddenException('Not authorized to remove this link');
    }

    await this.prisma.parentChildLink.delete({ where: { id: linkId } });
    return { success: true, message: 'Guardian link removed.' };
  }
}
