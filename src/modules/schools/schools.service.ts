import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { assertPasswordNotUsedBySameEmail } from '../../common/utils/same-email-accounts.util.js';
import AdmZip from 'adm-zip';
import * as bcrypt from 'bcryptjs';
import { SchoolEntitlementsService } from '../entitlements/school-entitlements.service.js';
import { AuthSessionsService } from '../auth/auth-sessions.service.js';
import { SignJWT } from 'jose';
import { randomBytes, randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import {
  generateInitialPassword,
  generateParentLinkCode,
  isDeliverableEmail,
  normalizeNigerianPhone,
  requireDeliverableEmail,
  resolveAccountEmail,
} from '../../common/utils/credentials.util.js';

export interface InstitutionTerminology {
  unitLabel: string;
  departmentLabel: string;
  levelLabel: string;
  courseLabel: string;
  educatorLabel: string;
  studentIdLabel: string;
  periodLabel: string;
  degreeOrCertificateLabel: string;
}

const DEFAULT_TERMINOLOGY: Record<string, InstitutionTerminology> = {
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

/** Normalized class / department key used by imports ("JSS 1-A" -> "JSS1A"). */
export const normalizeImportKey = (val: string) => (val || '').replace(/[\s\-_]+/g, '').toUpperCase();

/** Reported row number: the spreadsheet row the client sent (sourceRow), else the 1-based position. */
export function importRowNumber(row: { sourceRow?: unknown } | null | undefined, index: number): number {
  const n = Number(row?.sourceRow);
  return Number.isInteger(n) && n > 0 ? n : index + 1;
}

/** Client mappings resolved to normalized name -> id (null = no mappings sent). */
export interface StudentImportResolvedMappings {
  classMappings: Record<string, string> | null;
  departmentMappings: Record<string, string> | null;
}

export interface StudentImportContext {
  deptMap: Map<string, string>;
  classMap: Map<string, string>;
  classMappings: Record<string, string> | null;
  departmentMappings: Record<string, string> | null;
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** 0..1 similarity of two normalized names: normalized Levenshtein, or shared prefix + same digits. */
export function importNameSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const lev = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  const digitsA = a.replace(/\D/g, '');
  const digitsB = b.replace(/\D/g, '');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  const prefixDigit =
    digitsA && digitsA === digitsB && prefix >= 2 ? 0.5 + (0.5 * prefix) / Math.min(a.length, b.length) : 0;
  return Math.max(lev, prefixDigit);
}

@Injectable()
export class SchoolsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly sessions: AuthSessionsService,
    private readonly entitlements: SchoolEntitlementsService,
  ) {}

  /**
   * Seats used vs the school's plan limits. Students and staff are counted from school memberships
   * (one per person per school). No plan assigned = no limit.
   */
  async getSeatUsage(schoolId: string) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: { id: true, name: true, maxSeats: true, tier: { select: { name: true, maxStudentSeats: true, maxStaffSeats: true } } },
    });
    if (!school) throw new NotFoundException('School not found');
    const [studentMembers, studentProfiles, staffMembers, teacherProfiles, flags] = await Promise.all([
      this.prisma.membership.count({ where: { schoolId, role: 'STUDENT' } }),
      this.prisma.studentProfile.count({ where: { schoolId } }),
      this.prisma.membership.count({ where: { schoolId, role: { in: ['TEACHER', 'SCHOOL_ADMIN', 'SCHOOL_FINANCE'] } } }),
      this.prisma.teacherProfile.count({ where: { schoolId } }),
      this.entitlements.getBillingEnforcementFlags(),
    ]);
    // Older accounts may have a profile but no membership row: count whichever is larger.
    const students = Math.max(studentMembers, studentProfiles);
    const staff = Math.max(staffMembers, teacherProfiles);
    // No plan assigned: the default free tier's seats apply (not unlimited).
    const limits = await this.entitlements.getSeatLimits(schoolId);
    const studentLimit = limits.students;
    const staffLimit = limits.staff;
    return {
      success: true,
      planName: limits.planName || school.tier?.name || null,
      /** Limits only block new members once "Enforce School Subscriptions" is on. */
      enforced: flags.enforceInstitutionSubscriptions,
      students: { used: students, limit: studentLimit, left: studentLimit === null ? null : Math.max(0, studentLimit - students) },
      staff: { used: staff, limit: staffLimit, left: staffLimit === null ? null : Math.max(0, staffLimit - staff) },
    };
  }

  /** Blocks adding students / staff beyond the plan's seats (when school subscriptions are enforced). */
  async assertSeatsAvailable(schoolId: string, kind: 'students' | 'staff', adding = 1) {
    const usage = await this.getSeatUsage(schoolId);
    if (!usage.enforced) return usage;
    const bucket = usage[kind];
    if (bucket.limit === null || bucket.used + adding <= bucket.limit) return usage;
    const noun = kind === 'students' ? 'student' : 'staff';
    throw new ForbiddenException({
      code: 'SEAT_LIMIT_REACHED',
      kind,
      used: bucket.used,
      limit: bucket.limit,
      left: bucket.left,
      planName: usage.planName,
      message:
        adding > 1 && (bucket.left ?? 0) > 0
          ? `You're adding ${adding} ${noun}s but your plan (${usage.planName}) has only ${bucket.left} ${noun} seat${bucket.left === 1 ? '' : 's'} left (${bucket.used} of ${bucket.limit} used). Remove some rows or ask StudentSpark to upgrade your plan.`
          : `Your plan (${usage.planName}) allows ${bucket.limit} ${noun} seat${bucket.limit === 1 ? '' : 's'} and all are in use. Remove an inactive ${noun} or ask StudentSpark to upgrade your plan.`,
    });
  }

  /**
   * Resolve school by code or slug for public login UI preview
   */
  async lookupSchool(codeOrSlug: string) {
    const clean = codeOrSlug?.trim();
    if (!clean) throw new NotFoundException('School code or slug is required');

    const school = await this.prisma.school.findFirst({
      where: {
        OR: [
          { schoolCode: clean.toUpperCase() },
          { slug: clean.toLowerCase() },
          { id: clean },
        ],
      },
      select: {
        id: true,
        name: true,
        slug: true,
        schoolCode: true,
        institutionType: true,
        logoUrl: true,
        primaryColor: true,
        secondaryColor: true,
        terminologyConfig: true,
      },
    });

    if (!school) {
      throw new NotFoundException(`No institution found with code or handle "${clean}"`);
    }

    const type = school.institutionType || 'SECONDARY';
    const baseTerminology = DEFAULT_TERMINOLOGY[type] || DEFAULT_TERMINOLOGY.SECONDARY;
    const customConfig = { ...((school.terminologyConfig as any) || {}) };
    if (customConfig.departmentLabel === 'Stream / Track') {
      customConfig.departmentLabel = 'Department';
    }
    const finalTerminology = {
      ...baseTerminology,
      ...customConfig,
    };

    return {
      success: true,
      school: {
        ...school,
        terminology: finalTerminology,
      },
    };
  }

  /**
   * Get dynamic terminology for a specific school
   */
  async getSchoolTerminology(schoolId: string) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: {
        id: true,
        name: true,
        institutionType: true,
        terminologyConfig: true,
      },
    });

    const type = school?.institutionType || 'SECONDARY';
    const base = DEFAULT_TERMINOLOGY[type] || DEFAULT_TERMINOLOGY.SECONDARY;
    const custom = { ...((school?.terminologyConfig as any) || {}) };
    if (custom.departmentLabel === 'Stream / Track') {
      custom.departmentLabel = 'Department';
    }

    return {
      success: true,
      schoolId,
      institutionType: type,
      terminology: {
        ...base,
        ...custom,
      },
    };
  }

  async getSchoolPortalDashboard(schoolId: string) {
    const [school, unitsCount, departmentsCount, classesCount, teachersCount, studentsCount] =
      await Promise.all([
        this.prisma.school.findUnique({ where: { id: schoolId } }),
        this.prisma.academicUnit.count({ where: { schoolId } }),
        this.prisma.department.count({ where: { schoolId } }),
        this.prisma.schoolClass.count({ where: { schoolId } }),
        this.prisma.teacherProfile.count({ where: { schoolId } }),
        this.prisma.studentProfile.count({ where: { schoolId } }),
      ]);

    if (!school) throw new NotFoundException('School not found');

    const terminology = await this.getSchoolTerminology(schoolId);

    return {
      schoolId,
      schoolName: school.name,
      schoolLogoUrl: school.logoUrl ?? null,
      logoUrl: school.logoUrl ?? null,
      institutionType: school.institutionType,
      /** Students/teachers/parents need an email code on new devices (admins always do). */
      requireLoginCode: Boolean(school.requireLoginCode),
      terminology: terminology.terminology,
      stats: {
        unitsCount,
        departmentsCount,
        classesCount,
        teachersCount,
        studentsCount,
      },
    };
  }

  async revealMasterSecret(schoolId: string, adminUserId: string, adminPassword?: string) {
    if (!adminPassword?.trim()) {
      throw new BadRequestException('Admin password is required to reveal the master secret key.');
    }

    const adminUser = await this.prisma.user.findUnique({
      where: { id: adminUserId },
    });
    if (!adminUser || !adminUser.passwordHash) {
      throw new UnauthorizedException('Admin user not found or unauthenticated.');
    }

    const isMatch = await bcrypt.compare(adminPassword, adminUser.passwordHash);
    if (!isMatch) {
      throw new UnauthorizedException('Incorrect admin password. Verification failed.');
    }

    let school = await this.prisma.school.findUnique({
      where: { id: schoolId },
    });
    if (!school) {
      throw new NotFoundException('Institution not found.');
    }

    // Auto-generate high-entropy master secret key if none exists yet
    if (!school.masterSecretKey) {
      const generatedKey = `SEC-SPK-${randomUUID().replace(/-/g, '').toUpperCase()}`;
      school = await this.prisma.school.update({
        where: { id: schoolId },
        data: {
          masterSecretKey: generatedKey,
          secretKeyCreatedAt: new Date(),
        },
      });
    }

    return {
      success: true,
      schoolId: school.id,
      schoolName: school.name,
      masterSecretKey: school.masterSecretKey,
      secretKeyCreatedAt: school.secretKeyCreatedAt,
    };
  }

  // ============================================================================
  // HIERARCHY ENGINE: ACADEMIC UNITS, DEPARTMENTS, CLASSES & SUBJECTS
  // ============================================================================

  async getSchoolHierarchy(schoolId: string) {
    const [units, unassignedDepartments, allClasses, allSubjects] = await Promise.all([
      this.prisma.academicUnit.findMany({
        where: { schoolId },
        include: {
          departments: {
            include: {
              classes: true,
              subjects: true,
            },
          },
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.department.findMany({
        where: { schoolId, unitId: null },
        include: {
          classes: true,
          subjects: true,
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.schoolClass.findMany({
        where: { schoolId },
        include: {
          department: true,
          subjects: true,
          _count: {
            select: {
              studentProfiles: true,
              subjects: true,
            },
          },
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.schoolSubject.findMany({
        where: { schoolId },
        include: {
          schoolClass: true,
          department: true,
          assignedTeachers: {
            // Explicit select: never leak passwordHash / internal user fields.
            include: { user: { select: { id: true, email: true, fullName: true, username: true, avatarUrl: true, role: true, schoolId: true, classId: true, loginId: true, studentCode: true, mustChangePassword: true, isSuspended: true, plan: true } } },
          },
        },
        orderBy: { name: 'asc' },
      }),
    ]);

    const formTeacherIds = Array.from(
      new Set(allClasses.map((c) => c.formTeacherId).filter((id): id is string => Boolean(id))),
    );
    const formTeacherMap = new Map<
      string,
      { id: string; fullName: string; avatarUrl: string | null; email: string }
    >();
    if (formTeacherIds.length > 0) {
      const ftUsers = await this.prisma.user.findMany({
        where: { id: { in: formTeacherIds }, schoolId },
        select: { id: true, fullName: true, avatarUrl: true, email: true },
      });
      ftUsers.forEach((u) => {
        formTeacherMap.set(u.id, {
          id: u.id,
          fullName: u.fullName || 'Teacher',
          avatarUrl: u.avatarUrl || null,
          email: u.email,
        });
      });
    }

    const enrichedClasses = allClasses.map((cls) => ({
      ...cls,
      formTeacher: cls.formTeacherId ? formTeacherMap.get(cls.formTeacherId) || null : null,
    }));

    return {
      success: true,
      academicUnits: units,
      unassignedDepartments,
      allClasses: enrichedClasses,
      allSubjects,
    };
  }

  async createAcademicUnit(
    schoolId: string,
    dto: { name: string; code: string; unitType?: string; description?: string },
  ) {
    if (!dto.name?.trim() || !dto.code?.trim()) {
      throw new BadRequestException('Unit name and code are required.');
    }
    const cleanName = dto.name.trim();
    const cleanCode = dto.code.trim().toUpperCase();
    const existing = await this.prisma.academicUnit.findFirst({
      where: {
        schoolId,
        OR: [
          { code: cleanCode },
          { name: { equals: cleanName, mode: 'insensitive' } },
        ],
      },
    });
    if (existing) {
      throw new BadRequestException(
        `Section / Faculty "${cleanName}" (or code "${cleanCode}") already exists in this institution.`,
      );
    }

    const unit = await this.prisma.academicUnit.create({
      data: {
        schoolId,
        name: cleanName,
        code: cleanCode,
        unitType: dto.unitType || 'FACULTY',
        description: dto.description?.trim(),
      },
    });

    return { success: true, academicUnit: unit };
  }

  async updateAcademicUnit(
    schoolId: string,
    unitId: string,
    dto: { name?: string; code?: string; unitType?: string; description?: string },
  ) {
    const existing = await this.prisma.academicUnit.findFirst({
      where: { id: unitId, schoolId },
    });
    if (!existing) {
      throw new NotFoundException('Section / Faculty not found.');
    }

    const cleanName = dto.name?.trim() || existing.name;
    const cleanCode = dto.code?.trim().toUpperCase() || existing.code;
    const conflict = await this.prisma.academicUnit.findFirst({
      where: {
        schoolId,
        id: { not: unitId },
        OR: [
          { code: cleanCode },
          { name: { equals: cleanName, mode: 'insensitive' } },
        ],
      },
    });
    if (conflict) {
      throw new BadRequestException(
        `Another Section / Faculty already uses "${cleanName}" or code "${cleanCode}".`,
      );
    }

    const updated = await this.prisma.academicUnit.update({
      where: { id: unitId },
      data: {
        name: cleanName,
        code: cleanCode,
        unitType: dto.unitType?.trim() || existing.unitType,
        description:
          dto.description !== undefined ? dto.description?.trim() || null : undefined,
      },
    });
    return { success: true, academicUnit: updated };
  }

  async deleteAcademicUnit(schoolId: string, unitId: string) {
    const existing = await this.prisma.academicUnit.findFirst({
      where: { id: unitId, schoolId },
    });
    if (!existing) {
      throw new NotFoundException('Section / Faculty not found.');
    }
    await this.prisma.department.updateMany({
      where: { schoolId, unitId },
      data: { unitId: null },
    });
    await this.prisma.academicUnit.delete({ where: { id: unitId } });
    return { success: true, deletedId: unitId };
  }

  async createDepartment(
    schoolId: string,
    dto: { name: string; code: string; unitId?: string },
  ) {
    if (!dto.name?.trim() || !dto.code?.trim()) {
      throw new BadRequestException('Department name and code are required.');
    }
    const cleanName = dto.name.trim();
    const cleanCode = dto.code.trim().toUpperCase();
    const existing = await this.prisma.department.findFirst({
      where: {
        schoolId,
        OR: [
          { code: cleanCode },
          { name: { equals: cleanName, mode: 'insensitive' } },
        ],
      },
    });
    if (existing) {
      throw new BadRequestException(
        `Department "${cleanName}" (or code "${cleanCode}") already exists in this institution.`,
      );
    }

    const dept = await this.prisma.department.create({
      data: {
        schoolId,
        name: cleanName,
        code: cleanCode,
        unitId: dto.unitId || null,
      },
      include: { unit: true },
    });

    return { success: true, department: dept };
  }

  async updateDepartment(
    schoolId: string,
    deptId: string,
    dto: { name?: string; code?: string; unitId?: string | null },
  ) {
    const existing = await this.prisma.department.findFirst({
      where: { id: deptId, schoolId },
    });
    if (!existing) {
      throw new NotFoundException('Department not found.');
    }

    const cleanName = dto.name?.trim() || existing.name;
    const cleanCode = dto.code?.trim().toUpperCase() || existing.code;
    const conflict = await this.prisma.department.findFirst({
      where: {
        schoolId,
        id: { not: deptId },
        OR: [
          { code: cleanCode },
          { name: { equals: cleanName, mode: 'insensitive' } },
        ],
      },
    });
    if (conflict) {
      throw new BadRequestException(
        `Another department already uses "${cleanName}" or code "${cleanCode}".`,
      );
    }

    const updated = await this.prisma.department.update({
      where: { id: deptId },
      data: {
        name: cleanName,
        code: cleanCode,
        unitId: dto.unitId !== undefined ? dto.unitId || null : undefined,
      },
      include: { unit: true },
    });
    return { success: true, department: updated };
  }

  async deleteDepartment(schoolId: string, deptId: string) {
    const existing = await this.prisma.department.findFirst({
      where: { id: deptId, schoolId },
    });
    if (!existing) {
      throw new NotFoundException('Department not found.');
    }
    await Promise.all([
      this.prisma.schoolClass.updateMany({
        where: { schoolId, departmentId: deptId },
        data: { departmentId: null },
      }),
      this.prisma.schoolSubject.updateMany({
        where: { schoolId, departmentId: deptId },
        data: { departmentId: null },
      }),
    ]);
    await this.prisma.department.delete({ where: { id: deptId } });
    return { success: true, deletedId: deptId };
  }

  private normalizeCreditUnits(raw?: number | string | null): number | null {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      return null;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 30) {
      return null;
    }
    return Math.floor(parsed);
  }

  private buildAutoCourseCode(name: string, classNameOrCode?: string): string {
    const clean = name.replace(/[^a-zA-Z0-9\s]/g, '').trim();
    const words = clean.split(/\s+/).filter(Boolean);
    const subjPart =
      words.length >= 2
        ? words
            .slice(0, 3)
            .map((w) => w[0])
            .join('')
            .toUpperCase()
        : clean.slice(0, 3).toUpperCase() || 'SUB';
    const classPart = (classNameOrCode || '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 8);
    return classPart ? `${subjPart}-${classPart}` : `${subjPart}101`;
  }

  async createSchoolClass(
    schoolId: string,
    dto: {
      name: string;
      levelCode?: string;
      departmentId?: string;
      termOrSemester?: string;
      subjects?: Array<{
        name: string;
        courseCode?: string;
        creditUnits?: number | null;
        departmentId?: string;
      }>;
    },
  ) {
    if (!dto.name?.trim()) {
      throw new BadRequestException('Class/level name is required.');
    }
    const cleanName = dto.name.trim();
    const normalizeClassKey = (val: string) =>
      val.replace(/[\s\-_]+/g, '').toUpperCase();

    const targetKey = normalizeClassKey(cleanName);
    const existingClasses = await this.prisma.schoolClass.findMany({
      where: { schoolId },
      select: { id: true, name: true, departmentId: true },
    });

    const duplicate = existingClasses.find((c) => {
      const sameNormalizedName = normalizeClassKey(c.name) === targetKey;
      if (!sameNormalizedName) return false;
      // If a departmentId is specified on both and they differ (e.g. 100L CSC vs 100L EEE), allow only if departmentId differs
      if (dto.departmentId && c.departmentId && dto.departmentId !== c.departmentId) {
        return false;
      }
      return true;
    });

    if (duplicate) {
      throw new BadRequestException(
        `Class "${cleanName}" already exists. Same class cannot be created twice unless differentiated by arm letters (e.g. "${cleanName} A", "${cleanName} B", "${cleanName} C").`,
      );
    }

    const inviteCode = `CLS-${randomUUID().slice(0, 8).toUpperCase()}`;
    const levelCode = dto.levelCode?.trim();
    const schoolClass = await this.prisma.schoolClass.create({
      data: {
        schoolId,
        name: cleanName,
        levelCode,
        departmentId: dto.departmentId || null,
        termOrSemester: dto.termOrSemester?.trim(),
        inviteCode,
      },
      include: { department: true },
    });

    let createdSubjects: any[] = [];
    if (Array.isArray(dto.subjects) && dto.subjects.length > 0) {
      const batchResult = await this.assignSubjectsToClass(schoolId, schoolClass.id, {
        subjects: dto.subjects,
      });
      createdSubjects = batchResult.subjects;
    }

    return {
      success: true,
      schoolClass: {
        ...schoolClass,
        subjects: createdSubjects,
      },
    };
  }

  async assignSubjectsToClass(
    schoolId: string,
    classId: string,
    dto: {
      subjects: Array<{
        name: string;
        courseCode?: string;
        creditUnits?: number | null;
        departmentId?: string;
        minAttendancePercent?: number;
      }>;
    },
  ) {
    const schoolClass = await this.prisma.schoolClass.findFirst({
      where: { id: classId, schoolId },
      include: { subjects: true },
    });
    if (!schoolClass) {
      throw new NotFoundException('Target class not found for this institution.');
    }

    const items = Array.isArray(dto.subjects) ? dto.subjects : [];
    const seenNames = new Set(
      schoolClass.subjects.map((s) => s.name.trim().toLowerCase()),
    );
    const seenCodes = new Set(
      schoolClass.subjects.map((s) => s.courseCode.trim().toUpperCase()),
    );

    const created: any[] = [];
    for (const item of items) {
      const cleanName = item?.name?.trim();
      if (!cleanName) continue;
      if (seenNames.has(cleanName.toLowerCase())) continue;

      let cleanCode = (
        item.courseCode?.trim() ||
        this.buildAutoCourseCode(
          cleanName,
          schoolClass.levelCode || schoolClass.name,
        )
      ).toUpperCase();

      // Ensure course code uniqueness inside the class
      let suffix = 2;
      const baseCode = cleanCode;
      while (seenCodes.has(cleanCode)) {
        cleanCode = `${baseCode}${suffix}`;
        suffix += 1;
      }

      const subject = await this.prisma.schoolSubject.create({
        data: {
          schoolId,
          classId: schoolClass.id,
          departmentId: item.departmentId || schoolClass.departmentId || null,
          name: cleanName,
          courseCode: cleanCode,
          creditUnits: this.normalizeCreditUnits(item.creditUnits),
          minAttendancePercent: item.minAttendancePercent ?? 75.0,
        },
        include: {
          schoolClass: true,
          department: true,
        },
      });
      seenNames.add(cleanName.toLowerCase());
      seenCodes.add(cleanCode);
      created.push(subject);
    }

    return { success: true, subjects: created, count: created.length };
  }

  async createSchoolSubject(
    schoolId: string,
    dto: {
      name: string;
      courseCode?: string;
      creditUnits?: number | null;
      classId?: string;
      classIds?: string[];
      departmentId?: string;
      minAttendancePercent?: number;
    },
  ) {
    const targetClassIds = Array.from(
      new Set([
        ...(Array.isArray(dto.classIds) ? dto.classIds : []),
        ...(dto.classId ? [dto.classId] : []),
      ].filter(Boolean)),
    );

    if (!dto.name?.trim() || targetClassIds.length === 0) {
      throw new BadRequestException(
        'Subject / course name and at least one target class are required.',
      );
    }

    const cleanName = dto.name.trim();
    const classes = await this.prisma.schoolClass.findMany({
      where: { schoolId, id: { in: targetClassIds } },
    });
    if (classes.length === 0) {
      throw new NotFoundException('Target class not found for this institution.');
    }

    const createdSubjects: any[] = [];
    for (const cls of classes) {
      const baseCode = (
        dto.courseCode?.trim() ||
        this.buildAutoCourseCode(cleanName, cls.levelCode || cls.name)
      ).toUpperCase();

      const existingSubject = await this.prisma.schoolSubject.findFirst({
        where: {
          schoolId,
          classId: cls.id,
          OR: [
            { name: { equals: cleanName, mode: 'insensitive' } },
            { courseCode: { equals: baseCode, mode: 'insensitive' } },
          ],
        },
      });

      if (existingSubject) {
        if (classes.length === 1) {
          throw new BadRequestException(
            `Subject / Course "${cleanName}" (${baseCode}) is already registered for ${cls.name}.`,
          );
        }
        continue;
      }

      const subject = await this.prisma.schoolSubject.create({
        data: {
          schoolId,
          classId: cls.id,
          departmentId: dto.departmentId || cls.departmentId || null,
          name: cleanName,
          courseCode: baseCode,
          creditUnits: this.normalizeCreditUnits(dto.creditUnits),
          minAttendancePercent: dto.minAttendancePercent ?? 75.0,
        },
        include: {
          schoolClass: true,
          department: true,
        },
      });
      createdSubjects.push(subject);
    }

    if (createdSubjects.length === 0) {
      throw new BadRequestException(
        `"${cleanName}" is already registered in the selected class(es).`,
      );
    }

    return {
      success: true,
      subject: createdSubjects[0],
      subjects: createdSubjects,
    };
  }

  async updateSchoolClass(
    schoolId: string,
    classId: string,
    dto: {
      name?: string;
      levelCode?: string;
      departmentId?: string | null;
      termOrSemester?: string;
    },
  ) {
    const existing = await this.prisma.schoolClass.findFirst({
      where: { id: classId, schoolId },
    });
    if (!existing) {
      throw new NotFoundException('Class / Level not found.');
    }

    const cleanName = dto.name?.trim() || existing.name;
    const nextDeptId =
      dto.departmentId !== undefined ? dto.departmentId || null : existing.departmentId;

    const normalizeClassKey = (val: string) =>
      val.replace(/[\s\-_]+/g, '').toUpperCase();
    const targetKey = normalizeClassKey(cleanName);

    const peers = await this.prisma.schoolClass.findMany({
      where: { schoolId, id: { not: classId } },
      select: { id: true, name: true, departmentId: true },
    });
    const duplicate = peers.find((c) => {
      if (normalizeClassKey(c.name) !== targetKey) return false;
      if (nextDeptId && c.departmentId && nextDeptId !== c.departmentId) {
        return false;
      }
      return true;
    });
    if (duplicate) {
      throw new BadRequestException(
        `Class "${cleanName}" already exists in this institution.`,
      );
    }

    const updated = await this.prisma.schoolClass.update({
      where: { id: classId },
      data: {
        name: cleanName,
        levelCode:
          dto.levelCode !== undefined
            ? dto.levelCode?.trim().toUpperCase() || null
            : undefined,
        departmentId: nextDeptId,
        termOrSemester:
          dto.termOrSemester !== undefined
            ? dto.termOrSemester?.trim() || null
            : undefined,
      },
      include: { department: true, subjects: true },
    });
    return { success: true, schoolClass: updated };
  }

  async deleteSchoolClass(schoolId: string, classId: string) {
    const existing = await this.prisma.schoolClass.findFirst({
      where: { id: classId, schoolId },
    });
    if (!existing) {
      throw new NotFoundException('Class / Level not found.');
    }
    await Promise.all([
      this.prisma.studentProfile.updateMany({
        where: { schoolId, classId },
        data: { classId: null },
      }),
      this.prisma.user.updateMany({
        where: { schoolId, classId },
        data: { classId: null },
      }),
    ]);
    await this.prisma.schoolClass.delete({ where: { id: classId } });
    return { success: true, deletedId: classId };
  }

  async updateSchoolSubject(
    schoolId: string,
    subjectId: string,
    dto: {
      name?: string;
      courseCode?: string;
      creditUnits?: number | null;
      classId?: string;
      departmentId?: string | null;
      minAttendancePercent?: number;
    },
  ) {
    const existing = await this.prisma.schoolSubject.findFirst({
      where: { id: subjectId, schoolId },
      include: { schoolClass: true },
    });
    if (!existing) {
      throw new NotFoundException('Subject / Course not found.');
    }

    const targetClassId = dto.classId || existing.classId;
    const cleanName = dto.name?.trim() || existing.name;
    const cleanCode = dto.courseCode?.trim().toUpperCase() || existing.courseCode;

    const conflict = await this.prisma.schoolSubject.findFirst({
      where: {
        schoolId,
        classId: targetClassId,
        id: { not: subjectId },
        OR: [
          { name: { equals: cleanName, mode: 'insensitive' } },
          { courseCode: { equals: cleanCode, mode: 'insensitive' } },
        ],
      },
    });
    if (conflict) {
      throw new BadRequestException(
        `Subject "${cleanName}" (${cleanCode}) is already registered in this class.`,
      );
    }

    const updated = await this.prisma.schoolSubject.update({
      where: { id: subjectId },
      data: {
        name: cleanName,
        courseCode: cleanCode,
        classId: targetClassId,
        departmentId:
          dto.departmentId !== undefined ? dto.departmentId || null : undefined,
        creditUnits:
          dto.creditUnits !== undefined
            ? this.normalizeCreditUnits(dto.creditUnits)
            : undefined,
        minAttendancePercent:
          dto.minAttendancePercent !== undefined
            ? Number(dto.minAttendancePercent) || 75.0
            : undefined,
      },
      include: { schoolClass: true, department: true },
    });
    return { success: true, subject: updated };
  }

  async deleteSchoolSubject(schoolId: string, subjectId: string) {
    const existing = await this.prisma.schoolSubject.findFirst({
      where: { id: subjectId, schoolId },
    });
    if (!existing) {
      throw new NotFoundException('Subject / Course not found.');
    }
    await this.prisma.schoolSubject.delete({ where: { id: subjectId } });
    return { success: true, deletedId: subjectId };
  }

  async getSchoolClassDetails(schoolId: string, classId: string) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: { id: true, name: true, institutionType: true },
    });
    if (!school) throw new NotFoundException('Institution not found.');

    const schoolClass = await this.prisma.schoolClass.findFirst({
      where: { id: classId, schoolId },
      include: {
        department: {
          include: { unit: true },
        },
        subjects: {
          include: {
            teacher: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
            assignedTeachers: {
              include: {
                user: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
              },
            },
          },
          orderBy: { name: 'asc' },
        },
        teacherProfiles: {
          include: {
            user: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
            assignedSubjects: {
              where: { classId },
              select: { id: true, name: true, courseCode: true },
            },
          },
        },
      },
    });
    if (!schoolClass) {
      throw new NotFoundException('Class / Level not found in this institution.');
    }

    const instUpper = String(school.institutionType || '').toUpperCase();
    const isTertiary =
      instUpper.includes('UNIV') ||
      instUpper.includes('POLY') ||
      instUpper.includes('COLLEG') ||
      instUpper.includes('TERT');

    const [
      studentProfiles,
      currentTerm,
      attendanceSessions,
      historyRows,
      formTeacherUser,
    ] = await Promise.all([
      this.prisma.studentProfile.findMany({
        where: { schoolId, classId },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              loginId: true,
              createdAt: true,
            },
          },
          department: { select: { id: true, name: true, code: true } },
        },
        orderBy: [{ createdAt: 'desc' }],
      }),
      this.prisma.academicTerm.findFirst({
        where: { session: { schoolId } },
        orderBy: [{ isCurrent: 'desc' }, { createdAt: 'desc' }],
        include: { session: { select: { name: true } } },
      }),
      this.prisma.attendanceSession.findMany({
        where: { schoolId, classId },
        include: {
          subject: { select: { id: true, name: true, courseCode: true } },
          records: { select: { studentId: true, status: true } },
        },
        orderBy: { sessionDate: 'desc' },
        take: 100,
      }),
      this.prisma.classTeacherAssignmentHistory.findMany({
        where: { schoolId, classId },
        include: {
          teacherProfile: {
            include: {
              user: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
            },
          },
        },
        orderBy: [{ assignedAt: 'desc' }],
      }),
      schoolClass.formTeacherId
        ? this.prisma.teacherProfile.findFirst({
            where: { schoolId, userId: schoolClass.formTeacherId },
            include: {
              user: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
            },
          })
        : Promise.resolve(null),
    ]);

    // Attendance metrics overall and per student
    const totalSessions = attendanceSessions.length;
    let presentCount = 0;
    let lateCount = 0;
    let excusedCount = 0;
    let absentCount = 0;
    const studentAttendedMap = new Map<string, number>();

    for (const sess of attendanceSessions) {
      for (const rec of sess.records) {
        if (rec.status === 'PRESENT') {
          presentCount += 1;
          studentAttendedMap.set(
            rec.studentId,
            (studentAttendedMap.get(rec.studentId) || 0) + 1,
          );
        } else if (rec.status === 'LATE') {
          lateCount += 1;
          studentAttendedMap.set(
            rec.studentId,
            (studentAttendedMap.get(rec.studentId) || 0) + 1,
          );
        } else if (rec.status === 'EXCUSED') {
          excusedCount += 1;
          studentAttendedMap.set(
            rec.studentId,
            (studentAttendedMap.get(rec.studentId) || 0) + 1,
          );
        } else {
          absentCount += 1;
        }
      }
    }

    const totalRollCalls = presentCount + lateCount + excusedCount + absentCount;
    const overallAttendancePercent =
      totalRollCalls > 0
        ? Math.round(((presentCount + lateCount + excusedCount) / totalRollCalls) * 100)
        : 100;

    // Leading students in current active term
    let leadingStudents: Array<{
      studentProfileId: string | null;
      userId: string;
      fullName: string;
      avatarUrl: string | null;
      matricOrAdmissionNo: string;
      overallAverage: number;
      gpa: number | null;
      overallPosition: number | null;
      overallOrdinal: string | null;
      subjectsGraded: number;
    }> = [];

    const profileByUserId = new Map(studentProfiles.map((sp) => [sp.userId, sp]));

    if (currentTerm && studentProfiles.length > 0) {
      const reportCards = await this.prisma.terminalReportCard.findMany({
        where: { schoolId, classId, termId: currentTerm.id },
        orderBy: isTertiary
          ? [{ gpa: 'desc' }, { overallAverage: 'desc' }]
          : [{ overallPosition: 'asc' }, { overallAverage: 'desc' }],
        take: 5,
      });

      if (reportCards.length > 0) {
        leadingStudents = reportCards
          .filter((rc) => profileByUserId.has(rc.studentId))
          .map((rc, idx) => {
            const sp = profileByUserId.get(rc.studentId)!;
            return {
              studentProfileId: sp.id,
              userId: sp.userId,
              fullName: sp.user.fullName || 'Student',
              avatarUrl: sp.user.avatarUrl || null,
              matricOrAdmissionNo: sp.matricOrAdmissionNo || sp.user.loginId || 'N/A',
              overallAverage: Math.round((Number(rc.overallAverage) || 0) * 10) / 10,
              gpa: rc.gpa != null ? Math.round(Number(rc.gpa) * 100) / 100 : null,
              overallPosition: rc.overallPosition ?? idx + 1,
              overallOrdinal: rc.overallOrdinal ?? null,
              subjectsGraded: 0,
            };
          });
      } else {
        const gradeRows = await this.prisma.studentSubjectGrade.findMany({
          where: { schoolId, classId, termId: currentTerm.id },
          select: { studentId: true, totalScore: true, gradePoint: true },
        });
        const agg = new Map<string, { sum: number; count: number; gpSum: number }>();
        for (const g of gradeRows) {
          const cur = agg.get(g.studentId) || { sum: 0, count: 0, gpSum: 0 };
          cur.sum += Number(g.totalScore) || 0;
          cur.gpSum += Number(g.gradePoint) || 0;
          cur.count += 1;
          agg.set(g.studentId, cur);
        }
        leadingStudents = Array.from(agg.entries())
          .filter(([uid]) => profileByUserId.has(uid))
          .map(([uid, stats]) => {
            const sp = profileByUserId.get(uid)!;
            return {
              studentProfileId: sp.id,
              userId: uid,
              fullName: sp.user.fullName || 'Student',
              avatarUrl: sp.user.avatarUrl || null,
              matricOrAdmissionNo: sp.matricOrAdmissionNo || sp.user.loginId || 'N/A',
              overallAverage: Math.round((stats.sum / stats.count) * 10) / 10,
              gpa: Math.round((stats.gpSum / stats.count) * 100) / 100,
              overallPosition: null,
              overallOrdinal: null,
              subjectsGraded: stats.count,
            };
          })
          .sort((a, b) => b.overallAverage - a.overallAverage)
          .slice(0, 5)
          .map((item, idx) => ({ ...item, overallPosition: idx + 1 }));
      }
    }

    // Current teachers deduplicated
    const teacherMap = new Map<
      string,
      {
        teacherProfileId: string | null;
        userId: string;
        fullName: string;
        title: string;
        staffId: string;
        email: string;
        avatarUrl: string | null;
        roles: Set<string>;
        subjects: Set<string>;
      }
    >();

    const upsertTeacher = (
      userId: string,
      info: {
        teacherProfileId?: string | null;
        fullName?: string | null;
        title?: string | null;
        staffId?: string | null;
        email?: string | null;
        avatarUrl?: string | null;
      },
      role?: string,
      subjectName?: string,
    ) => {
      let entry = teacherMap.get(userId);
      if (!entry) {
        entry = {
          teacherProfileId: info.teacherProfileId ?? null,
          userId,
          fullName: info.fullName || 'Instructor',
          title: info.title || (isTertiary ? 'Lecturer' : 'Teacher'),
          staffId: info.staffId || 'STAFF',
          email: info.email || '',
          avatarUrl: info.avatarUrl || null,
          roles: new Set<string>(),
          subjects: new Set<string>(),
        };
        teacherMap.set(userId, entry);
      } else if (!entry.avatarUrl && info.avatarUrl) {
        entry.avatarUrl = info.avatarUrl;
      }
      if (role) entry.roles.add(role);
      if (subjectName) entry.subjects.add(subjectName);
    };

    if (formTeacherUser && !isTertiary) {
      upsertTeacher(
        formTeacherUser.userId,
        {
          teacherProfileId: formTeacherUser.id,
          fullName: formTeacherUser.user?.fullName,
          title: formTeacherUser.title,
          staffId: formTeacherUser.staffId,
          email: formTeacherUser.user?.email,
          avatarUrl: formTeacherUser.user?.avatarUrl,
        },
        'Form Teacher',
      );
    }

    for (const tp of schoolClass.teacherProfiles) {
      upsertTeacher(
        tp.userId,
        {
          teacherProfileId: tp.id,
          fullName: tp.user?.fullName,
          title: tp.title,
          staffId: tp.staffId,
          email: tp.user?.email,
          avatarUrl: tp.user?.avatarUrl,
        },
        isTertiary ? 'Course Lecturer' : 'Class Teacher',
      );
      for (const s of tp.assignedSubjects) {
        upsertTeacher(
          tp.userId,
          { teacherProfileId: tp.id },
          isTertiary ? 'Course Lecturer' : 'Subject Teacher',
          s.name,
        );
      }
    }

    for (const subj of schoolClass.subjects) {
      if (subj.teacher) {
        upsertTeacher(
          subj.teacher.id,
          {
            fullName: subj.teacher.fullName,
            email: subj.teacher.email,
            avatarUrl: subj.teacher.avatarUrl,
          },
          isTertiary ? 'Course Lecturer' : 'Subject Teacher',
          subj.name,
        );
      }
      for (const tp of subj.assignedTeachers) {
        upsertTeacher(
          tp.userId,
          {
            teacherProfileId: tp.id,
            fullName: tp.user?.fullName,
            title: tp.title,
            staffId: tp.staffId,
            email: tp.user?.email,
            avatarUrl: tp.user?.avatarUrl,
          },
          isTertiary ? 'Course Lecturer' : 'Subject Teacher',
          subj.name,
        );
      }
    }

    const currentTeachers = Array.from(teacherMap.values()).map((t) => ({
      teacherProfileId: t.teacherProfileId,
      userId: t.userId,
      fullName: t.fullName,
      title: t.title,
      staffId: t.staffId,
      email: t.email,
      avatarUrl: t.avatarUrl,
      roles: Array.from(t.roles),
      subjects: Array.from(t.subjects),
    }));

    const currentTeacherProfileIds = new Set(
      currentTeachers.map((t) => t.teacherProfileId).filter(Boolean),
    );
    const pastTeachers = historyRows
      .filter(
        (h) =>
          h.unassignedAt !== null &&
          !currentTeacherProfileIds.has(h.teacherProfileId),
      )
      .map((h) => ({
        historyId: h.id,
        teacherProfileId: h.teacherProfileId,
        fullName: h.teacherProfile.user?.fullName || 'Former Teacher',
        title: h.teacherProfile.title || 'Teacher',
        staffId: h.teacherProfile.staffId || 'STAFF',
        email: h.teacherProfile.user?.email || '',
        avatarUrl: h.teacherProfile.user?.avatarUrl || null,
        roleLabel: h.roleLabel || 'Assigned Teacher',
        subjectSummary: h.subjectSummary || null,
        assignedAt: h.assignedAt.toISOString(),
        unassignedAt: h.unassignedAt ? h.unassignedAt.toISOString() : null,
      }));

    const fourteenDaysAgo = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const students = studentProfiles.map((sp) => {
      const attended = studentAttendedMap.get(sp.userId) || 0;
      const attPct =
        totalSessions > 0 ? Math.round((attended / totalSessions) * 100) : null;
      return {
        id: sp.id,
        userId: sp.userId,
        fullName: sp.user.fullName || 'Student',
        email: sp.user.email,
        avatarUrl: sp.user.avatarUrl,
        matricOrAdmissionNo: sp.matricOrAdmissionNo || sp.user.loginId || 'N/A',
        age: sp.age ?? null,
        guardianName: sp.guardianName ?? null,
        guardianRelationship: sp.guardianRelationship ?? null,
        guardianEmail: sp.guardianEmail ?? null,
        guardianPhone: sp.guardianPhone ?? null,
        departmentName: sp.department?.name || 'General',
        levelCode: schoolClass.levelCode || sp.level || null,
        attendancePercent: attPct,
        createdAt: sp.createdAt.toISOString(),
        isNew: sp.createdAt.getTime() >= fourteenDaysAgo,
      };
    });

    const newStudents = students.filter((s) => s.isNew);

    return {
      success: true,
      isTertiary,
      schoolClass: {
        id: schoolClass.id,
        name: schoolClass.name,
        levelCode: schoolClass.levelCode,
        inviteCode: schoolClass.inviteCode,
        department: schoolClass.department
          ? {
              id: schoolClass.department.id,
              name: schoolClass.department.name,
              code: schoolClass.department.code,
              unitName: schoolClass.department.unit?.name || null,
            }
          : null,
      },
      currentTerm: currentTerm
        ? {
            id: currentTerm.id,
            name: currentTerm.name,
            sessionName: currentTerm.session?.name || '',
          }
        : null,
      counts: {
        totalStudents: students.length,
        newStudentsCount: newStudents.length,
        subjectsCount: schoolClass.subjects.length,
        currentTeachersCount: currentTeachers.length,
        pastTeachersCount: pastTeachers.length,
        attendancePercent: overallAttendancePercent,
        totalSessions,
      },
      subjects: schoolClass.subjects.map((s) => ({
        id: s.id,
        name: s.name,
        courseCode: s.courseCode,
        creditUnits: s.creditUnits,
        minAttendancePercent: s.minAttendancePercent,
        assignedTeachers: [
          ...(s.teacher
            ? [
                {
                  id: s.teacher.id,
                  fullName: s.teacher.fullName || 'Teacher',
                  avatarUrl: s.teacher.avatarUrl || null,
                },
              ]
            : []),
          ...s.assignedTeachers.map((tp) => ({
            id: tp.id,
            fullName: tp.user?.fullName || 'Teacher',
            avatarUrl: tp.user?.avatarUrl || null,
          })),
        ],
      })),
      students,
      newStudents,
      leadingStudents,
      formTeacher: formTeacherUser
        ? {
            teacherProfileId: formTeacherUser.id,
            userId: formTeacherUser.userId,
            fullName: formTeacherUser.user?.fullName || 'Form Teacher',
            title: formTeacherUser.title || (isTertiary ? 'Academic Advisor' : 'Form Teacher'),
            staffId: formTeacherUser.staffId || 'STAFF',
            email: formTeacherUser.user?.email || '',
            avatarUrl: formTeacherUser.user?.avatarUrl || null,
          }
        : null,
      currentTeachers,
      pastTeachers,
      attendanceSummary: {
        overallPercent: overallAttendancePercent,
        totalSessions,
        presentCount,
        lateCount,
        excusedCount,
        absentCount,
        recentSessions: attendanceSessions.slice(0, 8).map((sess) => ({
          id: sess.id,
          date: sess.sessionDate.toISOString(),
          subjectName: sess.subject?.name || 'Class Daily Register',
          courseCode: sess.subject?.courseCode || schoolClass.name,
          presentCount: sess.records.filter(
            (r) => r.status === 'PRESENT' || r.status === 'LATE',
          ).length,
          totalMarked: sess.records.length,
        })),
      },
    };
  }

  // ============================================================================
  // STAFF & TEACHER PROVISIONING
  // ============================================================================

  async getSchoolStaff(schoolId: string) {
    const [staffRaw, formAssignedClasses] = await Promise.all([
      this.prisma.teacherProfile.findMany({
        where: { schoolId },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              role: true,
              avatarUrl: true,
              loginId: true,
              createdAt: true,
            },
          },
          department: {
            include: { unit: true },
          },
          assignedClasses: {
            include: {
              department: true,
              _count: {
                select: {
                  studentProfiles: true,
                  subjects: true,
                },
              },
            },
          },
          assignedSubjects: {
            include: {
              schoolClass: true,
              department: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.schoolClass.findMany({
        where: { schoolId, formTeacherId: { not: null } },
        select: {
          id: true,
          name: true,
          levelCode: true,
          formTeacherId: true,
        },
      }),
    ]);

    const formMap = new Map<
      string,
      Array<{ id: string; name: string; levelCode: string | null }>
    >();
    for (const c of formAssignedClasses) {
      if (!c.formTeacherId) continue;
      const list = formMap.get(c.formTeacherId) || [];
      list.push({ id: c.id, name: c.name, levelCode: c.levelCode });
      formMap.set(c.formTeacherId, list);
    }

    const staff = staffRaw.map((member) => ({
      ...member,
      avatarUrl: member.user?.avatarUrl ?? null,
      formClasses: formMap.get(member.userId) || [],
    }));

    return { success: true, staff };
  }

  async getSchoolStaffDetails(schoolId: string, staffProfileId: string) {
    const profile = await this.prisma.teacherProfile.findFirst({
      where: { id: staffProfileId, schoolId },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            email: true,
            role: true,
            avatarUrl: true,
            loginId: true,
            createdAt: true,
          },
        },
        department: {
          include: { unit: true },
        },
        assignedClasses: {
          include: {
            department: true,
            _count: {
              select: {
                studentProfiles: true,
                subjects: true,
              },
            },
          },
          orderBy: { name: 'asc' },
        },
        assignedSubjects: {
          include: {
            schoolClass: true,
            department: true,
          },
          orderBy: { name: 'asc' },
        },
        classHistory: {
          include: {
            schoolClass: {
              select: {
                id: true,
                name: true,
                levelCode: true,
                department: {
                  select: { id: true, name: true, code: true },
                },
              },
            },
          },
          orderBy: { assignedAt: 'desc' },
        },
      },
    });

    if (!profile) {
      throw new NotFoundException('Staff / Teacher profile not found.');
    }

    const assignedClassIds = Array.from(
      new Set([
        ...profile.assignedClasses.map((c) => c.id),
        ...profile.assignedSubjects.map((s) => s.classId),
      ]),
    );

    const [membership, formClasses, totalStudentsReached, attendanceSessionsCount] =
      await Promise.all([
        this.prisma.membership.findFirst({
          where: { userId: profile.userId, schoolId },
          select: {
            status: true,
            mustChangePassword: true,
            loginId: true,
            createdAt: true,
          },
        }),
        this.prisma.schoolClass.findMany({
          where: { schoolId, formTeacherId: profile.userId },
          include: {
            department: true,
            _count: { select: { studentProfiles: true, subjects: true } },
          },
        }),
        assignedClassIds.length > 0
          ? this.prisma.studentProfile.count({
              where: { schoolId, classId: { in: assignedClassIds } },
            })
          : Promise.resolve(0),
        this.prisma.attendanceSession.count({
          where: { schoolId, teacherId: profile.userId },
        }),
      ]);

    return {
      success: true,
      staff: {
        ...profile,
        avatarUrl: profile.user?.avatarUrl ?? null,
        membership,
        formClasses,
        metrics: {
          assignedClassesCount: profile.assignedClasses.length,
          assignedSubjectsCount: profile.assignedSubjects.length,
          formClassesCount: formClasses.length,
          totalStudentsReached,
          attendanceSessionsCount,
        },
      },
    };
  }

  async updateSchoolStaff(
    schoolId: string,
    staffProfileId: string,
    dto: {
      fullName?: string;
      email?: string;
      title?: string;
      departmentId?: string | null;
      specialization?: string | null;
      educationLevel?: string | null;
      qualificationDetails?: string | null;
      phoneNumber?: string | null;
      gender?: string | null;
      address?: string | null;
      employmentType?: string | null;
      yearsOfExperience?: number | string | null;
      dateHired?: string | null;
      handlesAllSubjects?: boolean;
    },
  ) {
    const profile = await this.prisma.teacherProfile.findFirst({
      where: { id: staffProfileId, schoolId },
      include: { user: true },
    });
    if (!profile) {
      throw new NotFoundException('Staff / Teacher profile not found.');
    }

    const userUpdateData: any = {};
    if (dto.fullName?.trim()) {
      userUpdateData.fullName = dto.fullName.trim();
    }
    if (dto.email !== undefined && dto.email.trim()) {
      const cleanEmail = requireDeliverableEmail(dto.email, 'Staff email');
      if (cleanEmail !== profile.user.email.toLowerCase()) {
        // Same email is fine for a personal account or another school; not twice in this school.
        const existingEmail = await this.findAccountInSchool(cleanEmail, schoolId);
        if (existingEmail && existingEmail.id !== profile.userId) {
          throw new BadRequestException(
            `Email "${cleanEmail}" is already in use by another account.`,
          );
        }
        userUpdateData.email = cleanEmail;
      }
    }

    if (Object.keys(userUpdateData).length > 0) {
      await this.prisma.user.update({
        where: { id: profile.userId },
        data: userUpdateData,
      });
    }

    let parsedYears: number | null | undefined = undefined;
    if (dto.yearsOfExperience !== undefined) {
      if (dto.yearsOfExperience === null || dto.yearsOfExperience === '') {
        parsedYears = null;
      } else {
        const n = Number(dto.yearsOfExperience);
        parsedYears = Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
      }
    }

    let parsedDateHired: Date | null | undefined = undefined;
    if (dto.dateHired !== undefined) {
      if (!dto.dateHired) {
        parsedDateHired = null;
      } else {
        const d = new Date(dto.dateHired);
        parsedDateHired = Number.isNaN(d.getTime()) ? null : d;
      }
    }

    const updated = await this.prisma.teacherProfile.update({
      where: { id: staffProfileId },
      data: {
        title: dto.title !== undefined ? dto.title?.trim() || null : undefined,
        departmentId:
          dto.departmentId !== undefined ? dto.departmentId || null : undefined,
        specialization:
          dto.specialization !== undefined
            ? dto.specialization?.trim() || null
            : undefined,
        educationLevel:
          dto.educationLevel !== undefined
            ? dto.educationLevel?.trim() || null
            : undefined,
        qualificationDetails:
          dto.qualificationDetails !== undefined
            ? dto.qualificationDetails?.trim() || null
            : undefined,
        phoneNumber:
          dto.phoneNumber !== undefined
            ? dto.phoneNumber?.trim() || null
            : undefined,
        gender:
          dto.gender !== undefined ? dto.gender?.trim() || null : undefined,
        address:
          dto.address !== undefined ? dto.address?.trim() || null : undefined,
        employmentType:
          dto.employmentType !== undefined
            ? dto.employmentType?.trim() || null
            : undefined,
        yearsOfExperience: parsedYears,
        dateHired: parsedDateHired,
        handlesAllSubjects:
          dto.handlesAllSubjects !== undefined
            ? Boolean(dto.handlesAllSubjects)
            : undefined,
      },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            email: true,
            role: true,
            avatarUrl: true,
            loginId: true,
            createdAt: true,
          },
        },
        department: { include: { unit: true } },
        assignedClasses: true,
        assignedSubjects: true,
      },
    });

    return { success: true, teacherProfile: updated };
  }

  private buildSchoolIdPrefix(
    schoolName?: string | null,
    schoolCode?: string | null,
  ): string {
    const cleaned = String(schoolName || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
    if (cleaned.length >= 3) {
      return cleaned.slice(0, 10);
    }
    const codeCleaned = String(schoolCode || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
    if (codeCleaned.length >= 2) {
      return codeCleaned.slice(0, 10);
    }
    return 'SCH';
  }

  private async isMemberIdTakenGlobally(
    candidate: string,
    exclude?: {
      teacherProfileId?: string;
      studentProfileId?: string;
      userId?: string;
    },
  ): Promise<boolean> {
    const [teacherHit, studentHit, userHit, membershipHit] = await Promise.all([
      this.prisma.teacherProfile.findFirst({
        where: {
          staffId: { equals: candidate, mode: 'insensitive' },
          ...(exclude?.teacherProfileId
            ? { id: { not: exclude.teacherProfileId } }
            : {}),
        },
        select: { id: true },
      }),
      this.prisma.studentProfile.findFirst({
        where: {
          matricOrAdmissionNo: { equals: candidate, mode: 'insensitive' },
          ...(exclude?.studentProfileId
            ? { id: { not: exclude.studentProfileId } }
            : {}),
        },
        select: { id: true },
      }),
      this.prisma.user.findFirst({
        where: {
          OR: [
            { loginId: { equals: candidate, mode: 'insensitive' } },
            { studentCode: { equals: candidate, mode: 'insensitive' } },
          ],
          ...(exclude?.userId ? { id: { not: exclude.userId } } : {}),
        },
        select: { id: true },
      }),
      this.prisma.membership.findFirst({
        where: {
          loginId: { equals: candidate, mode: 'insensitive' },
          ...(exclude?.userId ? { userId: { not: exclude.userId } } : {}),
        },
        select: { id: true },
      }),
    ]);

    return Boolean(teacherHit || studentHit || userHit || membershipHit);
  }

  private async generateUniqueMemberId(
    school: { name?: string | null; schoolCode?: string | null },
    roleCode: string,
  ): Promise<string> {
    const prefix = this.buildSchoolIdPrefix(school.name, school.schoolCode);
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const bytes = randomBytes(5);
      let suffix = '';
      for (let i = 0; i < 5; i += 1) {
        suffix += alphabet[bytes[i] % alphabet.length];
      }
      const candidate = `${prefix}-${roleCode}-${suffix}`;
      const taken = await this.isMemberIdTakenGlobally(candidate);
      if (!taken) {
        return candidate;
      }
    }
    throw new BadRequestException(
      'Could not allocate a unique institution ID. Please try again.',
    );
  }

  async createSchoolStaff(
    schoolId: string,
    dto: {
      fullName: string;
      staffId?: string;
      role?: string;
      email?: string;
      title?: string;
      departmentId?: string;
      specialization?: string;
      educationLevel?: string;
      qualificationDetails?: string;
      phoneNumber?: string;
      gender?: string;
      address?: string;
      employmentType?: string;
      yearsOfExperience?: number | string | null;
      dateHired?: string;
      handlesAllSubjects?: boolean;
      formClassIds?: string[];
      assignedClassIds?: string[];
      assignedSubjectIds?: string[];
    },
  ) {
    if (!dto.fullName?.trim()) {
      throw new BadRequestException('Full name is required.');
    }

    const school = await this.prisma.school.findUnique({ where: { id: schoolId } });
    if (!school) throw new NotFoundException('School not found');
    await this.assertSeatsAvailable(schoolId, 'staff');

    const providedStaffId = dto.staffId?.trim().toUpperCase();
    let cleanStaffId = providedStaffId;
    const rawRole = (dto.role || 'TEACHER').toUpperCase();
    const assignedRole =
      rawRole === 'SCHOOL_FINANCE' || rawRole === 'BURSAR' || rawRole === 'BURSARY'
        ? 'SCHOOL_FINANCE'
        : rawRole === 'SCHOOL_ADMIN' || rawRole === 'ADMIN'
        ? 'SCHOOL_ADMIN'
        : 'TEACHER';
    const rolePrefix =
      assignedRole === 'SCHOOL_FINANCE'
        ? 'BUR'
        : assignedRole === 'SCHOOL_ADMIN'
        ? 'ADM'
        : 'TCH';

    if (cleanStaffId) {
      const taken = await this.isMemberIdTakenGlobally(cleanStaffId);
      if (taken) {
        throw new BadRequestException(
          `Staff ID "${cleanStaffId}" is already registered.`,
        );
      }
    } else {
      cleanStaffId = await this.generateUniqueMemberId(school, rolePrefix);
    }

    // Email is optional for teachers (many don't have one): they sign in with their staff login ID.
    // Admins and bursars must still give a real inbox, because their sign-in codes are emailed.
    if (assignedRole !== 'TEACHER' && !dto.email?.trim()) {
      requireDeliverableEmail(dto.email, assignedRole === 'SCHOOL_FINANCE' ? 'Bursar email' : 'Admin email');
    }
    const { email: staffEmail, hasEmail } = await resolveAccountEmail(
      dto.email,
      cleanStaffId || dto.fullName,
      'Staff email',
      (e) => this.isEmailTaken(e),
    );

    const commonPassword = generateInitialPassword();
    const passwordHash = await bcrypt.hash(commonPassword, 10);

    // Only an account already in THIS school counts: a personal account or another school's
    // account with the same email stays separate, and this school gets its own account.
    const user = await this.findAccountInSchool(staffEmail, schoolId);
    // One email = one role per school. The same email may be used in OTHER schools (new membership).
    const existingStaffTenant = user ? await this.assertEmailFreeInSchool(user, schoolId, staffEmail) : null;
    if (user && assignedRole !== 'SCHOOL_FINANCE' && assignedRole !== 'SCHOOL_ADMIN') {
      const otherTeacher = await this.prisma.teacherProfile.findUnique({
        where: { userId: user.id },
        select: { school: { select: { name: true } } },
      });
      if (otherTeacher) {
        throw new BadRequestException(
          `"${staffEmail}" is already a teacher at ${otherTeacher.school?.name || 'another school'}. Teaching at more than one school with the same email isn't supported yet. Please use a different email.`,
        );
      }
    }
    const isExistingAccount = Boolean(user) && !existingStaffTenant?.schoolManaged;

    let parsedYears: number | null = null;
    if (dto.yearsOfExperience !== undefined && dto.yearsOfExperience !== null && dto.yearsOfExperience !== '') {
      const n = Number(dto.yearsOfExperience);
      if (Number.isFinite(n) && n >= 0) parsedYears = Math.floor(n);
    }

    let parsedDateHired: Date | null = null;
    if (dto.dateHired) {
      const d = new Date(dto.dateHired);
      if (!Number.isNaN(d.getTime())) parsedDateHired = d;
    }

    const instUpper = String(school.institutionType || '').toUpperCase();
    const isTertiary =
      instUpper === 'UNIVERSITY' ||
      instUpper === 'POLYTECHNIC' ||
      instUpper === 'COLLEGE_OF_EDUCATION' ||
      instUpper === 'TECHNICAL';
    const defaultEducatorTitle = isTertiary ? 'Lecturer' : 'Teacher';

    const subjectDerivedClassIds =
      dto.assignedSubjectIds?.length
        ? (
            await this.prisma.schoolSubject.findMany({
              where: { schoolId, id: { in: dto.assignedSubjectIds } },
              select: { classId: true },
            })
          ).map((s) => s.classId)
        : [];

    const effectiveFormClassIds = isTertiary ? [] : dto.formClassIds || [];
    const effectiveHandlesAll = isTertiary ? false : Boolean(dto.handlesAllSubjects);

    const cleanClassIds = Array.from(
      new Set([
        ...(dto.assignedClassIds || []),
        ...subjectDerivedClassIds,
        ...(effectiveHandlesAll && effectiveFormClassIds.length
          ? effectiveFormClassIds
          : []),
      ]),
    );

    const existingUser = user;
    // User + membership + profile in one transaction, so a failure part-way can't leave an orphan
    // account that takes a seat and makes a retry fail with "ID already registered".
    const { teacherProfile, userId: staffUserId } = await this.prisma.$transaction(async (tx) => {
      let txUser = existingUser;
      if (txUser && existingStaffTenant?.schoolManaged) {
        txUser = await tx.user.update({
          where: { id: txUser.id },
          data: { passwordHash, mustChangePassword: true, fullName: dto.fullName.trim() },
        });
      }
      if (!txUser) {
        txUser = await tx.user.create({
          data: {
            email: staffEmail,
            fullName: dto.fullName.trim(),
            passwordHash,
            role: assignedRole,
            schoolId,
            loginId: cleanStaffId,
            mustChangePassword: true,
            referralCode: `STF-${Math.floor(100000 + Math.random() * 900000)}`,
          },
        });
      } else if (!existingStaffTenant?.hasOtherSchools) {
        // Independent learner joining their first school: this school becomes their home.
        txUser = await tx.user.update({
          where: { id: txUser.id },
          data: { role: assignedRole, schoolId, loginId: cleanStaffId },
        });
      }
      // Existing accounts in other schools keep their details and password; they just gain this school.

      await tx.membership.create({
        data: {
          userId: txUser.id,
          schoolId,
          role: assignedRole,
          loginId: cleanStaffId,
          mustChangePassword: !isExistingAccount,
          isDefault: !existingStaffTenant?.hasOtherSchools,
          status: 'ACTIVE',
        },
      });

      const createdProfile = await tx.teacherProfile.create({
        data: {
          userId: txUser.id,
          schoolId,
          staffId: cleanStaffId,
          title: dto.title?.trim() || defaultEducatorTitle,
          departmentId: dto.departmentId || null,
          specialization: dto.specialization?.trim() || null,
          educationLevel: dto.educationLevel?.trim() || null,
          qualificationDetails: dto.qualificationDetails?.trim() || null,
          phoneNumber: dto.phoneNumber?.trim() || null,
          gender: dto.gender?.trim() || null,
          address: dto.address?.trim() || null,
          employmentType: dto.employmentType?.trim() || null,
          yearsOfExperience: parsedYears,
          dateHired: parsedDateHired,
          handlesAllSubjects: effectiveHandlesAll,
          assignedClasses: cleanClassIds.length
            ? { connect: cleanClassIds.map((id) => ({ id })) }
            : undefined,
          assignedSubjects: dto.assignedSubjectIds?.length
            ? { connect: dto.assignedSubjectIds.map((id) => ({ id })) }
            : undefined,
        },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              role: true,
              avatarUrl: true,
              loginId: true,
              createdAt: true,
            },
          },
          department: { include: { unit: true } },
          assignedClasses: {
            include: {
              department: true,
              _count: { select: { studentProfiles: true, subjects: true } },
            },
          },
          assignedSubjects: {
            include: { schoolClass: true, department: true },
          },
        },
      });
      return { teacherProfile: createdProfile, userId: txUser.id };
    });
    if (existingUser && existingStaffTenant?.schoolManaged) {
      // Password was reset above: sign the old sessions out.
      await this.prisma.refreshToken.deleteMany({ where: { userId: existingUser.id } }).catch(() => undefined);
      await this.sessions.revokeAll(existingUser.id, 'RESET').catch(() => undefined);
    }

    const formClasses = effectiveFormClassIds.length
      ? await this.syncFormTeacherClasses(schoolId, staffUserId, effectiveFormClassIds)
      : [];

    await this.syncTeacherClassHistory(
      schoolId,
      teacherProfile.id,
      cleanClassIds,
      dto.assignedSubjectIds || [],
      effectiveFormClassIds,
      effectiveHandlesAll,
      isTertiary,
    );

    return {
      success: true,
      teacherProfile: {
        ...teacherProfile,
        formClasses,
      },
      credentialSlip: {
        fullName: dto.fullName.trim(),
        title: dto.title?.trim() || (assignedRole === 'SCHOOL_FINANCE' ? 'Bursar' : defaultEducatorTitle),
        role: assignedRole,
        staffId: cleanStaffId,
        loginId: cleanStaffId,
        email: hasEmail ? staffEmail : null,
        hasEmail,
        initialPassword: isExistingAccount ? 'Use your existing StudentSpark password' : commonPassword,
        schoolName: school.name,
        schoolCode: school.schoolCode,
        generatedAt: new Date().toISOString(),
      },
    };
  }

  private async syncFormTeacherClasses(
    schoolId: string,
    userId: string,
    formClassIds: string[],
  ) {
    const uniqueFormIds = Array.from(new Set(formClassIds.filter(Boolean)));
    await this.prisma.schoolClass.updateMany({
      where: {
        schoolId,
        formTeacherId: userId,
        ...(uniqueFormIds.length > 0 ? { id: { notIn: uniqueFormIds } } : {}),
      },
      data: { formTeacherId: null },
    });

    if (uniqueFormIds.length > 0) {
      await this.prisma.schoolClass.updateMany({
        where: { schoolId, id: { in: uniqueFormIds } },
        data: { formTeacherId: userId },
      });
    }

    return this.prisma.schoolClass.findMany({
      where: { schoolId, formTeacherId: userId },
      select: { id: true, name: true, levelCode: true },
    });
  }

  private async syncTeacherClassHistory(
    schoolId: string,
    teacherProfileId: string,
    assignedClassIds: string[],
    assignedSubjectIds: string[],
    formClassIds: string[] = [],
    handlesAllSubjects = false,
    isTertiary = false,
  ) {
    const subjects = assignedSubjectIds.length
      ? await this.prisma.schoolSubject.findMany({
          where: { schoolId, id: { in: assignedSubjectIds } },
          select: { classId: true, name: true },
        })
      : [];

    const activeClassIds = new Set<string>([...assignedClassIds, ...formClassIds]);
    const subjByClass = new Map<string, string[]>();
    for (const s of subjects) {
      activeClassIds.add(s.classId);
      const list = subjByClass.get(s.classId) || [];
      list.push(s.name);
      subjByClass.set(s.classId, list);
    }

    const resolveRoleLabel = (cid: string) => {
      if (isTertiary) return 'Course Lecturer';
      const isForm = formClassIds.includes(cid);
      const isFullClass = handlesAllSubjects && assignedClassIds.includes(cid);
      if (isForm && isFullClass) return 'Form & Full-Class Teacher';
      if (isForm) return 'Form Teacher';
      if (isFullClass) return 'Class Teacher (All Subjects)';
      if (assignedClassIds.includes(cid)) return 'Class Teacher';
      return 'Subject Teacher';
    };

    const openRows = await this.prisma.classTeacherAssignmentHistory.findMany({
      where: { schoolId, teacherProfileId, unassignedAt: null },
    });

    const openClassIds = new Set<string>();
    const now = new Date();
    for (const row of openRows) {
      if (!activeClassIds.has(row.classId)) {
        await this.prisma.classTeacherAssignmentHistory.update({
          where: { id: row.id },
          data: { unassignedAt: now },
        });
      } else {
        openClassIds.add(row.classId);
        const subjSummary =
          handlesAllSubjects && assignedClassIds.includes(row.classId)
            ? 'All Class Subjects'
            : (subjByClass.get(row.classId) || []).join(', ');
        const nextRole = resolveRoleLabel(row.classId);
        if ((subjSummary && subjSummary !== row.subjectSummary) || nextRole !== row.roleLabel) {
          await this.prisma.classTeacherAssignmentHistory.update({
            where: { id: row.id },
            data: {
              roleLabel: nextRole,
              ...(subjSummary ? { subjectSummary: subjSummary } : {}),
            },
          });
        }
      }
    }

    for (const cid of activeClassIds) {
      if (!openClassIds.has(cid)) {
        const subjSummary =
          handlesAllSubjects && assignedClassIds.includes(cid)
            ? 'All Class Subjects'
            : (subjByClass.get(cid) || []).join(', ');
        await this.prisma.classTeacherAssignmentHistory.create({
          data: {
            schoolId,
            classId: cid,
            teacherProfileId,
            roleLabel: resolveRoleLabel(cid),
            subjectSummary: subjSummary || null,
          },
        });
      }
    }
  }

  async assignTeacherCourses(
    schoolId: string,
    teacherProfileId: string,
    dto: {
      classIds?: string[];
      subjectIds?: string[];
      formClassIds?: string[];
      handlesAllSubjects?: boolean;
    },
  ) {
    const profile = await this.prisma.teacherProfile.findFirst({
      where: { id: teacherProfileId, schoolId },
      include: {
        school: { select: { institutionType: true } },
        assignedClasses: { select: { id: true } },
        assignedSubjects: { select: { id: true } },
      },
    });
    if (!profile) throw new NotFoundException('Teacher profile not found.');

    const instUpper = String(profile.school?.institutionType || '').toUpperCase();
    const isTertiary =
      instUpper === 'UNIVERSITY' ||
      instUpper === 'POLYTECHNIC' ||
      instUpper === 'COLLEGE_OF_EDUCATION' ||
      instUpper === 'TECHNICAL';

    const existingFormClasses = await this.prisma.schoolClass.findMany({
      where: { schoolId, formTeacherId: profile.userId },
      select: { id: true },
    });

    const nextHandlesAll = isTertiary
      ? false
      : dto.handlesAllSubjects !== undefined
        ? Boolean(dto.handlesAllSubjects)
        : profile.handlesAllSubjects;
    const nextFormClassIds = isTertiary
      ? []
      : dto.formClassIds !== undefined
        ? dto.formClassIds
        : existingFormClasses.map((c) => c.id);
    const nextSubjectIds =
      dto.subjectIds ?? profile.assignedSubjects.map((s) => s.id);

    const subjectDerivedClassIds =
      isTertiary && nextSubjectIds.length > 0
        ? (
            await this.prisma.schoolSubject.findMany({
              where: { schoolId, id: { in: nextSubjectIds } },
              select: { classId: true },
            })
          ).map((s) => s.classId)
        : [];

    const nextClassIds = isTertiary
      ? Array.from(new Set(subjectDerivedClassIds))
      : Array.from(
          new Set([
            ...(dto.classIds ?? profile.assignedClasses.map((c) => c.id)),
            ...(nextHandlesAll && nextFormClassIds.length > 0 && dto.classIds === undefined
              ? nextFormClassIds
              : []),
          ]),
        );

    const updated = await this.prisma.teacherProfile.update({
      where: { id: teacherProfileId },
      data: {
        handlesAllSubjects: isTertiary
          ? false
          : dto.handlesAllSubjects !== undefined
            ? nextHandlesAll
            : undefined,
        assignedClasses:
          isTertiary || dto.classIds !== undefined
            ? { set: nextClassIds.map((id) => ({ id })) }
            : undefined,
        assignedSubjects: dto.subjectIds
          ? { set: dto.subjectIds.map((id) => ({ id })) }
          : undefined,
      },
      include: {
        user: { select: { id: true, email: true, fullName: true, username: true, avatarUrl: true, role: true, schoolId: true, classId: true, loginId: true, studentCode: true, mustChangePassword: true, isSuspended: true, plan: true } },
        assignedClasses: true,
        assignedSubjects: true,
      },
    });

    const formClasses =
      isTertiary || dto.formClassIds !== undefined
        ? await this.syncFormTeacherClasses(schoolId, profile.userId, nextFormClassIds)
        : existingFormClasses;

    await this.syncTeacherClassHistory(
      schoolId,
      teacherProfileId,
      nextClassIds,
      nextSubjectIds,
      nextFormClassIds,
      nextHandlesAll,
      isTertiary,
    );

    return {
      success: true,
      teacherProfile: {
        ...updated,
        formClasses,
      },
    };
  }

  // ============================================================================
  // STUDENT PROVISIONING & CSV BULK IMPORT
  // ============================================================================

  async getSchoolStudents(
    schoolId: string,
    query?: {
      departmentId?: string;
      classId?: string;
      search?: string;
      page?: number;
      limit?: number;
      includeParentCodes?: boolean;
    },
  ) {
    const page = Math.max(1, Number(query?.page) || 1);
    // One class can be fetched whole (e.g. printing a class's login slips).
    const maxLimit = query?.classId ? 500 : 100;
    const limit = Math.max(1, Math.min(maxLimit, Number(query?.limit) || 20));
    const skip = (page - 1) * limit;

    const where: any = { schoolId };
    if (query?.departmentId) where.departmentId = query.departmentId;
    if (query?.classId) where.classId = query.classId;
    if (query?.search?.trim()) {
      const s = query.search.trim();
      where.OR = [
        { matricOrAdmissionNo: { contains: s, mode: 'insensitive' } },
        { user: { fullName: { contains: s, mode: 'insensitive' } } },
        { user: { email: { contains: s, mode: 'insensitive' } } },
      ];
    }

    const [total, students] = await Promise.all([
      this.prisma.studentProfile.count({ where }),
      this.prisma.studentProfile.findMany({
        where,
        skip,
        take: limit,
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              role: true,
              loginId: true,
              createdAt: true,
            },
          },
          department: true,
          schoolClass: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    // Older students have no parent link code yet: create one the first time an admin lists them.
    for (const sp of students) {
      if (!query?.includeParentCodes) {
        sp.parentLinkCode = null;
      } else if (!sp.parentLinkCode) {
        sp.parentLinkCode = await this.ensureParentLinkCode(sp.id);
      }
    }

    return {
      success: true,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      students: students.map((sp) => ({
        ...sp,
        avatarUrl: sp.user?.avatarUrl ?? null,
      })),
    };
  }

  private normalizeStudentAge(raw?: number | string | null): number | null {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      return null;
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1 || n > 120) return null;
    return Math.floor(n);
  }

  async createSchoolStudent(
    schoolId: string,
    dto: {
      fullName: string;
      matricOrAdmissionNo?: string;
      email?: string;
      departmentId?: string;
      classId?: string;
      level?: string;
      age?: number | string | null;
      guardianName?: string;
      guardianRelationship?: string;
      guardianEmail?: string;
      guardianPhone?: string;
    },
  ) {
    if (!dto.fullName?.trim()) {
      throw new BadRequestException('Student full name is required.');
    }

    const school = await this.prisma.school.findUnique({ where: { id: schoolId } });
    if (!school) throw new NotFoundException('School not found');
    await this.assertSeatsAvailable(schoolId, 'students');

    const providedMatric = dto.matricOrAdmissionNo?.trim().toUpperCase();
    let cleanMatric = providedMatric;
    if (cleanMatric) {
      const taken = await this.isMemberIdTakenGlobally(cleanMatric);
      if (taken) {
        throw new BadRequestException(
          `Student ID "${cleanMatric}" is already in use.`,
        );
      }
    } else {
      cleanMatric = await this.generateUniqueMemberId(school, 'STU');
    }

    // Email is optional: most pupils have none and sign in with their admission number instead.
    const { email: studentEmail, hasEmail } = await resolveAccountEmail(
      dto.email,
      cleanMatric || dto.fullName,
      'Student email',
      (e) => this.isEmailTaken(e),
    );

    const selectedClass = dto.classId
      ? await this.prisma.schoolClass.findFirst({
          where: { id: dto.classId, schoolId },
        })
      : null;
    if (dto.classId && !selectedClass) {
      throw new BadRequestException('Selected class does not belong to this institution.');
    }

    const instUpper = String(school.institutionType || '').toUpperCase();
    const isTertiary = ['UNIVERSITY', 'POLYTECHNIC', 'COLLEGE_OF_EDUCATION', 'TERTIARY'].includes(
      instUpper,
    );
    const resolvedLevel =
      selectedClass?.name && (!isTertiary || !dto.level?.trim() || dto.level.trim() === '100L')
        ? selectedClass.name
        : dto.level?.trim() || (isTertiary ? '100L' : selectedClass?.name || 'General');
    const resolvedDepartmentId = dto.departmentId || selectedClass?.departmentId || null;

    const commonPassword = generateInitialPassword();
    const passwordHash = await bcrypt.hash(commonPassword, 10);

    // Only an account already in THIS school counts (see the staff version above).
    const user = await this.findAccountInSchool(studentEmail, schoolId);
    // One email = one role per school. The same email may be used in OTHER schools (new membership).
    const existingStudentTenant = user ? await this.assertEmailFreeInSchool(user, schoolId, studentEmail) : null;
    if (user) {
      const otherStudent = await this.prisma.studentProfile.findUnique({
        where: { userId: user.id },
        select: { school: { select: { name: true } } },
      });
      if (otherStudent) {
        throw new BadRequestException(
          `"${studentEmail}" is already a student at ${otherStudent.school?.name || 'another school'}. Being a student at more than one school with the same email isn't supported yet. Please use a different email.`,
        );
      }
    }
    const isExistingAccount = Boolean(user) && !existingStudentTenant?.schoolManaged;
    const parentLinkCode = await this.newParentLinkCode();
    const studentAge = this.normalizeStudentAge(dto.age);
    const existingUser = user;
    // User + membership + profile in one transaction, so a failure part-way can't leave an orphan
    // account that takes a seat and makes a retry fail with "ID already in use".
    const studentProfile = await this.prisma.$transaction(async (tx) => {
      let txUser = existingUser;
      if (txUser && existingStudentTenant?.schoolManaged) {
        txUser = await tx.user.update({
          where: { id: txUser.id },
          data: { passwordHash, mustChangePassword: true, fullName: dto.fullName.trim() },
        });
      }
      if (!txUser) {
        txUser = await tx.user.create({
          data: {
            email: studentEmail,
            fullName: dto.fullName.trim(),
            passwordHash,
            role: 'STUDENT',
            schoolId,
            classId: dto.classId || null,
            loginId: cleanMatric,
            mustChangePassword: true,
            referralCode: `STU-${Math.floor(100000 + Math.random() * 900000)}`,
          },
        });
      } else if (!existingStudentTenant?.hasOtherSchools) {
        // Independent learner joining their first school: this school becomes their home.
        txUser = await tx.user.update({
          where: { id: txUser.id },
          data: { role: 'STUDENT', schoolId, classId: dto.classId || null, loginId: cleanMatric },
        });
      }
      // Existing accounts in other schools keep their details and password; they just gain this school.

      await tx.membership.create({
        data: {
          userId: txUser.id,
          schoolId,
          role: 'STUDENT',
          loginId: cleanMatric,
          mustChangePassword: !isExistingAccount,
          isDefault: !existingStudentTenant?.hasOtherSchools,
          status: 'ACTIVE',
        },
      });

      return tx.studentProfile.create({
        data: {
          userId: txUser.id,
          schoolId,
          matricOrAdmissionNo: cleanMatric,
          departmentId: resolvedDepartmentId,
          classId: dto.classId || null,
          level: resolvedLevel,
          age: studentAge,
          guardianName: dto.guardianName?.trim() || null,
          guardianRelationship: dto.guardianRelationship?.trim() || null,
          guardianEmail: dto.guardianEmail?.trim()?.toLowerCase() || null,
          guardianPhone: normalizeNigerianPhone(dto.guardianPhone) || dto.guardianPhone?.trim() || null,
          parentLinkCode,
        },
        include: {
          user: { select: { id: true, email: true, fullName: true, username: true, avatarUrl: true, role: true, schoolId: true, classId: true, loginId: true, studentCode: true, mustChangePassword: true, isSuspended: true, plan: true } },
          department: true,
          schoolClass: true,
        },
      });
    });
    if (existingUser && existingStudentTenant?.schoolManaged) {
      // Password was reset above: sign the old sessions out.
      await this.prisma.refreshToken.deleteMany({ where: { userId: existingUser.id } }).catch(() => undefined);
      await this.sessions.revokeAll(existingUser.id, 'RESET').catch(() => undefined);
    }

    return {
      success: true,
      studentProfile,
      credentialSlip: {
        fullName: dto.fullName.trim(),
        matricOrAdmissionNo: cleanMatric,
        loginId: cleanMatric,
        email: hasEmail ? studentEmail : null,
        hasEmail,
        parentLinkCode: studentProfile.parentLinkCode,
        initialPassword: isExistingAccount ? 'Use your existing StudentSpark password' : commonPassword,
        level: resolvedLevel,
        schoolName: school.name,
        schoolCode: school.schoolCode,
        generatedAt: new Date().toISOString(),
      },
    };
  }

  async assignStudentClass(
    schoolId: string,
    studentProfileId: string,
    dto: {
      classId?: string | null;
      departmentId?: string | null;
      level?: string;
    },
  ) {
    return this.updateSchoolStudent(schoolId, studentProfileId, dto);
  }

  async updateSchoolStudent(
    schoolId: string,
    studentProfileId: string,
    dto: {
      fullName?: string;
      matricOrAdmissionNo?: string;
      email?: string;
      classId?: string | null;
      departmentId?: string | null;
      level?: string;
      age?: number | string | null;
      guardianName?: string | null;
      guardianRelationship?: string | null;
      guardianEmail?: string | null;
      guardianPhone?: string | null;
    },
  ) {
    const profile = await this.prisma.studentProfile.findFirst({
      where: { id: studentProfileId, schoolId },
      include: { user: true },
    });
    if (!profile) {
      throw new NotFoundException('Student profile not found in this institution.');
    }

    const cleanMatric = dto.matricOrAdmissionNo?.trim().toUpperCase();
    if (cleanMatric && cleanMatric !== profile.matricOrAdmissionNo) {
      const conflict = await this.isMemberIdTakenGlobally(cleanMatric, {
        studentProfileId,
        userId: profile.userId,
      });
      if (conflict) {
        throw new BadRequestException(
          `ID "${cleanMatric}" is already in use.`,
        );
      }
    }

    let resolvedClassId = dto.classId !== undefined ? dto.classId : profile.classId;
    let resolvedDeptId = dto.departmentId !== undefined ? dto.departmentId : profile.departmentId;
    let resolvedLevel = dto.level?.trim() || profile.level;

    if (resolvedClassId) {
      const cls = await this.prisma.schoolClass.findFirst({
        where: { id: resolvedClassId, schoolId },
      });
      if (!cls) {
        throw new BadRequestException('Selected class does not belong to this institution.');
      }
      if (
        cls.name &&
        (!dto.level?.trim() || dto.level.trim() === '100L' || dto.classId !== undefined)
      ) {
        resolvedLevel = cls.name;
      }
      if (dto.departmentId === undefined && !resolvedDeptId && cls.departmentId) {
        resolvedDeptId = cls.departmentId;
      }
    }

    // Sign-in codes are emailed: only accept a real, deliverable address, and keep it unique.
    const validatedEmail = dto.email?.trim()
      ? requireDeliverableEmail(dto.email, 'Student email')
      : undefined;
    if (validatedEmail && validatedEmail !== profile.user.email.toLowerCase()) {
      const clash = await this.findAccountInSchool(validatedEmail, schoolId);
      if (clash && clash.id !== profile.userId) {
        throw new BadRequestException(`Email "${validatedEmail}" is already in use by another account.`);
      }
    }

    const [updatedProfile] = await Promise.all([
      this.prisma.studentProfile.update({
        where: { id: studentProfileId },
        data: {
          ...(cleanMatric ? { matricOrAdmissionNo: cleanMatric } : {}),
          classId: resolvedClassId || null,
          departmentId: resolvedDeptId || null,
          level: resolvedLevel,
          ...(dto.age !== undefined ? { age: this.normalizeStudentAge(dto.age) } : {}),
          ...(dto.guardianName !== undefined
            ? { guardianName: dto.guardianName?.trim() || null }
            : {}),
          ...(dto.guardianRelationship !== undefined
            ? { guardianRelationship: dto.guardianRelationship?.trim() || null }
            : {}),
          ...(dto.guardianEmail !== undefined
            ? { guardianEmail: dto.guardianEmail?.trim()?.toLowerCase() || null }
            : {}),
          ...(dto.guardianPhone !== undefined
            ? { guardianPhone: dto.guardianPhone?.trim() || null }
            : {}),
        },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              role: true,
              loginId: true,
              createdAt: true,
            },
          },
          department: true,
          schoolClass: true,
        },
      }),
      this.prisma.user.update({
        where: { id: profile.userId },
        data: {
          ...(dto.fullName?.trim() ? { fullName: dto.fullName.trim() } : {}),
          ...(validatedEmail ? { email: validatedEmail } : {}),
          ...(cleanMatric ? { loginId: cleanMatric } : {}),
          classId: resolvedClassId || null,
        },
      }),
    ]);

    return {
      success: true,
      studentProfile: {
        ...updatedProfile,
        avatarUrl: updatedProfile.user?.avatarUrl ?? null,
      },
    };
  }

  private extractRowsFromXlsxBuffer(buffer: Buffer): string[][] {
    const zip = new AdmZip(buffer);
    const sharedStrings: string[] = [];

    const sharedEntry = zip.getEntry('xl/sharedStrings.xml');
    if (sharedEntry) {
      const xml = sharedEntry.getData().toString('utf8');
      const siMatches = xml.match(/<si[\s>][\s\S]*?<\/si>/g) || [];
      for (const si of siMatches) {
        const tMatches = si.match(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/g) || [];
        const text = tMatches
          .map((t) =>
            t
              .replace(/<[^>]+>/g, '')
              .replace(/&amp;/g, '&')
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>')
              .replace(/&quot;/g, '"')
              .replace(/&#39;/g, "'"),
          )
          .join('');
        sharedStrings.push(text.trim());
      }
    }

    const sheetEntries = zip
      .getEntries()
      .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.entryName))
      .sort((a, b) => a.entryName.localeCompare(b.entryName));

    if (sheetEntries.length === 0) {
      throw new BadRequestException('No worksheet found inside Excel file.');
    }

    const sheetXml = sheetEntries[0].getData().toString('utf8');
    const rowMatches = sheetXml.match(/<row[\s>][\s\S]*?<\/row>/g) || [];
    const rows: string[][] = [];

    const colLettersToIndex = (letters: string): number => {
      let idx = 0;
      for (let i = 0; i < letters.length; i++) {
        idx = idx * 26 + (letters.charCodeAt(i) - 64);
      }
      return Math.max(0, idx - 1);
    };

    for (const rowXml of rowMatches) {
      const cellMatches = rowXml.match(/<c[\s>][\s\S]*?(?:<\/c>|\/>)/g) || [];
      const rowCells: string[] = [];
      let nextIdx = 0;

      for (const cellXml of cellMatches) {
        const refMatch = cellXml.match(/\br="([A-Z]+)\d+"/i);
        const colIdx = refMatch ? colLettersToIndex(refMatch[1].toUpperCase()) : nextIdx;
        nextIdx = colIdx + 1;

        const typeMatch = cellXml.match(/\bt="([^"]+)"/);
        const cellType = typeMatch ? typeMatch[1] : '';

        let val = '';
        if (cellType === 'inlineStr') {
          const tMatch = cellXml.match(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/);
          val = tMatch ? tMatch[1] : '';
        } else {
          const vMatch = cellXml.match(/<v>([\s\S]*?)<\/v>/);
          const rawV = vMatch ? vMatch[1].trim() : '';
          if (cellType === 's') {
            const sIdx = parseInt(rawV, 10);
            val = !isNaN(sIdx) && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : rawV;
          } else {
            val = rawV;
          }
        }

        val = val
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .trim();

        while (rowCells.length < colIdx) {
          rowCells.push('');
        }
        rowCells[colIdx] = val;
      }

      if (rowCells.some((c) => c.trim().length > 0)) {
        rows.push(rowCells);
      }
    }

    return rows;
  }

  private parseDelimitedLine(line: string): string[] {
    if (line.includes('\t')) {
      return line.split('\t').map((s) => s.trim());
    }
    if (line.includes('|')) {
      return line
        .split('|')
        .map((s) => s.trim())
        .filter((s, idx, arr) => !( (idx === 0 || idx === arr.length - 1) && !s ));
    }
    if (line.includes(',')) {
      const result: string[] = [];
      let current = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          inQuotes = !inQuotes;
        } else if (ch === ',' && !inQuotes) {
          result.push(current.trim());
          current = '';
        } else {
          current += ch;
        }
      }
      result.push(current.trim());
      return result;
    }
    if (line.includes(';')) {
      return line.split(';').map((s) => s.trim());
    }
    // Multiple spaces (e.g. extracted from PDF tables)
    return line.split(/\s{2,}/).map((s) => s.trim());
  }

  async parseStudentImportFile(
    schoolId: string,
    file?: { buffer?: Buffer; originalname?: string; mimetype?: string },
    body?: {
      fileBase64?: string;
      fileName?: string;
      mimeType?: string;
      rawText?: string;
    },
  ) {
    const [school, departments, classes, existingStudents] = await Promise.all([
      this.prisma.school.findUnique({ where: { id: schoolId } }),
      this.prisma.department.findMany({ where: { schoolId } }),
      this.prisma.schoolClass.findMany({ where: { schoolId } }),
      this.prisma.studentProfile.findMany({
        where: { schoolId },
        select: { matricOrAdmissionNo: true },
      }),
    ]);

    if (!school) throw new NotFoundException('School not found.');

    let buffer: Buffer | null = file?.buffer || null;
    const resolvedFileName = file?.originalname || body?.fileName || 'student-list.csv';
    const resolvedMime = (file?.mimetype || body?.mimeType || '').toLowerCase();
    const lowerName = resolvedFileName.toLowerCase();

    if (!buffer && body?.fileBase64) {
      const cleanBase64 = body.fileBase64.includes('base64,')
        ? body.fileBase64.split('base64,')[1]
        : body.fileBase64;
      buffer = Buffer.from(cleanBase64, 'base64');
    }

    let rawRows: string[][] = [];
    let detectedFormat = 'CSV';

    if (
      buffer &&
      (lowerName.endsWith('.xlsx') ||
        resolvedMime.includes('spreadsheet') ||
        resolvedMime.includes('excel') ||
        (buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b))
    ) {
      detectedFormat = 'EXCEL';
      rawRows = this.extractRowsFromXlsxBuffer(buffer);
    } else if (
      buffer &&
      (lowerName.endsWith('.pdf') ||
        resolvedMime.includes('pdf') ||
        buffer.subarray(0, 5).toString('ascii') === '%PDF-')
    ) {
      detectedFormat = 'PDF';
      let extractedText = '';
      try {
        const pdfExtractModule: any = await import('pdf-extraction');
        const pdfExtract = pdfExtractModule.default || pdfExtractModule;
        const pdfData = await pdfExtract(buffer);
        extractedText = pdfData?.text || '';
      } catch (err: any) {
        throw new BadRequestException(
          `Could not extract text from PDF file: ${err?.message || 'Invalid PDF'}`,
        );
      }

      const lines = extractedText
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*\d+[\.\)]\s+/, '').trim())
        .filter((l) => l.length > 2);

      for (const line of lines) {
        const cells = this.parseDelimitedLine(line);
        if (cells.length >= 2) {
          rawRows.push(cells);
        } else {
          // Single-line PDF row where tokens are separated by single spaces:
          // Try extracting Matric/Admission No, Class/Level, Dept, and Name
          const tokens = line.split(/\s+/);
          if (tokens.length >= 2) {
            rawRows.push(tokens);
          }
        }
      }
    } else {
      detectedFormat = lowerName.endsWith('.tsv') ? 'TSV' : 'CSV';
      const textContent = buffer ? buffer.toString('utf8') : body?.rawText || '';
      if (!textContent.trim()) {
        throw new BadRequestException('Please upload a CSV, Excel (.xlsx), or PDF file, or paste student rows.');
      }
      const lines = textContent
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*\d+[\.\)]\s+/, '').trim())
        .filter((l) => l.length > 0);
      rawRows = lines.map((l) => this.parseDelimitedLine(l));
    }

    if (rawRows.length === 0) {
      throw new BadRequestException('No student rows could be found in the uploaded file.');
    }

    const normalizeKey = (val: string) => (val || '').replace(/[\s\-_]+/g, '').toUpperCase();

    const classByNorm = new Map<string, { id: string; name: string; departmentId?: string | null }>();
    classes.forEach((c) => {
      classByNorm.set(normalizeKey(c.name), c);
      if (c.levelCode) classByNorm.set(normalizeKey(c.levelCode), c);
    });

    const deptByNorm = new Map<string, { id: string; name: string; code: string }>();
    departments.forEach((d) => {
      deptByNorm.set(normalizeKey(d.code), d);
      deptByNorm.set(normalizeKey(d.name), d);
      deptByNorm.set(normalizeKey(d.name.replace(/department|stream|track/gi, '')), d);
    });

    const existingMatricSet = new Set(
      existingStudents.map((s) => (s.matricOrAdmissionNo || '').trim().toUpperCase()),
    );

    const isSecondary =
      school.institutionType === 'SECONDARY' ||
      (school.terminologyConfig as any)?.educatorLabel === 'Teacher';

    // Check if first row is a header
    const firstRowLower = rawRows[0].map((c) => (c || '').toLowerCase().trim());
    const hasHeader = firstRowLower.some((h) =>
      /^(s\/n|sn|no|full\s*name|student\s*name|name|surname|first\s*name|matric|admission|reg\s*no|student\s*id|class|arm|level|dept|department|stream|email|age|phone|phone\s*number|guardian.*|parent.*)$/i.test(
        h.replace(/[^a-z/\s]/g, '').trim(),
      ),
    );

    let nameIdx = -1;
    let firstNameIdx = -1;
    let lastNameIdx = -1;
    let matricIdx = -1;
    let deptIdx = -1;
    let classIdx = -1;
    let levelIdx = -1;
    let emailIdx = -1;
    let ageIdx = -1;
    let guardianNameIdx = -1;
    let guardianPhoneIdx = -1;
    let guardianEmailIdx = -1;
    let guardianRelIdx = -1;

    if (hasHeader) {
      firstRowLower.forEach((h, i) => {
        const isGuardianCol = /guardian|parent|father|mother|sponsor/.test(h);
        const isPhoneCol = /phone|mobile|tel|whatsapp|gsm/.test(h);
        if (isGuardianCol || isPhoneCol || h.includes('relationship')) {
          // Guardian columns first, so "Parent Email" / "Parent Full Name" don't land in student fields.
          if (isPhoneCol) guardianPhoneIdx = i;
          else if (h.includes('mail')) guardianEmailIdx = i;
          else if (h.includes('relation')) guardianRelIdx = i;
          else guardianNameIdx = i;
        } else if (h === 'age') {
          ageIdx = i;
        } else if ((h.includes('full') && h.includes('name')) || h === 'name' || h === 'student name' || h === 'student') {
          nameIdx = i;
        } else if (h.includes('surname') || h.includes('last name') || h === 'lastname') {
          lastNameIdx = i;
        } else if (h.includes('first name') || h === 'firstname' || h.includes('other name')) {
          firstNameIdx = i;
        } else if (h.includes('matric') || h.includes('admission') || h.includes('reg') || h.includes('student id') || h === 'id') {
          matricIdx = i;
        } else if (h.includes('dept') || h.includes('department') || h.includes('stream')) {
          deptIdx = i;
        } else if (h.includes('class') || h.includes('arm') || h.includes('grade')) {
          classIdx = i;
        } else if (h.includes('level')) {
          levelIdx = i;
        } else if (h.includes('email') || h.includes('mail')) {
          emailIdx = i;
        }
      });
    }

    const startRow = hasHeader ? 1 : 0;
    const parsedStudents: Array<{
      rowNumber: number;
      fullName: string;
      matricOrAdmissionNo: string;
      autoGeneratedId: boolean;
      email?: string;
      age?: string;
      guardianName?: string;
      guardianPhone?: string;
      guardianEmail?: string;
      guardianRelationship?: string;
      className: string;
      matchedClassId: string | null;
      matchedClassName: string | null;
      classStatus: 'MATCHED' | 'NEW_CLASS' | 'UNASSIGNED';
      departmentCode: string;
      matchedDepartmentId: string | null;
      matchedDepartmentName: string | null;
      level: string;
      status: 'READY' | 'DUPLICATE';
    }> = [];

    const classPattern =
      /^(?:creche|pre[\s\-]*nursery|nursery\s*\d*[a-z]?|kg\s*\d*[a-z]?|primary\s*\d+[a-z]?|basic\s*\d+[a-z]?|jss\s*\d+[a-z]?|ss\s*\d+[a-z]?|sss\s*\d+[a-z]?|\d{3}\s*l(?:evel)?|nd\s*\d+[a-z]?|hnd\s*\d+[a-z]?)(?:\s+(?:gold|silver|diamond|[a-f]))?$/i;
    const idPattern = /^(?:[A-Z]{2,}[\/\-][A-Z0-9\/\-]+\d+|\d{4,}[A-Z0-9\/\-]*|[A-Z0-9]+[\/\-]\d{2,}[\/\-]\d+)$/i;
    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    for (let r = startRow; r < rawRows.length; r++) {
      const cells = rawRows[r].map((c) => (c || '').trim()).filter((c, idx, arr) => arr.length > 0);
      if (cells.length === 0 || cells.every((c) => !c)) continue;

      // Skip obvious title/footer lines in PDFs
      const joinedLine = cells.join(' ');
      if (
        /^(page\s+\d+|total\s+students|class\s+list|student\s+roster|ministry\s+of)/i.test(joinedLine) &&
        cells.length <= 2
      ) {
        continue;
      }

      let fullName = '';
      let matricNo = '';
      let deptRaw = '';
      let classRaw = '';
      let levelRaw = '';
      let emailRaw = '';
      const cellAt = (idx: number) => (idx >= 0 ? (rawRows[r][idx] || '').trim() : '');

      if (hasHeader && (nameIdx >= 0 || (firstNameIdx >= 0 && lastNameIdx >= 0))) {
        if (nameIdx >= 0) {
          fullName = cells[nameIdx] || '';
        } else {
          fullName = `${cells[lastNameIdx] || ''} ${cells[firstNameIdx] || ''}`.trim();
        }
        if (matricIdx >= 0) matricNo = cells[matricIdx] || '';
        if (deptIdx >= 0) deptRaw = cells[deptIdx] || '';
        if (classIdx >= 0) classRaw = cells[classIdx] || '';
        if (levelIdx >= 0) levelRaw = cells[levelIdx] || '';
        if (emailIdx >= 0) emailRaw = cells[emailIdx] || '';
      } else {
        // Smart heuristic cell classifier for headerless CSV / Excel / PDF rows
        const remaining: string[] = [];
        for (const cell of cells) {
          if (!cell || /^\d{1,3}$/.test(cell)) {
            // Serial number column like "1", "2", "3"
            continue;
          }
          if (!emailRaw && emailPattern.test(cell)) {
            emailRaw = cell;
          } else if (!classRaw && (classByNorm.has(normalizeKey(cell)) || classPattern.test(cell))) {
            classRaw = cell;
          } else if (!deptRaw && deptByNorm.has(normalizeKey(cell))) {
            deptRaw = cell;
          } else if (!matricNo && idPattern.test(cell)) {
            matricNo = cell;
          } else {
            remaining.push(cell);
          }
        }

        if (remaining.length > 0) {
          // If PDF row had tokens split by space and no commas, combine alphabetical name tokens
          if (detectedFormat === 'PDF' && remaining.every((tok) => /^[a-zA-Z\-\.']+$/.test(tok))) {
            fullName = remaining.join(' ');
          } else {
            fullName = remaining[0] || '';
            if (!matricNo && remaining[1] && /\d/.test(remaining[1])) {
              matricNo = remaining[1];
            } else if (!deptRaw && remaining[1]) {
              deptRaw = remaining[1];
            }
            if (!classRaw && remaining[2]) {
              classRaw = remaining[2];
            }
          }
        }
      }

      fullName = fullName.replace(/^[\d\.\)\-\s]+/, '').trim();
      if (!fullName || fullName.length < 2) continue;

      let autoGeneratedId = false;
      if (!matricNo) {
        autoGeneratedId = true;
        const prefix = (school.schoolCode || 'STU').replace(/[^A-Z0-9]/gi, '').slice(0, 6).toUpperCase();
        matricNo = `${prefix}/2026/${String(existingStudents.length + parsedStudents.length + 1).padStart(3, '0')}`;
      } else {
        matricNo = matricNo.toUpperCase();
      }

      const effectiveClassText = (classRaw || levelRaw || '').trim();
      const matchedClass = effectiveClassText
        ? classByNorm.get(normalizeKey(effectiveClassText)) || null
        : null;

      const matchedDept = deptRaw
        ? deptByNorm.get(normalizeKey(deptRaw)) ||
          deptByNorm.get(normalizeKey(deptRaw.replace(/department|dept|stream/gi, ''))) ||
          null
        : matchedClass?.departmentId
          ? departments.find((d) => d.id === matchedClass.departmentId) || null
          : null;

      const resolvedLevel =
        matchedClass?.name ||
        effectiveClassText ||
        (isSecondary ? 'JSS 1A' : '100L');

      const isDup = existingMatricSet.has(matricNo);

      parsedStudents.push({
        rowNumber: r + 1,
        fullName,
        matricOrAdmissionNo: matricNo,
        autoGeneratedId,
        email: emailRaw || undefined,
        age: cellAt(ageIdx) || undefined,
        guardianName: cellAt(guardianNameIdx) || undefined,
        guardianPhone: cellAt(guardianPhoneIdx)
          ? normalizeNigerianPhone(cellAt(guardianPhoneIdx)) || cellAt(guardianPhoneIdx)
          : undefined,
        guardianEmail: cellAt(guardianEmailIdx) || undefined,
        guardianRelationship: cellAt(guardianRelIdx) || undefined,
        className: matchedClass?.name || effectiveClassText || '',
        matchedClassId: matchedClass?.id || null,
        matchedClassName: matchedClass?.name || null,
        classStatus: matchedClass
          ? 'MATCHED'
          : effectiveClassText
            ? 'NEW_CLASS'
            : 'UNASSIGNED',
        departmentCode: matchedDept?.code || deptRaw || '',
        matchedDepartmentId: matchedDept?.id || null,
        matchedDepartmentName: matchedDept?.name || null,
        level: resolvedLevel,
        status: isDup ? 'DUPLICATE' : 'READY',
      });
    }

    if (parsedStudents.length === 0) {
      throw new BadRequestException(
        'No valid student records could be extracted. Ensure the file contains student names and admission/matric numbers or classes.',
      );
    }

    return {
      success: true,
      fileName: resolvedFileName,
      fileType: detectedFormat,
      totalRows: parsedStudents.length,
      readyCount: parsedStudents.filter((s) => s.status === 'READY').length,
      duplicateCount: parsedStudents.filter((s) => s.status === 'DUPLICATE').length,
      parsedStudents,
    };
  }

  // ---------------------------------------------------------------------------
  // Bulk student import: class / department resolution (shared by the sync and background paths)
  // ---------------------------------------------------------------------------

  /**
   * Turns client-chosen mappings (raw name as typed -> existing id | 'CREATE') into
   * normalized-name -> id maps, creating every 'CREATE' entry once. Returns null maps when the
   * client sent no mappings (old clients: unknown classes are auto-created per row).
   */
  async resolveStudentImportMappings(
    schoolId: string,
    classMappings?: Record<string, string> | null,
    departmentMappings?: Record<string, string> | null,
  ): Promise<StudentImportResolvedMappings> {
    const hasClass = Boolean(classMappings && typeof classMappings === 'object');
    const hasDept = Boolean(departmentMappings && typeof departmentMappings === 'object');
    if (!hasClass && !hasDept) return { classMappings: null, departmentMappings: null };

    const [departments, classes] = await Promise.all([
      this.prisma.department.findMany({ where: { schoolId }, select: { id: true, name: true, code: true } }),
      this.prisma.schoolClass.findMany({ where: { schoolId }, select: { id: true, name: true, levelCode: true } }),
    ]);

    const departmentOut: Record<string, string> = {};
    if (hasDept) {
      const deptIds = new Set(departments.map((d) => d.id));
      const deptByKey = new Map<string, string>();
      departments.forEach((d) => {
        deptByKey.set(normalizeImportKey(d.name), d.id);
        deptByKey.set(normalizeImportKey(d.code), d.id);
      });
      for (const [rawName, target] of Object.entries(departmentMappings || {})) {
        const name = String(rawName || '').trim();
        const key = normalizeImportKey(name);
        if (!key) continue;
        if (target === 'CREATE') {
          let id = deptByKey.get(key);
          if (!id) {
            const created = await this.createDepartment(schoolId, {
              name,
              code: this.uniqueDepartmentCode(key, departments.map((d) => d.code)),
            });
            id = created.department.id;
            departments.push({ id, name: created.department.name, code: created.department.code });
            deptByKey.set(key, id);
          }
          departmentOut[key] = id;
        } else {
          if (!deptIds.has(String(target))) {
            throw new BadRequestException(`The department picked for "${name}" doesn't belong to this school.`);
          }
          departmentOut[key] = String(target);
        }
      }
    }

    const classOut: Record<string, string> = {};
    if (hasClass) {
      const classIds = new Set(classes.map((c) => c.id));
      const classByKey = new Map<string, string>();
      classes.forEach((c) => classByKey.set(normalizeImportKey(c.name), c.id));
      for (const [rawName, target] of Object.entries(classMappings || {})) {
        const name = String(rawName || '').trim();
        const key = normalizeImportKey(name);
        if (!key) continue;
        if (target === 'CREATE') {
          let id = classByKey.get(key);
          if (!id) {
            const created = await this.createSchoolClass(schoolId, { name, levelCode: key.slice(0, 8) });
            id = created.schoolClass.id;
            classByKey.set(key, id);
          }
          classOut[key] = id;
        } else {
          if (!classIds.has(String(target))) {
            throw new BadRequestException(`The class picked for "${name}" doesn't belong to this school.`);
          }
          classOut[key] = String(target);
        }
      }
    }

    return {
      classMappings: hasClass ? classOut : null,
      departmentMappings: hasDept ? departmentOut : null,
    };
  }

  private uniqueDepartmentCode(key: string, existingCodes: string[]) {
    const taken = new Set(existingCodes.map((c) => String(c || '').toUpperCase()));
    const base = key.replace(/[^A-Z0-9]/g, '').slice(0, 10) || 'DEPT';
    if (!taken.has(base)) return base;
    for (let n = 2; n < 1000; n++) {
      const candidate = `${base.slice(0, 8)}${n}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base.slice(0, 6)}${Date.now() % 10000}`;
  }

  /** Lookup maps for one import run (existing classes / departments + resolved mappings). */
  async buildStudentImportContext(
    schoolId: string,
    mappings?: StudentImportResolvedMappings | null,
  ): Promise<StudentImportContext> {
    const [departments, classes] = await Promise.all([
      this.prisma.department.findMany({ where: { schoolId } }),
      this.prisma.schoolClass.findMany({ where: { schoolId } }),
    ]);
    const deptMap = new Map<string, string>();
    departments.forEach((d) => {
      deptMap.set(d.id, d.id);
      deptMap.set(normalizeImportKey(d.code), d.id);
      deptMap.set(normalizeImportKey(d.name), d.id);
    });
    const classMap = new Map<string, string>();
    classes.forEach((c) => {
      classMap.set(c.id, c.id);
      classMap.set(normalizeImportKey(c.name), c.id);
      if (c.levelCode) classMap.set(normalizeImportKey(c.levelCode), c.id);
    });
    return {
      deptMap,
      classMap,
      classMappings: mappings?.classMappings ?? null,
      departmentMappings: mappings?.departmentMappings ?? null,
    };
  }

  /**
   * Class / department ids for one import row. Throws a BadRequestException (row fails, needs a fix)
   * when a class or department can't be resolved; never silently imports without the class.
   */
  async resolveStudentImportRow(
    schoolId: string,
    ctx: StudentImportContext,
    row: { departmentId?: string; departmentCode?: string; departmentName?: string; classId?: string; className?: string },
  ): Promise<{ deptId?: string; clsId?: string }> {
    const deptRaw = String(row.departmentCode || row.departmentName || '').trim();
    let deptId: string | undefined = row.departmentId || undefined;
    if (!deptId && deptRaw) {
      const key = normalizeImportKey(deptRaw);
      deptId = ctx.deptMap.get(key) || ctx.departmentMappings?.[key];
      if (!deptId && ctx.departmentMappings) {
        throw new BadRequestException(
          `Department "${deptRaw}" doesn't exist. Create it or pick an existing department, then retry.`,
        );
      }
      // No mappings (old clients): unknown departments are ignored, as before.
    }

    let clsId: string | undefined = row.classId || undefined;
    const className = String(row.className || '').trim();
    if (!clsId && className) {
      const key = normalizeImportKey(className);
      clsId = ctx.classMap.get(key) || ctx.classMappings?.[key];
      if (!clsId) {
        if (ctx.classMappings) {
          throw new BadRequestException(
            `Class "${className}" doesn't exist. Create it or pick an existing class, then retry.`,
          );
        }
        // No mappings (old clients): create the class once, then reuse it for later rows.
        try {
          const created = await this.createSchoolClass(schoolId, {
            name: className,
            levelCode: key.slice(0, 8),
            departmentId: deptId,
          });
          clsId = created.schoolClass.id;
          ctx.classMap.set(key, clsId);
        } catch (err: any) {
          // Another row may have created it in the meantime.
          const existing = await this.prisma.schoolClass.findMany({
            where: { schoolId },
            select: { id: true, name: true },
          });
          const match = existing.find((c) => normalizeImportKey(c.name) === key);
          if (match) {
            clsId = match.id;
            ctx.classMap.set(key, clsId);
          } else if (err instanceof HttpException) {
            throw new BadRequestException(
              `Class "${className}" doesn't exist and couldn't be created (${err.message}). Create it or pick an existing class, then retry.`,
            );
          } else {
            throw err;
          }
        }
      }
    }
    return { deptId, clsId };
  }

  /** Existing student in this school with the same admission number and name (idempotent re-runs). */
  async findExistingImportedStudent(schoolId: string, matric: string, fullName: string) {
    const clean = String(matric || '').trim().toUpperCase();
    if (!clean) return null;
    const profile = await this.prisma.studentProfile.findFirst({
      where: { schoolId, matricOrAdmissionNo: { equals: clean, mode: 'insensitive' } },
      select: {
        matricOrAdmissionNo: true,
        parentLinkCode: true,
        level: true,
        user: { select: { fullName: true, email: true, loginId: true } },
      },
    });
    if (!profile) return null;
    const sameName =
      String(profile.user?.fullName || '').trim().toLowerCase() === String(fullName || '').trim().toLowerCase();
    return sameName ? profile : null;
  }

  /** Existing teacher in this school with the same staff ID or email and name (idempotent re-runs). */
  async findExistingImportedStaff(schoolId: string, staffId: string | undefined, email: string | undefined, fullName: string) {
    const cleanId = String(staffId || '').trim().toUpperCase();
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanId && !cleanEmail) return null;
    const profile = await this.prisma.teacherProfile.findFirst({
      where: {
        schoolId,
        OR: [
          ...(cleanId ? [{ staffId: { equals: cleanId, mode: 'insensitive' as const } }] : []),
          ...(cleanEmail ? [{ user: { email: { equals: cleanEmail, mode: 'insensitive' as const } } }] : []),
        ],
      },
      select: { staffId: true, title: true, user: { select: { fullName: true, email: true, loginId: true, role: true } } },
    });
    if (!profile) return null;
    const sameName =
      String(profile.user?.fullName || '').trim().toLowerCase() === String(fullName || '').trim().toLowerCase();
    return sameName ? profile : null;
  }

  /**
   * Classes / departments named in an import file that don't exist yet, each with up to 3
   * similar existing ones, so the admin can map or create them before importing.
   */
  async previewStudentImport(
    schoolId: string,
    dto: { rows?: Array<{ className?: string; departmentName?: string; departmentCode?: string }> },
  ) {
    const rows = Array.isArray(dto?.rows) ? dto.rows : [];
    const [departments, classes] = await Promise.all([
      this.prisma.department.findMany({ where: { schoolId }, select: { id: true, name: true, code: true } }),
      this.prisma.schoolClass.findMany({ where: { schoolId }, select: { id: true, name: true, levelCode: true } }),
    ]);
    const classKeys = new Set<string>();
    classes.forEach((c) => {
      classKeys.add(normalizeImportKey(c.name));
      if (c.levelCode) classKeys.add(normalizeImportKey(c.levelCode));
    });
    const deptKeys = new Set<string>();
    departments.forEach((d) => {
      deptKeys.add(normalizeImportKey(d.name));
      deptKeys.add(normalizeImportKey(d.code));
    });

    const unknownClasses = new Map<string, { name: string; count: number }>();
    const unknownDepts = new Map<string, { name: string; count: number }>();
    for (const r of rows) {
      const cls = String(r?.className || '').trim();
      const clsKey = normalizeImportKey(cls);
      if (clsKey && !classKeys.has(clsKey)) {
        const e = unknownClasses.get(clsKey) || { name: cls, count: 0 };
        e.count += 1;
        unknownClasses.set(clsKey, e);
      }
      const dept = String(r?.departmentName || r?.departmentCode || '').trim();
      const deptKey = normalizeImportKey(dept);
      if (deptKey && !deptKeys.has(deptKey)) {
        const e = unknownDepts.get(deptKey) || { name: dept, count: 0 };
        e.count += 1;
        unknownDepts.set(deptKey, e);
      }
    }

    const suggest = (key: string, options: Array<{ id: string; name: string }>) =>
      options
        .map((o) => ({ id: o.id, name: o.name, score: importNameSimilarity(key, normalizeImportKey(o.name)) }))
        .filter((o) => o.score >= 0.4)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3)
        .map(({ id, name }) => ({ id, name }));

    return {
      unknownClasses: Array.from(unknownClasses.entries()).map(([key, v]) => ({
        name: v.name,
        count: v.count,
        suggestions: suggest(key, classes),
      })),
      unknownDepartments: Array.from(unknownDepts.entries()).map(([key, v]) => ({
        name: v.name,
        count: v.count,
        suggestions: suggest(key, departments),
      })),
    };
  }

  async bulkImportStudents(
    schoolId: string,
    dto: {
      students: Array<{
        fullName: string;
        matricOrAdmissionNo: string;
        email?: string;
        departmentId?: string;
        departmentCode?: string;
        departmentName?: string;
        classId?: string;
        className?: string;
        level?: string;
        age?: number | string | null;
        guardianName?: string;
        guardianRelationship?: string;
        guardianEmail?: string;
        guardianPhone?: string;
        sourceRow?: number;
      }>;
      classMappings?: Record<string, string>;
      departmentMappings?: Record<string, string>;
    },
  ) {
    if (!dto.students?.length) {
      throw new BadRequestException('Student rows are required for bulk import.');
    }
    // Don't half-import: refuse the whole file if it doesn't fit in the plan's seats.
    await this.assertSeatsAvailable(schoolId, 'students', dto.students.length);

    const school = await this.prisma.school.findUnique({ where: { id: schoolId } });
    if (!school) throw new NotFoundException('School not found.');

    const mappings = await this.resolveStudentImportMappings(schoolId, dto.classMappings, dto.departmentMappings);
    const ctx = await this.buildStudentImportContext(schoolId, mappings);

    const slips: any[] = [];
    const errors: any[] = [];

    for (let i = 0; i < dto.students.length; i++) {
      const row = dto.students[i];
      const rowNum = importRowNumber(row, i);
      if (!row.fullName?.trim() || !row.matricOrAdmissionNo?.trim()) {
        errors.push({ row: rowNum, error: 'Full name and Matric/Admission number are required.' });
        continue;
      }

      try {
        const { deptId, clsId } = await this.resolveStudentImportRow(schoolId, ctx, row);
        const res = await this.createSchoolStudent(schoolId, {
          fullName: row.fullName,
          matricOrAdmissionNo: row.matricOrAdmissionNo,
          email: row.email,
          departmentId: deptId,
          classId: clsId,
          level: row.level || row.className || '100L',
          age: row.age,
          guardianName: row.guardianName,
          guardianRelationship: row.guardianRelationship,
          guardianEmail: row.guardianEmail,
          guardianPhone: row.guardianPhone,
        });
        slips.push(res.credentialSlip);
      } catch (err: any) {
        errors.push({
          row: rowNum,
          matricOrAdmissionNo: row.matricOrAdmissionNo,
          error: err?.message || 'Failed to create student',
        });
      }
    }

    return {
      success: true,
      totalSubmitted: dto.students.length,
      createdCount: slips.length,
      failedCount: errors.length,
      credentialSlips: slips,
      errors,
    };
  }

  // ============================================================================
  // SCHOOL PROFILE SETTINGS
  // ============================================================================

  // ---------------------------------------------------------------------------
  // Profile images
  // ---------------------------------------------------------------------------

  async uploadSchoolLogo(
    schoolId: string,
    file: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
  ) {
    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { id: true } });
    if (!school) throw new NotFoundException('School not found');
    const logoUrl = await this.storage.uploadProfileImage(file, 'school-logos', `school_${schoolId}`);
    await this.prisma.school.update({ where: { id: schoolId }, data: { logoUrl } });
    return { success: true, logoUrl };
  }

  async removeSchoolLogo(schoolId: string) {
    await this.prisma.school.update({ where: { id: schoolId }, data: { logoUrl: null } });
    return { success: true, logoUrl: null };
  }

  /** Ensures the target user belongs to this school (primary school or a membership). */
  private async assertSchoolMember(schoolId: string, memberUserId: string) {
    const user = await this.prisma.user.findFirst({
      where: {
        id: memberUserId,
        OR: [{ schoolId }, { memberships: { some: { schoolId } } }],
      },
      select: { id: true, role: true },
    });
    if (!user) throw new NotFoundException('This person is not a member of your school');
    if (user.role === 'SUPER_ADMIN') throw new ForbiddenException('Not allowed');
    return user;
  }

  async uploadMemberAvatar(
    schoolId: string,
    memberUserId: string,
    file: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
  ) {
    await this.assertSchoolMember(schoolId, memberUserId);
    const avatarUrl = await this.storage.uploadProfileImage(file, 'avatars', `user_${memberUserId}`);
    await this.prisma.user.update({ where: { id: memberUserId }, data: { avatarUrl } });
    return { success: true, userId: memberUserId, avatarUrl };
  }

  async removeMemberAvatar(schoolId: string, memberUserId: string) {
    await this.assertSchoolMember(schoolId, memberUserId);
    await this.prisma.user.update({ where: { id: memberUserId }, data: { avatarUrl: null } });
    return { success: true, userId: memberUserId, avatarUrl: null };
  }

  async updateSchoolSettings(
    schoolId: string,
    dto: {
      name?: string;
      logoUrl?: string;
      primaryColor?: string;
      secondaryColor?: string;
      address?: string;
      contactEmail?: string;
      contactPhone?: string;
      terminologyConfig?: any;
      /** Ask students, teachers and parents for an email code on new devices. */
      requireLoginCode?: boolean;
    },
  ) {
    const updated = await this.prisma.school.update({
      where: { id: schoolId },
      data: {
        name: dto.name?.trim() || undefined,
        logoUrl: dto.logoUrl?.trim() || undefined,
        primaryColor: dto.primaryColor?.trim() || undefined,
        secondaryColor: dto.secondaryColor?.trim() || undefined,
        address: dto.address?.trim() || undefined,
        contactEmail: dto.contactEmail?.trim() || undefined,
        contactPhone: dto.contactPhone?.trim() || undefined,
        terminologyConfig: dto.terminologyConfig || undefined,
        ...(typeof dto.requireLoginCode === 'boolean' ? { requireLoginCode: dto.requireLoginCode } : {}),
      },
    });

    return { success: true, school: updated };
  }

  // ============================================================================
  // DAY 15B: SUG / DEPARTMENTAL ASSOCIATION FAST ONBOARDING & STRIKE CONTINUITY
  // ============================================================================

  async createSugCampaign(
    schoolId: string,
    userId: string,
    dto: {
      associationName: string;
      shortCode?: string;
      code?: string;
      departmentId?: string;
      classId?: string;
      defaultClassId?: string;
      defaultLevel?: string;
      welcomeMessage?: string;
    },
  ) {
    if (!dto.associationName?.trim()) {
      throw new BadRequestException('Association or SUG name is required.');
    }

    const school = await this.prisma.school.findUnique({ where: { id: schoolId } });
    if (!school) throw new NotFoundException('Institution not found.');

    const cleanPrefix = (school.schoolCode || school.name || 'UNI')
      .replace(/[^A-Z0-9]/gi, '')
      .toUpperCase()
      .slice(0, 5);
    const shortCode = (
      dto.shortCode?.trim() ||
      dto.code?.trim() ||
      `SUG-${cleanPrefix}-${randomBytes(2).toString('hex').toUpperCase()}`
    ).toUpperCase();

    const campaign = await this.prisma.sugOnboardingCampaign.create({
      data: {
        schoolId,
        shortCode,
        associationName: dto.associationName.trim(),
        departmentId: dto.departmentId || null,
        classId: dto.classId || dto.defaultClassId || null,
        defaultLevel: dto.defaultLevel?.trim() || '100L',
        welcomeMessage:
          dto.welcomeMessage?.trim() ||
          `Fast onboarding enabled via ${dto.associationName.trim()}. Instant access to 10-Yr Departmental Past Questions & Course Rep updates.`,
        createdById: userId || null,
      },
      include: {
        department: { select: { id: true, name: true, code: true } },
        schoolClass: { select: { id: true, name: true, levelCode: true } },
      },
    });

    return { success: true, campaign };
  }

  async listSugCampaigns(schoolId: string) {
    const [school, campaigns, departments, classes] = await Promise.all([
      this.prisma.school.findUnique({
        where: { id: schoolId },
        select: {
          id: true,
          name: true,
          logoUrl: true,
          schoolCode: true,
          academicContinuityMode: true,
          strikeNoticeTitle: true,
          strikeNoticeBody: true,
          strikePausedAt: true,
          continuityUpdatedAt: true,
        },
      }),
      this.prisma.sugOnboardingCampaign.findMany({
        where: { schoolId },
        include: {
          department: { select: { id: true, name: true, code: true } },
          schoolClass: { select: { id: true, name: true, levelCode: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.department.findMany({
        where: { schoolId },
        select: { id: true, name: true, code: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.schoolClass.findMany({
        where: { schoolId },
        select: { id: true, name: true, levelCode: true, departmentId: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    return {
      success: true,
      school,
      campaigns,
      departments,
      classes,
    };
  }

  async lookupSugCampaign(code: string) {
    const cleanCode = code?.trim().toUpperCase();
    if (!cleanCode) {
      throw new BadRequestException('Association invite code is required.');
    }

    const campaign = await this.prisma.sugOnboardingCampaign.findUnique({
      where: { shortCode: cleanCode },
      include: {
        school: {
          select: {
            id: true,
            name: true,
            logoUrl: true,
            schoolCode: true,
            institutionType: true,
            primaryColor: true,
            academicContinuityMode: true,
            strikeNoticeTitle: true,
            strikeNoticeBody: true,
          },
        },
        department: { select: { id: true, name: true, code: true } },
        schoolClass: { select: { id: true, name: true, levelCode: true } },
      },
    });

    if (!campaign || !campaign.isActive) {
      throw new NotFoundException('Invalid or inactive SUG/Association invite code.');
    }

    const [departments, classes] = await Promise.all([
      this.prisma.department.findMany({
        where: { schoolId: campaign.schoolId },
        select: { id: true, name: true, code: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.schoolClass.findMany({
        where: { schoolId: campaign.schoolId },
        select: { id: true, name: true, levelCode: true, departmentId: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    return {
      success: true,
      campaign,
      departments,
      classes,
    };
  }

  async fastOnboardViaSug(dto: {
    code: string;
    fullName: string;
    email: string;
    matricNo?: string;
    password: string;
    departmentId?: string;
    classId?: string;
    level?: string;
  }) {
    const cleanCode = dto.code?.trim().toUpperCase();
    const email = dto.email?.trim().toLowerCase();
    if (!cleanCode || !dto.fullName?.trim() || !email || !dto.password) {
      throw new BadRequestException(
        'Invite code, full name, email, and password are required.',
      );
    }
    if (dto.password.length < 6) {
      throw new BadRequestException('Password must be at least 6 characters.');
    }
    requireDeliverableEmail(email);

    const campaign = await this.prisma.sugOnboardingCampaign.findUnique({
      where: { shortCode: cleanCode },
      include: { school: true },
    });
    if (!campaign || !campaign.isActive) {
      throw new NotFoundException('Invalid or inactive SUG/Association invite code.');
    }

    const existingEmail = await this.findAccountInSchool(email, campaign.schoolId);
    if (existingEmail) {
      throw new BadRequestException(
        'You already have an account at this school with this email. Please Sign In instead.',
      );
    }

    let matric = dto.matricNo?.trim().toUpperCase();
    if (matric) {
      const taken = await this.isMemberIdTakenGlobally(matric);
      if (taken) {
        throw new BadRequestException(
          `Matric / Admission No "${matric}" is already registered.`,
        );
      }
    } else {
      matric = await this.generateUniqueMemberId(campaign.school, 'STU');
    }

    await this.assertSeatsAvailable(campaign.schoolId, 'students');
    // Each account with the same email needs its own password.
    await assertPasswordNotUsedBySameEmail(this.prisma, email, dto.password);
    const passwordHash = await bcrypt.hash(dto.password, 10);
    const departmentId = dto.departmentId || campaign.departmentId || null;
    const classId = dto.classId || campaign.classId || null;
    const level = dto.level?.trim() || campaign.defaultLevel || '100L';

    const now = new Date();
    const trialDays = 14;
    const trialEnd = new Date(now.getTime() + trialDays * 24 * 60 * 60 * 1000);

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email,
          fullName: dto.fullName.trim(),
          username: dto.fullName.trim(),
          passwordHash,
          role: 'STUDENT',
          schoolId: campaign.schoolId,
          classId,
          loginId: matric,
          mustChangePassword: false,
          plan: 'pro',
          subscriptionStart: now,
          subscriptionEnd: trialEnd,
          referralCode: `SUG-${Math.floor(100000 + Math.random() * 900000)}`,
        },
      });

      const membership = await tx.membership.create({
        data: {
          userId: user.id,
          schoolId: campaign.schoolId,
          role: 'STUDENT',
          loginId: matric,
          mustChangePassword: false,
          status: 'ACTIVE',
          isDefault: true,
        },
      });

      const studentProfile = await tx.studentProfile.create({
        data: {
          userId: user.id,
          schoolId: campaign.schoolId,
          matricOrAdmissionNo: matric,
          departmentId,
          classId,
          level,
        },
      });

      if (classId) {
        await tx.classEnrollment.create({
          data: {
            studentId: user.id,
            classId,
          },
        });
      }

      await tx.sugOnboardingCampaign.update({
        where: { id: campaign.id },
        data: { joinedCount: { increment: 1 } },
      });

      await tx.notification.create({
        data: {
          userId: user.id,
          title: `Welcome via ${campaign.associationName}!`,
          body:
            campaign.welcomeMessage ||
            `Your ${campaign.school.name} student profile (${matric}) is active with ${trialDays} days Pro study access.`,
          category: 'SYSTEM',
        },
      });

      return { user, membership, studentProfile };
    });

    const jwtSecret = new TextEncoder().encode(
      process.env.JWT_SECRET ||
        process.env.JWT_ACCESS_SECRET ||
        'studentspark-default-secret-key',
    );

    const sid = await this.sessions.startSession(result.user.id, campaign.schoolId);
    const accessToken = await new SignJWT({
      sid,
      sub: result.user.id,
      email: result.user.email,
      role: 'STUDENT',
      schoolId: campaign.schoolId,
      activeTenantId: campaign.schoolId,
      membershipId: result.membership.id,
      plan: result.user.plan,
      mustChangePassword: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('30d')
      .sign(jwtSecret);

    const refreshToken = await new SignJWT({
      sub: result.user.id,
      type: 'refresh',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('90d')
      .sign(jwtSecret);

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 90);
    await this.prisma.refreshToken.create({
      data: {
        userId: result.user.id,
        tokenHash: refreshToken,
        expiresAt,
      },
    });

    const formattedUser = {
      id: result.user.id,
      user_id: result.user.id,
      email: result.user.email,
      fullName: result.user.fullName,
      full_name: result.user.fullName,
      avatarUrl: result.user.avatarUrl ?? null,
      username: result.user.username,
      role: 'STUDENT',
      schoolId: campaign.schoolId,
      school_id: campaign.schoolId,
      schoolName: campaign.school.name,
      schoolLogoUrl: campaign.school.logoUrl ?? null,
      schoolCode: campaign.school.schoolCode,
      institutionType: campaign.school.institutionType,
      academicContinuityMode: campaign.school.academicContinuityMode || 'ACTIVE',
      strikeNoticeTitle: campaign.school.strikeNoticeTitle || null,
      strikeNoticeBody: campaign.school.strikeNoticeBody || null,
      classId,
      loginId: matric,
      plan: result.user.plan,
      referralCode: result.user.referralCode,
      referral_code: result.user.referralCode,
      mustChangePassword: false,
    };

    return {
      success: true,
      message: `Fast onboarding complete! Welcome to ${campaign.school.name} (${matric}).`,
      user: formattedUser,
      membership: {
        id: result.membership.id,
        role: result.membership.role,
        status: result.membership.status,
        schoolId: campaign.schoolId,
        schoolName: campaign.school.name,
        institutionType: campaign.school.institutionType,
      },
      studentProfile: result.studentProfile,
      session: {
        access_token: accessToken,
        refresh_token: refreshToken,
        user: formattedUser,
      },
    };
  }

  async getContinuityStatus(schoolId: string) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: {
        id: true,
        name: true,
        logoUrl: true,
        institutionType: true,
        academicContinuityMode: true,
        strikeNoticeTitle: true,
        strikeNoticeBody: true,
        strikePausedAt: true,
        continuityUpdatedAt: true,
      },
    });
    if (!school) throw new NotFoundException('Institution not found.');

    const [offlinePqCount, verifiedGlobalPqCount] = await Promise.all([
      this.prisma.departmentalPastQuestion.count({
        where: { schoolId },
      }),
      this.prisma.departmentalPastQuestion.count({
        where: { isVerifiedByLecturer: true },
      }),
    ]);

    return {
      success: true,
      school,
      offlinePqCount,
      verifiedGlobalPqCount,
    };
  }

  async updateContinuityStatus(
    schoolId: string,
    dto: {
      mode: 'ACTIVE' | 'STRIKE_BREAK';
      noticeTitle?: string;
      noticeBody?: string;
    },
  ) {
    const cleanMode = dto.mode === 'STRIKE_BREAK' ? 'STRIKE_BREAK' : 'ACTIVE';
    const isStrike = cleanMode === 'STRIKE_BREAK';

    const school = await this.prisma.school.update({
      where: { id: schoolId },
      data: {
        academicContinuityMode: cleanMode,
        strikeNoticeTitle: isStrike
          ? dto.noticeTitle?.trim() ||
            'Strike-Proof Continuity Mode Active'
          : null,
        strikeNoticeBody: isStrike
          ? dto.noticeBody?.trim() ||
            'Semester deadlines are paused while ASUU/union strike resolution is underway. Offline 10-Yr Past Questions, AI Tutor, and Self-Paced Study remain synced.'
          : null,
        strikePausedAt: isStrike ? new Date() : null,
        continuityUpdatedAt: new Date(),
      },
      select: {
        id: true,
        name: true,
        academicContinuityMode: true,
        strikeNoticeTitle: true,
        strikeNoticeBody: true,
        strikePausedAt: true,
        continuityUpdatedAt: true,
      },
    });

    // Notify campus members asynchronously
    const members = await this.prisma.membership.findMany({
      where: { schoolId, status: 'ACTIVE' },
      select: { userId: true },
      take: 300,
    });
    if (members.length > 0) {
      await this.prisma.notification.createMany({
        data: members.map((m) => ({
          userId: m.userId,
          title: isStrike
            ? school.strikeNoticeTitle || 'Strike-Proof Continuity Activated'
            : 'Normal Academic Calendar Resumed',
          body: isStrike
            ? school.strikeNoticeBody ||
              'Offline Past Questions & Self-Paced AI Study stay active during the break.'
            : `${school.name} has switched back to ACTIVE academic mode. Check Course Rep announcements for resumption schedules.`,
          category: 'SCHOOL_NOTICE',
          deepLink: isStrike ? '/departmentalPq' : '/courseRep',
        })),
      });
    }

    return { success: true, school };
  }

  /**
   * School admin issues a NEW temporary password for a member and gets a fresh login slip.
   * (Passwords are hashed, so an old password can never be shown again.)
   * SECURITY: only accounts this school manages (home school = this school) can be reset. A person
   * whose account belongs to another school or who signed up independently keeps their own password.
   */
  async resetMemberPassword(schoolId: string, memberUserId: string) {
    const [school, membership, user] = await Promise.all([
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true, schoolCode: true } }),
      this.prisma.membership.findFirst({ where: { schoolId, userId: memberUserId }, select: { role: true, loginId: true } }),
      this.prisma.user.findUnique({
        where: { id: memberUserId },
        select: { id: true, email: true, fullName: true, role: true, schoolId: true, loginId: true },
      }),
    ]);
    if (!school || !user || !membership) throw new NotFoundException('This person is not a member of your school.');
    if (membership.role === 'SCHOOL_ADMIN' || user.role === 'SUPER_ADMIN') {
      throw new ForbiddenException('Admin passwords can only be reset by StudentSpark support or the admin themselves.');
    }
    const otherSchools = await this.prisma.membership.count({ where: { userId: user.id, schoolId: { not: schoolId } } });
    if (user.schoolId !== schoolId || otherSchools > 0) {
      throw new ForbiddenException(
        `${user.fullName || 'This person'} signs in with their own password because their account also belongs to another school or was created by them. Ask them to use "Forgot password" on the sign-in screen.`,
      );
    }
    const temporaryPassword = generateInitialPassword();
    await this.prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await bcrypt.hash(temporaryPassword, 10), mustChangePassword: true },
    });
    await this.prisma.membership.updateMany({ where: { schoolId, userId: user.id }, data: { mustChangePassword: true } });
    // Sign the person out everywhere: old sessions must not survive a password reset.
    await this.prisma.refreshToken.deleteMany({ where: { userId: user.id } }).catch(() => undefined);
    await this.sessions.revokeAll(user.id, 'RESET').catch(() => undefined);

    const hasEmail = isDeliverableEmail(user.email);
    let parentLinkCode: string | undefined;
    if (membership.role === 'STUDENT') {
      const sp = await this.prisma.studentProfile.findFirst({
        where: { userId: user.id, schoolId },
        select: { id: true, parentLinkCode: true },
      });
      if (sp) parentLinkCode = sp.parentLinkCode || (await this.ensureParentLinkCode(sp.id)) || undefined;
    }
    return {
      success: true,
      credentialSlip: {
        fullName: user.fullName,
        role: membership.role,
        loginId: membership.loginId || user.loginId,
        email: hasEmail ? user.email : null,
        hasEmail,
        temporaryPassword,
        initialPassword: temporaryPassword,
        ...(parentLinkCode ? { parentLinkCode } : {}),
        schoolName: school.name,
        schoolCode: school.schoolCode,
        generatedAt: new Date().toISOString(),
      },
    };
  }

  /**
   * A teacher issues a new temporary password for a student in a class they run: they are the
   * class's form teacher or the class is in their assigned classes. `studentId` may be the
   * student's user id or student profile id. Same rules and response as the admin reset.
   */
  async teacherResetStudentPassword(schoolId: string, teacherUserId: string, studentId: string) {
    if (!schoolId || !teacherUserId) throw new ForbiddenException('Sign in to your school first.');
    const student = await this.prisma.studentProfile.findFirst({
      where: { schoolId, OR: [{ id: studentId }, { userId: studentId }] },
      select: { userId: true, classId: true, user: { select: { fullName: true } } },
    });
    if (!student) throw new NotFoundException('Student not found in your school.');
    if (!student.classId) {
      throw new ForbiddenException('This student is not in a class yet. Ask a school admin to reset the password.');
    }
    const [formClass, assigned] = await Promise.all([
      this.prisma.schoolClass.findFirst({
        where: { id: student.classId, schoolId, formTeacherId: teacherUserId },
        select: { id: true },
      }),
      this.prisma.teacherProfile.findFirst({
        where: { userId: teacherUserId, schoolId, assignedClasses: { some: { id: student.classId } } },
        select: { id: true },
      }),
    ]);
    if (!formClass && !assigned) {
      throw new ForbiddenException(
        `You can only reset passwords for students in your classes. Ask a school admin to reset ${student.user?.fullName || 'this student'}'s password.`,
      );
    }
    return this.resetMemberPassword(schoolId, student.userId);
  }

  /** Admin: issue a new parent link code (the old one stops working). */
  async regenerateParentLinkCode(schoolId: string, studentId: string) {
    const sp = await this.prisma.studentProfile.findFirst({
      where: { schoolId, OR: [{ id: studentId }, { userId: studentId }] },
      select: { id: true },
    });
    if (!sp) throw new NotFoundException('Student not found in this school.');
    for (let i = 0; i < 8; i++) {
      try {
        const updated = await this.prisma.studentProfile.update({
          where: { id: sp.id },
          data: { parentLinkCode: generateParentLinkCode() },
          select: { parentLinkCode: true },
        });
        return { success: true, parentLinkCode: updated.parentLinkCode as string };
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err;
      }
    }
    throw new BadRequestException('Could not create a new code. Please try again.');
  }

  /** Used when generating internal (no-email) addresses: those stay unique everywhere. */
  private async isEmailTaken(email: string): Promise<boolean> {
    const hit = await this.prisma.user.findFirst({ where: { email }, select: { id: true } });
    return Boolean(hit);
  }

  /**
   * The account using this email inside one school, if any. One email may have a personal
   * account plus one account per school, but never two accounts in the same school.
   */
  async findAccountInSchool(email: string, schoolId: string) {
    return this.prisma.user.findFirst({
      where: { email, OR: [{ schoolId }, { memberships: { some: { schoolId } } }] },
    });
  }

  /** A parent link code not used by any student yet. */
  private async newParentLinkCode(): Promise<string> {
    for (let i = 0; i < 8; i++) {
      const code = generateParentLinkCode();
      const hit = await this.prisma.studentProfile.findUnique({ where: { parentLinkCode: code }, select: { id: true } });
      if (!hit) return code;
    }
    throw new BadRequestException('Could not create a parent link code. Please try again.');
  }

  /** Lazily give an older student a parent link code; returns the existing one if set. */
  async ensureParentLinkCode(studentProfileId: string): Promise<string | null> {
    const current = await this.prisma.studentProfile.findUnique({
      where: { id: studentProfileId },
      select: { parentLinkCode: true },
    });
    if (!current) return null;
    if (current.parentLinkCode) return current.parentLinkCode;
    for (let i = 0; i < 8; i++) {
      try {
        const res = await this.prisma.studentProfile.updateMany({
          where: { id: studentProfileId, parentLinkCode: null },
          data: { parentLinkCode: generateParentLinkCode() },
        });
        const after = await this.prisma.studentProfile.findUnique({
          where: { id: studentProfileId },
          select: { parentLinkCode: true },
        });
        if (after?.parentLinkCode || res.count === 0) return after?.parentLinkCode || null;
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err;
      }
    }
    return null;
  }

  /**
   * Bulk-create teachers (max 500 rows). Each row goes through the same path as adding one
   * teacher, so seats, ID and email rules are identical. Email is optional.
   */
  async bulkImportStaff(
    schoolId: string,
    dto: {
      teachers: Array<{
        fullName: string;
        email?: string;
        phoneNumber?: string;
        staffId?: string;
        title?: string;
        gender?: string;
        employmentType?: string;
        sourceRow?: number;
      }>;
    },
  ) {
    const rows = Array.isArray(dto?.teachers) ? dto.teachers : [];
    if (!rows.length) throw new BadRequestException('Add at least one teacher to import.');
    if (rows.length > 500) throw new BadRequestException('You can import up to 500 teachers at a time. Split the file and try again.');
    // Don't half-import: refuse the whole file if it doesn't fit in the plan's seats.
    await this.assertSeatsAvailable(schoolId, 'staff', rows.length);

    const slips: any[] = [];
    const errors: Array<{ row: number; fullName?: string; error: string }> = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || ({} as any);
      const fullName = String(row.fullName || '').trim();
      if (!fullName) {
        errors.push({ row: importRowNumber(row, i), error: 'Full name is required.' });
        continue;
      }
      try {
        const res = await this.createSchoolStaff(schoolId, {
          fullName,
          role: 'TEACHER',
          email: row.email ? String(row.email) : undefined,
          phoneNumber: row.phoneNumber ? String(row.phoneNumber) : undefined,
          staffId: row.staffId ? String(row.staffId) : undefined,
          title: row.title ? String(row.title) : undefined,
          gender: row.gender ? String(row.gender) : undefined,
          employmentType: row.employmentType ? String(row.employmentType) : undefined,
        });
        slips.push(res.credentialSlip);
      } catch (err: any) {
        errors.push({ row: importRowNumber(row, i), fullName, error: err?.message || 'Could not add this teacher.' });
      }
    }
    return { success: true, created: slips.length, slips, errors };
  }

  /**
   * Tenant rule: an email can hold only ONE role in a school, but may be used in other schools.
   * Throws if the account already belongs to this school (any role) or is a super admin.
   * Returns whether the account already belongs to other schools.
   */
  private async assertEmailFreeInSchool(
    user: { id: string; role: string; schoolId: string | null; fullName: string | null },
    schoolId: string,
    email: string,
  ): Promise<{ hasOtherSchools: boolean; schoolManaged: boolean }> {
    if (user.role === 'SUPER_ADMIN') {
      throw new BadRequestException(`The email "${email}" can't be added to a school. Please use a different email.`);
    }
    const memberships = await this.prisma.membership.findMany({
      where: { userId: user.id },
      select: { schoolId: true, role: true },
    });
    const here = memberships.find((m) => m.schoolId === schoolId);
    // Older accounts created before memberships existed: still in this school if they have a profile here.
    let legacyHere = false;
    if (!here && user.schoolId === schoolId) {
      const [tp, sp] = await Promise.all([
        this.prisma.teacherProfile.findFirst({ where: { userId: user.id, schoolId }, select: { id: true } }),
        this.prisma.studentProfile.findFirst({ where: { userId: user.id, schoolId }, select: { id: true } }),
      ]);
      legacyHere = Boolean(tp || sp);
    }
    if (here || legacyHere) {
      const role = String(here?.role || user.role).replace('SCHOOL_', '').replace('_', ' ').toLowerCase();
      throw new ConflictException(
        `"${email}" already belongs to ${user.fullName || 'someone'} (${role}) in this school. ` +
          'Each person can have only one role in a school. Please use a different email.',
      );
    }
    const hasOtherSchools = memberships.length > 0 || Boolean(user.schoolId && user.schoolId !== schoolId);
    // Previously removed from THIS school and not in any other: the school manages this account,
    // so re-adding them issues a fresh temporary password (instead of "use your existing password").
    const schoolManaged = !hasOtherSchools && user.schoolId === schoolId;
    return { hasOtherSchools, schoolManaged };
  }

}
