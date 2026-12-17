import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import {
  AssessmentComponentConfig,
  CaCalculationMode,
  PositionRankingCalculator,
} from './calculators/position-ranking.calculator.js';
import {
  GpaCgpaCalculator,
  GradeScaleBand,
} from './calculators/gpa-cgpa.calculator.js';
import { ReportCardRemarksAiService } from '../ai/services/report-card-remarks-ai.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { LiveRankingsService } from './live-rankings.service.js';
import {
  normalizeStudentTraitRatings,
  ReportCardMetaConfig,
  ReportCardTraitsConfig,
  sanitizeReportCardMeta,
  sanitizeTraitsConfig,
} from './calculators/report-card-traits.helper.js';
import {
  CalendarBreakKind,
  computeTermCalendarMetrics,
  parseUtcDateFromKey,
  toUtcDateKey,
} from './calculators/academic-calendar.helper.js';
import { schoolAcademicCache } from './school-academic-cache.js';
import {
  assertTermRowOpen,
  isSessionClosed,
  pickDefaultOpenTerm,
} from '../../common/utils/term-lock.util.js';

export interface SaveGradeEntryInput {
  studentId: string;
  scores: Record<string, number | null>;
  teacherComment?: string;
}

export interface UpsertConfigInput {
  caMode?: CaCalculationMode;
  caWeightTotal?: number;
  examWeightTotal?: number;
  components?: AssessmentComponentConfig[];
  gradeScale?: GradeScaleBand[];
  traitsConfig?: ReportCardTraitsConfig;
  reportCardMeta?: ReportCardMetaConfig;
  gpaScaleMax?: number;
  applyToSchool?: boolean;
  overrideSubjects?: boolean;
  resetToSchoolDefault?: boolean;
  termId?: string;
}

export interface TermFinalizationSummary {
  classes: number;
  subjects: number;
  reportCards: number;
}

/** Rows per multi-row INSERT/UPDATE statement (keeps bind params well under PG's 65535). */
const BULK_WRITE_CHUNK = 500;

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Flat score-map equality (stored jsonb vs freshly sanitized scores). */
function flatScoresEqual(
  stored: unknown,
  next: Record<string, number | null>,
): boolean {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false;
  const a = stored as Record<string, unknown>;
  const nextKeys = Object.keys(next);
  if (Object.keys(a).length !== nextKeys.length) return false;
  for (const k of nextKeys) {
    if (!Object.prototype.hasOwnProperty.call(a, k)) return false;
    if (a[k] !== next[k]) return false;
  }
  return true;
}

@Injectable()
export class AssessmentsGradingService {
  private readonly logger = new Logger(AssessmentsGradingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly rankingCalculator: PositionRankingCalculator,
    private readonly gpaCalculator: GpaCgpaCalculator,
    private readonly remarksAi: ReportCardRemarksAiService,
    private readonly notifications: NotificationsService,
    private readonly liveRankings: LiveRankingsService,
  ) {}

  private isTertiaryInstitution(institutionType?: string | null): boolean {
    return (
      institutionType === 'UNIVERSITY' ||
      institutionType === 'POLYTECHNIC' ||
      institutionType === 'COLLEGE_OF_EDUCATION' ||
      institutionType === 'TECHNICAL'
    );
  }

  /**
   * Run non-critical work after the HTTP response has been handed back.
   * Errors are logged (never silently swallowed) and never become unhandled rejections.
   */
  private runAfterResponse(label: string, task: () => Promise<unknown>) {
    setImmediate(() => {
      let pending: Promise<unknown>;
      try {
        pending = Promise.resolve(task());
      } catch (err) {
        this.logger.error(`${label} failed: ${(err as Error)?.message ?? err}`, (err as Error)?.stack);
        return;
      }
      pending.catch((err) => {
        this.logger.error(`${label} failed: ${(err as Error)?.message ?? err}`, (err as Error)?.stack);
      });
    });
  }

  /**
   * Ensure at least one AcademicSession & AcademicTerm exists for a school
   * so Gradebook & Broadsheet work out-of-the-box for any tenant.
   */
  /**
   * Loads school + sessions/terms structure. Memoized per school for 60s and
   * invalidated on every session/term write (see schoolAcademicCache).
   * Only cached once the school has at least one term, so default-term
   * creation below always sees fresh data.
   */
  private loadSchoolTermStructure(schoolId: string) {
    return schoolAcademicCache.getOrLoad(
      schoolId,
      'termStructure',
      async () => {
        const [school, sessions] = await Promise.all([
          this.prisma.school.findUnique({
            where: { id: schoolId },
            select: { id: true, name: true, institutionType: true, logoUrl: true },
          }),
          this.prisma.academicSession.findMany({
            where: { schoolId },
            include: {
              terms: {
                orderBy: { createdAt: 'asc' },
              },
            },
            orderBy: [{ isCurrent: 'desc' }, { name: 'desc' }, { createdAt: 'desc' }],
          }),
        ]);
        return { school, sessions };
      },
      (v) => Boolean(v.school) && v.sessions.some((s) => s.terms.length > 0),
    );
  }

  async ensureDefaultTerms(schoolId: string) {
    const structure = await this.loadSchoolTermStructure(schoolId);
    const school = structure.school;
    if (!school) {
      throw new NotFoundException('Institution not found.');
    }

    let sessions = [...structure.sessions];

    const extractSessionStartYear = (name: string): number => {
      const m = String(name || '').match(/(19|20)\d{2}/);
      return m ? parseInt(m[0], 10) : 0;
    };
    sessions.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      const ya = extractSessionStartYear(a.name);
      const yb = extractSessionStartYear(b.name);
      if (ya !== yb) return yb - ya;
      return b.createdAt.getTime() - a.createdAt.getTime();
    });

    const hasAnyTerms = sessions.some((s) => s.terms.length > 0);
    if (!hasAnyTerms) {
      const isTertiary = this.isTertiaryInstitution(school.institutionType);
      const termNames = isTertiary
        ? ['First Semester', 'Second Semester']
        : ['First Term', 'Second Term', 'Third Term'];

      const createdSession = await this.prisma.academicSession.create({
        data: {
          schoolId,
          name: '2025/2026 Academic Session',
          isCurrent: true,
          terms: {
            create: termNames.map((name, idx) => ({
              name,
              isCurrent: idx === 0,
              isEnabled: idx === 0,
              isClosed: false,
            })),
          },
        },
        include: {
          terms: { orderBy: { createdAt: 'asc' } },
        },
      });
      schoolAcademicCache.invalidate(schoolId);
      sessions = [createdSession];
    }

    const termIds = sessions.flatMap((s) => s.terms.map((t) => t.id));
    const gradeCounts =
      termIds.length > 0
        ? await this.prisma.studentSubjectGrade.groupBy({
            by: ['termId'],
            where: { termId: { in: termIds } },
            _count: { _all: true },
          })
        : [];
    const countMap = new Map(
      gradeCounts.map((gc) => [gc.termId, gc._count._all]),
    );

    const formattedSessions = sessions.map((s) => ({
      id: s.id,
      name: s.name,
      isCurrent: s.isCurrent,
      isClosed: isSessionClosed(s.terms),
      terms: s.terms.map((t) => ({
        id: t.id,
        name: t.name,
        sessionId: s.id,
        sessionName: s.name,
        isCurrent: t.isCurrent,
        isEnabled: t.isCurrent ? true : Boolean((t as any).isEnabled),
        isClosed: Boolean((t as any).isClosed),
        recordedCount: countMap.get(t.id) ?? 0,
      })),
    }));

    const terms = formattedSessions.flatMap((s) => s.terms);
    const activeTerm = terms.find((t) => t.isCurrent) ?? terms[0];
    const createdAtById = new Map(
      sessions.flatMap((s) => s.terms.map((t) => [t.id, t.createdAt] as const)),
    );
    const defaultTerm = pickDefaultOpenTerm(
      terms.map((t) => ({ ...t, createdAt: createdAtById.get(t.id) ?? null })),
    );
    return {
      activeTerm,
      terms,
      sessions: formattedSessions,
      // Default for pickers: current term if open, else latest open enabled term.
      defaultTermId: defaultTerm?.id ?? null,
      // True when no term is open for work (none current+open, none enabled+open).
      allTermsClosed: terms.length > 0 && !defaultTerm,
    };
  }

  private async verifySchoolAdminAccess(userId: string, schoolId: string) {
    const [school, user] = await Promise.all([
      this.prisma.school.findUnique({
        where: { id: schoolId },
        select: { id: true, name: true, institutionType: true, logoUrl: true },
      }),
      userId
        ? this.prisma.user.findUnique({
            where: { id: userId },
            select: { role: true, schoolId: true },
          })
        : Promise.resolve(null),
    ]);

    if (!school) {
      throw new NotFoundException('Institution not found.');
    }
    if (
      user &&
      user.role !== 'SUPER_ADMIN' &&
      user.schoolId &&
      user.schoolId !== schoolId
    ) {
      throw new ForbiddenException('Access denied to another institution.');
    }
    return school;
  }

  async createSchoolSession(
    userId: string,
    schoolId: string,
    dto: { name: string; makeCurrent?: boolean; customTerms?: string[] },
  ) {
    const cleanName = String(dto.name || '').trim();
    if (!cleanName) {
      throw new BadRequestException(
        'Academic session name is required (e.g. 2017/2018 or 2025/2026).',
      );
    }

    const school = await this.verifySchoolAdminAccess(userId, schoolId);

    const existing = await this.prisma.academicSession.findFirst({
      where: {
        schoolId,
        name: { equals: cleanName, mode: 'insensitive' },
      },
    });
    if (existing) {
      throw new BadRequestException(
        `Academic session "${existing.name}" already exists for this school.`,
      );
    }

    const makeCurrent = dto.makeCurrent !== false;
    if (makeCurrent) {
      await this.prisma.academicSession.updateMany({
        where: { schoolId },
        data: { isCurrent: false },
      });
      await this.prisma.academicTerm.updateMany({
        where: { session: { schoolId } },
        data: { isCurrent: false },
      });
      schoolAcademicCache.invalidate(schoolId);
    }

    const isTertiary = this.isTertiaryInstitution(school.institutionType);
    const defaultTermNames = isTertiary
      ? ['First Semester', 'Second Semester']
      : ['First Term', 'Second Term', 'Third Term'];
    const customList = Array.isArray(dto.customTerms)
      ? dto.customTerms.map((t) => String(t).trim()).filter(Boolean)
      : [];
    const termNames = customList.length > 0 ? customList : defaultTermNames;

    const session = await this.prisma.academicSession.create({
      data: {
        schoolId,
        name: cleanName,
        isCurrent: makeCurrent,
        terms: {
          create: termNames.map((name, idx) => ({
            name,
            isCurrent: makeCurrent && idx === 0,
            isEnabled: makeCurrent && idx === 0,
            isClosed: false,
          })),
        },
      },
      include: { terms: { orderBy: { createdAt: 'asc' } } },
    });
    schoolAcademicCache.invalidate(schoolId);

    const all = await this.ensureDefaultTerms(schoolId);
    return {
      session,
      ...all,
      message: `Created ${cleanName} with ${termNames.length} ${isTertiary ? 'semesters' : 'terms'}.`,
    };
  }

  async createSchoolTerm(
    userId: string,
    schoolId: string,
    sessionId: string,
    dto: { name: string; makeCurrent?: boolean },
  ) {
    const cleanName = String(dto.name || '').trim();
    if (!cleanName) {
      throw new BadRequestException(
        'Term / semester name is required (e.g. Third Term or Summer Semester).',
      );
    }

    await this.verifySchoolAdminAccess(userId, schoolId);

    const session = await this.prisma.academicSession.findFirst({
      where: { id: sessionId, schoolId },
      include: { terms: true },
    });
    if (!session) {
      throw new NotFoundException('Academic session not found for this school.');
    }

    if (
      session.terms.some(
        (t) => t.name.toLowerCase() === cleanName.toLowerCase(),
      )
    ) {
      throw new BadRequestException(
        `"${cleanName}" already exists in ${session.name}.`,
      );
    }

    const makeCurrent = dto.makeCurrent === true;
    if (makeCurrent) {
      await this.prisma.academicSession.updateMany({
        where: { schoolId },
        data: { isCurrent: false },
      });
      await this.prisma.academicSession.update({
        where: { id: session.id },
        data: { isCurrent: true },
      });
      await this.prisma.academicTerm.updateMany({
        where: { session: { schoolId } },
        data: { isCurrent: false },
      });
      schoolAcademicCache.invalidate(schoolId);
    }

    const term = await this.prisma.academicTerm.create({
      data: {
        sessionId: session.id,
        name: cleanName,
        isCurrent: makeCurrent,
        isEnabled: makeCurrent,
        isClosed: false,
      },
    });
    schoolAcademicCache.invalidate(schoolId);

    const all = await this.ensureDefaultTerms(schoolId);
    return {
      term,
      ...all,
      message: `Added "${cleanName}" to ${session.name}.`,
    };
  }

  async setActiveTerm(
    userId: string,
    schoolId: string,
    termId: string,
    closePreviousCurrent = false,
  ) {
    await this.verifySchoolAdminAccess(userId, schoolId);

    const term = await this.prisma.academicTerm.findFirst({
      where: {
        id: termId,
        session: { schoolId },
      },
      include: { session: true },
    });
    if (!term) {
      throw new NotFoundException('Academic term not found for this school.');
    }

    // Finalize (compute + store) every record of the term(s) being closed
    // BEFORE closing them. If finalization fails nothing is switched or closed.
    let finalized: TermFinalizationSummary | null = null;
    if (closePreviousCurrent) {
      const toClose = await this.prisma.academicTerm.findMany({
        where: {
          session: { schoolId },
          isCurrent: true,
          isClosed: false,
          id: { not: term.id },
        },
        select: { id: true, name: true },
      });
      for (const prev of toClose) {
        const summary = await this.finalizeTermOrThrow(userId, schoolId, prev);
        finalized = finalized
          ? {
              classes: finalized.classes + summary.classes,
              subjects: finalized.subjects + summary.subjects,
              reportCards: finalized.reportCards + summary.reportCards,
            }
          : summary;
      }
    }

    await this.prisma.$transaction(async (tx) => {
      if (closePreviousCurrent) {
        await tx.academicTerm.updateMany({
          where: {
            session: { schoolId },
            isCurrent: true,
            id: { not: term.id },
          },
          data: { isClosed: true, isEnabled: true },
        });
      }
      await tx.academicSession.updateMany({
        where: { schoolId },
        data: { isCurrent: false },
      });
      await tx.academicTerm.updateMany({
        where: { session: { schoolId } },
        data: { isCurrent: false },
      });
      await tx.academicSession.update({
        where: { id: term.sessionId },
        data: { isCurrent: true },
      });
      await tx.academicTerm.update({
        where: { id: term.id },
        data: {
          isCurrent: true,
          isEnabled: true,
          isClosed: false,
          ...(!term.startDate ? { startDate: new Date() } : {}),
        },
      });
    });
    schoolAcademicCache.invalidate(schoolId);

    const all = await this.ensureDefaultTerms(schoolId);
    return {
      ...all,
      finalized,
      message: closePreviousCurrent
        ? `Previous term closed and active term switched to ${term.session.name} (${term.name}).`
        : `Active session set to ${term.session.name} (${term.name}).`,
    };
  }

  async updateTermStatus(
    userId: string,
    schoolId: string,
    termId: string,
    dto: { isEnabled?: boolean; isClosed?: boolean },
  ) {
    await this.verifySchoolAdminAccess(userId, schoolId);

    const term = await this.prisma.academicTerm.findFirst({
      where: {
        id: termId,
        session: { schoolId },
      },
      include: { session: true },
    });
    if (!term) {
      throw new NotFoundException('Academic term not found for this school.');
    }

    if (dto.isEnabled === false && term.isCurrent) {
      throw new BadRequestException(
        'Cannot disable the currently live term. Switch live term first before disabling this term.',
      );
    }

    const nextClosed =
      typeof dto.isClosed === 'boolean' ? dto.isClosed : term.isClosed;
    const nextEnabled = nextClosed
      ? true
      : typeof dto.isEnabled === 'boolean'
        ? dto.isEnabled
        : term.isEnabled;

    // Open -> closed: compute and store every derived record FIRST, then close.
    // If finalization throws, the term stays open.
    const finalized =
      nextClosed && !term.isClosed
        ? await this.finalizeTermOrThrow(userId, schoolId, term)
        : null;

    await this.prisma.academicTerm.update({
      where: { id: term.id },
      data: {
        isEnabled: nextEnabled,
        isClosed: nextClosed,
      },
    });
    schoolAcademicCache.invalidate(schoolId);

    const all = await this.ensureDefaultTerms(schoolId);
    let actionLabel = 'updated';
    if (typeof dto.isClosed === 'boolean') {
      actionLabel = dto.isClosed
        ? 'closed. All results were calculated and stored, and records are now final'
        : 'reopened for editing';
    } else if (typeof dto.isEnabled === 'boolean') {
      actionLabel = dto.isEnabled ? 'enabled for staff' : 'disabled';
    }

    return {
      ...all,
      finalized,
      message: `${term.name} (${term.session.name}) ${actionLabel}.`,
    };
  }

  private async finalizeTermOrThrow(
    userId: string,
    schoolId: string,
    term: { id: string; name: string },
  ): Promise<TermFinalizationSummary> {
    try {
      return await this.finalizeTermRecords(userId, schoolId, term.id);
    } catch (err) {
      this.logger.error(
        `Finalizing term ${term.id} (${term.name}) failed: ${(err as Error)?.message ?? err}`,
        (err as Error)?.stack,
      );
      throw new BadRequestException(
        `Could not calculate and store the results for ${term.name}, so it was not closed. ` +
          `Please try again. (${(err as Error)?.message ?? 'Unknown error'})`,
      );
    }
  }

  /**
   * Compute and store every derived record of a term, for every class with
   * results (or, for the live term, with students): subject totals/positions,
   * class broadsheet positions, TerminalReportCards (GPA/CGPA, attendance %,
   * exam eligibility) and StudentProfile CGPA. Uses the same functions as a
   * grade save, so it works for tertiary (GPA) and non-tertiary schools.
   * Classes are processed one at a time to keep DB load bounded.
   */
  private async finalizeTermRecords(
    userId: string,
    schoolId: string,
    termId: string,
  ): Promise<TermFinalizationSummary> {
    const { activeTerm } = await this.ensureDefaultTerms(schoolId);
    const isLiveTerm = activeTerm?.id === termId;

    const [school, gradeSubjects, gradeClasses, cardClasses, populatedClasses] =
      await Promise.all([
        this.prisma.school.findUnique({
          where: { id: schoolId },
          select: { institutionType: true },
        }),
        this.prisma.studentSubjectGrade.findMany({
          where: { schoolId, termId },
          select: { subjectId: true },
          distinct: ['subjectId'],
        }),
        this.prisma.studentSubjectGrade.findMany({
          where: { schoolId, termId },
          select: { classId: true },
          distinct: ['classId'],
        }),
        this.prisma.terminalReportCard.findMany({
          where: { schoolId, termId },
          select: { classId: true },
          distinct: ['classId'],
        }),
        // Past terms only use the cohort that has results; the live term
        // also covers classes that have students but no scores yet.
        isLiveTerm
          ? this.prisma.schoolClass.findMany({
              where: {
                schoolId,
                OR: [{ studentProfiles: { some: {} } }, { students: { some: {} } }],
              },
              select: { id: true },
            })
          : Promise.resolve([] as Array<{ id: string }>),
      ]);
    if (!school) {
      throw new NotFoundException('Institution not found.');
    }

    const subjectIds = gradeSubjects.map((g) => g.subjectId);
    const subjects =
      subjectIds.length > 0
        ? await this.prisma.schoolSubject.findMany({
            where: { id: { in: subjectIds }, schoolId },
            select: { id: true, schoolId: true, classId: true },
          })
        : [];

    // 1) Subject totals + tie-aware subject positions, one subject at a time.
    for (const subj of subjects) {
      const config = await this.resolveAssessmentConfig(
        schoolId,
        subj.id,
        school.institutionType,
      );
      await this.recomputeAndRankSubjectTerm(
        this.prisma,
        { id: subj.id, schoolId, school: { institutionType: school.institutionType } },
        termId,
        config,
      );
    }

    // 2) Class broadsheets + report cards + CGPA snapshots, one class at a time.
    const classIds = Array.from(
      new Set([
        ...gradeClasses.map((c) => c.classId),
        ...cardClasses.map((c) => c.classId),
        ...populatedClasses.map((c) => c.id),
      ]),
    );
    let reportCards = 0;
    for (const classId of classIds) {
      const broadsheet = await this.computeClassBroadsheetAndPositions(
        classId,
        termId,
        userId,
        { finalize: true },
      );
      reportCards += broadsheet.rows.length;
    }

    return { classes: classIds.length, subjects: subjects.length, reportCards };
  }

  private async isUserSchoolAdmin(
    userId: string | undefined,
    schoolId: string,
  ): Promise<boolean> {
    if (!userId) return false;
    const [user, membership] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { role: true, schoolId: true },
      }),
      this.prisma.membership.findFirst({
        where: { userId, schoolId, status: 'ACTIVE' },
        select: { role: true },
      }),
    ]);

    if (!user) return false;
    if (user.role === 'SUPER_ADMIN') return true;
    if (user.role === 'SCHOOL_ADMIN' && (!user.schoolId || user.schoolId === schoolId)) {
      return true;
    }
    if (membership && (membership.role === 'SCHOOL_ADMIN' || membership.role === 'SUPER_ADMIN')) {
      return true;
    }
    return false;
  }

  private async assertTermEditableForUser(
    userId: string | undefined,
    schoolId: string,
    termId: string,
  ): Promise<{ isAdmin: boolean }> {
    const [isAdmin, term] = await Promise.all([
      this.isUserSchoolAdmin(userId, schoolId),
      this.prisma.academicTerm.findUnique({
        where: { id: termId },
        select: { id: true, name: true, isCurrent: true, isEnabled: true, isClosed: true },
      }),
    ]);

    if (!term) {
      throw new NotFoundException('Academic term not found.');
    }
    // Closed terms are final for everyone, school admins included (they must reopen first).
    assertTermRowOpen(term);
    if (isAdmin) {
      return { isAdmin: true };
    }
    if (!term.isEnabled && !term.isCurrent) {
      throw new ForbiddenException(
        `${term.name} has not been enabled by your School Admin yet.`,
      );
    }
    return { isAdmin: false };
  }

  private async computeClassAttendanceBreakdown(
    schoolId: string,
    classId: string,
    termId: string,
    studentIds: string[],
  ): Promise<
    Map<
      string,
      {
        present: number;
        late: number;
        absent: number;
        excused: number;
        totalMarkedDays: number;
      }
    >
  > {
    const result = new Map<
      string,
      {
        present: number;
        late: number;
        absent: number;
        excused: number;
        totalMarkedDays: number;
      }
    >();
    for (const sid of studentIds) {
      result.set(sid, {
        present: 0,
        late: 0,
        absent: 0,
        excused: 0,
        totalMarkedDays: 0,
      });
    }
    if (studentIds.length === 0) return result;

    const term = await this.prisma.academicTerm.findUnique({
      where: { id: termId },
      select: { startDate: true, endDate: true },
    });

    const dateFilter: { gte?: Date; lte?: Date } = {};
    if (term?.startDate) {
      const s = new Date(term.startDate);
      s.setUTCHours(0, 0, 0, 0);
      dateFilter.gte = s;
    }
    if (term?.endDate) {
      const e = new Date(term.endDate);
      e.setUTCHours(23, 59, 59, 999);
      dateFilter.lte = e;
    }

    const sessions = await this.prisma.attendanceSession.findMany({
      where: {
        schoolId,
        classId,
        ...(dateFilter.gte || dateFilter.lte ? { sessionDate: dateFilter } : {}),
      },
      include: {
        records: {
          where: { studentId: { in: studentIds } },
          select: { studentId: true, status: true },
        },
      },
      orderBy: { sessionDate: 'asc' },
    });

    // Group attendance sessions by calendar date (YYYY-MM-DD) so each school day counts once per student
    const byDate = new Map<string, typeof sessions>();
    for (const sess of sessions) {
      const key = sess.sessionDate.toISOString().slice(0, 10);
      const list = byDate.get(key) || [];
      list.push(sess);
      byDate.set(key, list);
    }

    const statusWeight = (status: string) => {
      if (status === 'PRESENT') return 4;
      if (status === 'LATE') return 3;
      if (status === 'EXCUSED') return 2;
      return 1; // ABSENT
    };

    for (const daySessions of byDate.values()) {
      const rollCallSessions = daySessions.filter((s) => !s.subjectId);
      const sourceSessions =
        rollCallSessions.length > 0 ? rollCallSessions : daySessions;

      for (const sid of studentIds) {
        let bestStatus: string | null = null;
        for (const sess of sourceSessions) {
          const rec = sess.records.find((r) => r.studentId === sid);
          if (!rec) continue;
          if (!bestStatus || statusWeight(rec.status) > statusWeight(bestStatus)) {
            bestStatus = rec.status;
          }
        }
        // Fallback if roll call existed for the day without this student, check subject sessions
        if (!bestStatus && rollCallSessions.length > 0 && rollCallSessions.length < daySessions.length) {
          for (const sess of daySessions) {
            const rec = sess.records.find((r) => r.studentId === sid);
            if (!rec) continue;
            if (!bestStatus || statusWeight(rec.status) > statusWeight(bestStatus)) {
              bestStatus = rec.status;
            }
          }
        }

        if (!bestStatus) continue;
        const entry = result.get(sid)!;
        entry.totalMarkedDays += 1;
        if (bestStatus === 'PRESENT') entry.present += 1;
        else if (bestStatus === 'LATE') entry.late += 1;
        else if (bestStatus === 'EXCUSED') entry.excused += 1;
        else entry.absent += 1;
      }
    }

    return result;
  }

  private async resolveTermForSchool(schoolId: string, termId?: string) {
    const { activeTerm, terms, sessions } = await this.ensureDefaultTerms(schoolId);
    if (termId) {
      const matched = terms.find((t) => t.id === termId);
      if (!matched) {
        throw new BadRequestException('Selected academic term does not belong to this school.');
      }
      return { term: matched, terms, sessions, activeTerm };
    }
    return { term: activeTerm, terms, sessions, activeTerm };
  }

  private async verifySubjectAccess(userId: string | undefined, subjectId: string) {
    const [subject, user] = await Promise.all([
      this.prisma.schoolSubject.findUnique({
        where: { id: subjectId },
        include: {
          school: {
            select: {
              id: true,
              name: true,
              institutionType: true,
              logoUrl: true,
            },
          },
          schoolClass: {
            select: {
              id: true,
              name: true,
              levelCode: true,
              formTeacherId: true,
            },
          },
          department: {
            select: { id: true, name: true, code: true },
          },
          assignedTeachers: {
            select: { id: true, userId: true },
          },
        },
      }),
      userId
        ? this.prisma.user.findUnique({
            where: { id: userId },
            select: { id: true, role: true, schoolId: true },
          })
        : Promise.resolve(null),
    ]);

    if (!subject) {
      throw new NotFoundException('Course / Subject not found.');
    }

    if (userId) {
      if (user?.role === 'SCHOOL_ADMIN' && user.schoolId && user.schoolId !== subject.schoolId) {
        throw new ForbiddenException('Access denied: Subject belongs to another institution.');
      }

      if (user?.role === 'TEACHER') {
        const isDirectTeacher = subject.teacherId === userId;
        const isAssignedProfile = subject.assignedTeachers.some((t) => t.userId === userId);
        const isFormTeacher = subject.schoolClass.formTeacherId === userId;
        const isAssignedClassTeacher = await this.prisma.teacherProfile.findFirst({
          where: {
            userId,
            assignedClasses: { some: { id: subject.classId } },
          },
          select: { id: true },
        });

        if (!isDirectTeacher && !isAssignedProfile && !isFormTeacher && !isAssignedClassTeacher) {
          throw new ForbiddenException(
            'Access denied: You are not assigned to grade this course/subject.',
          );
        }
      }
    }

    return subject;
  }

  private async verifyClassAccess(userId: string | undefined, classId: string) {
    const schoolClass = await this.prisma.schoolClass.findUnique({
      where: { id: classId },
      include: {
        school: {
          select: {
            id: true,
            name: true,
            institutionType: true,
            logoUrl: true,
            defaultMinAttendancePercent: true,
          },
        },
        department: { select: { id: true, name: true, code: true } },
        subjects: {
          orderBy: { name: 'asc' },
          include: {
            assignedTeachers: { select: { userId: true } },
          },
        },
      },
    });

    if (!schoolClass) {
      throw new NotFoundException('Class / Level not found.');
    }

    if (userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, role: true, schoolId: true },
      });

      if (user?.role === 'SCHOOL_ADMIN' && user.schoolId && user.schoolId !== schoolClass.schoolId) {
        throw new ForbiddenException('Access denied: Class belongs to another institution.');
      }

      if (user?.role === 'TEACHER') {
        const isFormTeacher = schoolClass.formTeacherId === userId;
        const teachesAnySubject = schoolClass.subjects.some(
          (sub) =>
            sub.teacherId === userId ||
            sub.assignedTeachers.some((t) => t.userId === userId),
        );
        const isAssignedClassTeacher = await this.prisma.teacherProfile.findFirst({
          where: {
            userId,
            assignedClasses: { some: { id: classId } },
          },
          select: { id: true },
        });

        if (!isFormTeacher && !teachesAnySubject && !isAssignedClassTeacher) {
          throw new ForbiddenException(
            'Access denied: You are not assigned to this class broadsheet.',
          );
        }
      }
    }

    return schoolClass;
  }

  private async getEnrolledStudentsForClass(schoolId: string, classId: string) {
    const [profiles, directUsers] = await Promise.all([
      this.prisma.studentProfile.findMany({
        where: { classId },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              studentCode: true,
              loginId: true,
            },
          },
        },
        orderBy: { user: { fullName: 'asc' } },
      }),
      this.prisma.user.findMany({
        where: { schoolId, classId, role: 'STUDENT' },
        select: {
          id: true,
          fullName: true,
          email: true,
          avatarUrl: true,
          studentCode: true,
          loginId: true,
        },
        orderBy: { fullName: 'asc' },
      }),
    ]);

    const studentMap = new Map<
      string,
      {
        studentId: string;
        fullName: string;
        email: string;
        avatarUrl: string | null;
        matricOrAdmissionNo: string;
      }
    >();

    for (const p of profiles) {
      if (!p.user) continue;
      studentMap.set(p.user.id, {
        studentId: p.user.id,
        fullName: p.user.fullName ?? 'Student',
        email: p.user.email ?? '',
        avatarUrl: p.user.avatarUrl ?? null,
        matricOrAdmissionNo:
          p.matricOrAdmissionNo || p.user.loginId || p.user.studentCode || 'N/A',
      });
    }

    for (const u of directUsers) {
      if (!studentMap.has(u.id)) {
        studentMap.set(u.id, {
          studentId: u.id,
          fullName: u.fullName ?? 'Student',
          email: u.email ?? '',
          avatarUrl: u.avatarUrl ?? null,
          matricOrAdmissionNo: u.loginId || u.studentCode || 'N/A',
        });
      }
    }

    return Array.from(studentMap.values()).sort((a, b) =>
      a.fullName.localeCompare(b.fullName),
    );
  }

  /**
   * Students to show for a class in a given term.
   * - Active term: the class's current enrolment.
   * - Past term: the students who actually have results saved for that class
   *   and term (the cohort that was in the class then), so history survives
   *   promotions. Falls back to current enrolment when nothing was recorded.
   */
  private async getStudentsForClassTerm(
    schoolId: string,
    classId: string,
    termId: string,
    activeTermId: string,
  ) {
    if (termId === activeTermId) {
      return this.getEnrolledStudentsForClass(schoolId, classId);
    }

    const [gradeRows, cardRows] = await Promise.all([
      this.prisma.studentSubjectGrade.findMany({
        where: { schoolId, classId, termId },
        select: { studentId: true },
        distinct: ['studentId'],
      }),
      this.prisma.terminalReportCard.findMany({
        where: { schoolId, classId, termId },
        select: { studentId: true },
      }),
    ]);
    const ids = Array.from(
      new Set([...gradeRows, ...cardRows].map((r) => r.studentId)),
    );
    if (ids.length === 0) {
      return this.getEnrolledStudentsForClass(schoolId, classId);
    }

    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        fullName: true,
        email: true,
        avatarUrl: true,
        studentCode: true,
        loginId: true,
        studentProfile: { select: { matricOrAdmissionNo: true } },
      },
    });

    return users
      .map((u) => ({
        studentId: u.id,
        fullName: u.fullName ?? 'Student',
        email: u.email ?? '',
        avatarUrl: u.avatarUrl ?? null,
        matricOrAdmissionNo:
          u.studentProfile?.matricOrAdmissionNo ||
          u.loginId ||
          u.studentCode ||
          'N/A',
      }))
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
  }

  private parseFlexibleDateInput(input?: string | null): Date | null {
    const raw = String(input ?? '').trim();
    if (!raw) return null;
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
      return parseUtcDateFromKey(raw.slice(0, 10));
    }
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return null;
    return parseUtcDateFromKey(toUtcDateKey(parsed));
  }

  private async resolveTermCalendarSummary(schoolId: string, termId?: string) {
    // Raw term + calendar rows are memoized (60s, invalidated on term/calendar
    // writes); the metrics below depend on "today" so they are always recomputed.
    const term = await schoolAcademicCache.getOrLoad(
      schoolId,
      `termCalendar:${termId ?? 'current'}`,
      () =>
        termId
          ? this.prisma.academicTerm.findFirst({
              where: { id: termId, session: { schoolId } },
              include: {
                session: { select: { id: true, name: true } },
                calendarEvents: { orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }] },
              },
            })
          : this.prisma.academicTerm.findFirst({
              where: { session: { schoolId }, isCurrent: true },
              include: {
                session: { select: { id: true, name: true } },
                calendarEvents: { orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }] },
              },
            }),
    );

    if (!term) return null;

    const metrics = computeTermCalendarMetrics({
      createdAt: term.createdAt,
      startDate: term.startDate,
      endDate: term.endDate,
      nextTermResumesDate: term.nextTermResumesDate,
      events: term.calendarEvents.map((ev) => ({
        id: ev.id,
        title: ev.title,
        type: ev.type,
        startDate: ev.startDate,
        endDate: ev.endDate,
        description: ev.description,
      })),
    });

    return {
      termId: term.id,
      termName: term.name,
      sessionName: term.session?.name ?? null,
      isCurrent: term.isCurrent,
      ...metrics,
    };
  }

  async resolveAssessmentConfig(
    schoolId: string,
    subjectId?: string,
    institutionType?: string | null,
    termId?: string,
  ) {
    // Config rows are memoized per school (60s) and invalidated on every
    // AssessmentConfig write; derived values are recomputed on each call.
    const [subjectOverride, schoolConfig, calendarSummary] = await Promise.all([
      subjectId
        ? schoolAcademicCache.getOrLoad(schoolId, `subjectConfig:${subjectId}`, () =>
            this.prisma.assessmentConfig.findUnique({ where: { subjectId } }),
          )
        : Promise.resolve(null),
      schoolAcademicCache.getOrLoad(schoolId, 'schoolConfig', () =>
        this.prisma.assessmentConfig.findFirst({
          where: { schoolId, subjectId: null },
        }),
      ),
      this.resolveTermCalendarSummary(schoolId, termId),
    ]);

    const configRecord = subjectOverride ?? schoolConfig;
    const gpaScaleMax = configRecord?.gpaScaleMax ?? 5.0;

    const scheme = this.rankingCalculator.normalizeStoredComponents(
      configRecord?.componentsJson,
      institutionType,
    );

    const gradeScale: GradeScaleBand[] =
      configRecord && Array.isArray(configRecord.gradeScaleJson)
        ? (configRecord.gradeScaleJson as unknown as GradeScaleBand[])
        : this.gpaCalculator.getDefaultScale(institutionType, gpaScaleMax);

    const traitsConfig = sanitizeTraitsConfig(
      schoolConfig?.traitsConfigJson ?? configRecord?.traitsConfigJson,
      institutionType,
    );
    const storedMeta = sanitizeReportCardMeta(
      schoolConfig?.reportCardMetaJson ?? configRecord?.reportCardMetaJson,
    );
    const reportCardMeta: ReportCardMetaConfig = calendarSummary
      ? {
          ...storedMeta,
          daysSchoolOpened: calendarSummary.daysSchoolOpened,
          vacationDate:
            calendarSummary.formattedVacationDate ?? storedMeta.vacationDate,
          resumptionDate:
            calendarSummary.formattedResumptionDate ?? storedMeta.resumptionDate,
        }
      : storedMeta;

    return {
      caMode: scheme.caMode,
      caWeightTotal: scheme.caWeightTotal,
      examWeightTotal: scheme.examWeightTotal,
      components: scheme.components,
      gradeScale,
      traitsConfig,
      reportCardMeta,
      calendarSummary,
      gpaScaleMax,
      totalMaxWeight: scheme.components.reduce(
        (acc, c) => acc + Number(c.maxScore || 0),
        0,
      ),
      isSubjectOverride: Boolean(subjectOverride),
      hasSchoolConfig: Boolean(schoolConfig),
    };
  }

  private validateAndSanitizeScheme(
    dto: UpsertConfigInput,
    institutionType?: string | null,
  ) {
    if (!Array.isArray(dto.components) || dto.components.length === 0) {
      throw new BadRequestException(
        'At least one assessment column (CA Test / Exam) is required.',
      );
    }

    const usedKeys = new Set<string>();
    const cleanComponents: AssessmentComponentConfig[] = dto.components.map(
      (c, idx) => {
        let baseKey =
          (c.key || c.label || `comp_${idx + 1}`)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_|_$/g, '') || `comp_${idx + 1}`;
        while (usedKeys.has(baseKey)) {
          baseKey = `${baseKey}_${idx + 1}`;
        }
        usedKeys.add(baseKey);
        const role = this.rankingCalculator.inferComponentRole(c);
        return {
          key: baseKey,
          label: (c.label || `Component ${idx + 1}`).trim(),
          maxScore: Math.max(1, Math.min(100, Number(c.maxScore) || 0)),
          role,
          isOptional: role === 'CA' ? Boolean(c.isOptional) : false,
        };
      },
    );

    const fallback = this.rankingCalculator.getDefaultScheme(institutionType);
    const caMode: CaCalculationMode =
      dto.caMode === 'DIRECT_SUM' ? 'DIRECT_SUM' : 'CA_POOL_SCALED';

    let caWeightTotal =
      typeof dto.caWeightTotal === 'number'
        ? Math.max(0, Math.min(100, Math.round(dto.caWeightTotal)))
        : fallback.caWeightTotal;
    let examWeightTotal =
      typeof dto.examWeightTotal === 'number'
        ? Math.max(0, Math.min(100, Math.round(dto.examWeightTotal)))
        : 100 - caWeightTotal;

    if (caMode === 'DIRECT_SUM') {
      const weightSum = cleanComponents.reduce((acc, c) => acc + c.maxScore, 0);
      if (weightSum !== 100) {
        throw new BadRequestException(
          `In Fixed Weights mode, columns must add up to 100% (currently ${weightSum}%). Switch to Flexible CA Scaling to add any number of CA tests freely.`,
        );
      }
      examWeightTotal = cleanComponents
        .filter((c) => c.role === 'EXAM')
        .reduce((acc, c) => acc + c.maxScore, 0);
      caWeightTotal = 100 - examWeightTotal;
    } else {
      if (caWeightTotal + examWeightTotal !== 100) {
        throw new BadRequestException(
          `CA Weight (${caWeightTotal}%) + Exam Weight (${examWeightTotal}%) must equal 100%.`,
        );
      }
    }

    return {
      caMode,
      caWeightTotal,
      examWeightTotal,
      components: cleanComponents,
    };
  }

  private validateGradeScale(
    gradeScale: GradeScaleBand[] | undefined,
    institutionType?: string | null,
    gpaScaleMax = 5.0,
  ): GradeScaleBand[] {
    if (!Array.isArray(gradeScale) || gradeScale.length === 0) {
      return this.gpaCalculator.getDefaultScale(institutionType, gpaScaleMax);
    }
    const clean = gradeScale
      .map((band) => ({
        min: Math.max(0, Math.min(100, Number(band.min) || 0)),
        max: Math.max(0, Math.min(100, Number(band.max ?? 100) || 100)),
        grade: String(band.grade || 'F').trim().toUpperCase(),
        point: Math.max(0, Math.min(gpaScaleMax, Number(band.point) || 0)),
        remark: band.remark ? String(band.remark).trim() : '',
      }))
      .sort((a, b) => b.min - a.min);

    return clean.map((b, i) => ({
      ...b,
      max: i === 0 ? 100 : Math.max(b.min, Number((clean[i - 1].min - 0.01).toFixed(2))),
    }));
  }

  /**
   * School-wide Grading Settings (for Principal / School Admin)
   */
  async getSchoolAssessmentConfig(userId: string, schoolId: string) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: { id: true, name: true, institutionType: true, logoUrl: true },
    });
    if (!school) {
      throw new NotFoundException('Institution not found.');
    }

    if (userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { role: true, schoolId: true },
      });
      if (
        user &&
        user.role !== 'SUPER_ADMIN' &&
        user.schoolId &&
        user.schoolId !== schoolId
      ) {
        throw new ForbiddenException('Access denied to another institution settings.');
      }
    }

    const [config, subjectOverridesCount] = await Promise.all([
      this.resolveAssessmentConfig(schoolId, undefined, school.institutionType),
      this.prisma.assessmentConfig.count({
        where: { schoolId, subjectId: { not: null } },
      }),
    ]);

    return {
      school: {
        id: school.id,
        name: school.name,
        institutionType: school.institutionType,
        logoUrl: school.logoUrl ?? null,
        isTertiary: this.isTertiaryInstitution(school.institutionType),
      },
      config,
      subjectOverridesCount,
    };
  }

  async upsertSchoolAssessmentConfig(
    userId: string,
    schoolId: string,
    dto: UpsertConfigInput,
  ) {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: { id: true, name: true, institutionType: true, logoUrl: true },
    });
    if (!school) {
      throw new NotFoundException('Institution not found.');
    }

    if (userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { role: true, schoolId: true },
      });
      if (
        user &&
        user.role !== 'SUPER_ADMIN' &&
        user.schoolId &&
        user.schoolId !== schoolId
      ) {
        throw new ForbiddenException('Access denied to another institution settings.');
      }
    }

    const cleanScheme = this.validateAndSanitizeScheme(dto, school.institutionType);
    const gpaScaleMax = dto.gpaScaleMax === 4 ? 4.0 : 5.0;
    const resolvedScale = this.validateGradeScale(
      dto.gradeScale,
      school.institutionType,
      gpaScaleMax,
    );

    const existingSchoolDefault = await this.prisma.assessmentConfig.findFirst({
      where: { schoolId, subjectId: null },
    });

    const cleanTraitsConfig = dto.traitsConfig
      ? sanitizeTraitsConfig(dto.traitsConfig, school.institutionType)
      : existingSchoolDefault?.traitsConfigJson
      ? sanitizeTraitsConfig(
          existingSchoolDefault.traitsConfigJson,
          school.institutionType,
        )
      : sanitizeTraitsConfig(null, school.institutionType);

    const cleanReportCardMeta = dto.reportCardMeta
      ? sanitizeReportCardMeta(dto.reportCardMeta)
      : existingSchoolDefault?.reportCardMetaJson
      ? sanitizeReportCardMeta(existingSchoolDefault.reportCardMetaJson)
      : sanitizeReportCardMeta(null);

    // Keep the active academic term's vacates / resumption dates in sync when
    // saved from gradingSettings, and always auto-fill daysSchoolOpened from the calendar.
    const activeTerm = await this.prisma.academicTerm.findFirst({
      where: { session: { schoolId }, isCurrent: true },
      select: { id: true, isClosed: true },
    });
    // A closed term's dates are final: skip the date sync (the rest still saves).
    if (activeTerm && !activeTerm.isClosed && dto.reportCardMeta) {
      const parsedVac =
        dto.reportCardMeta.vacationDate !== undefined
          ? this.parseFlexibleDateInput(cleanReportCardMeta.vacationDate)
          : undefined;
      const parsedRes =
        dto.reportCardMeta.resumptionDate !== undefined
          ? this.parseFlexibleDateInput(cleanReportCardMeta.resumptionDate)
          : undefined;
      if (parsedVac !== undefined || parsedRes !== undefined) {
        await this.prisma.academicTerm.update({
          where: { id: activeTerm.id },
          data: {
            ...(dto.reportCardMeta.vacationDate !== undefined
              ? {
                  endDate: cleanReportCardMeta.vacationDate
                    ? parsedVac ?? undefined
                    : null,
                }
              : {}),
            ...(dto.reportCardMeta.resumptionDate !== undefined
              ? {
                  nextTermResumesDate: cleanReportCardMeta.resumptionDate
                    ? parsedRes ?? undefined
                    : null,
                }
              : {}),
          },
        });
        schoolAcademicCache.invalidate(schoolId);
      }
    }

    const latestCalendar = await this.resolveTermCalendarSummary(
      schoolId,
      activeTerm?.id,
    );
    if (latestCalendar) {
      cleanReportCardMeta.daysSchoolOpened = latestCalendar.daysSchoolOpened;
      if (latestCalendar.formattedVacationDate) {
        cleanReportCardMeta.vacationDate = latestCalendar.formattedVacationDate;
      }
      if (latestCalendar.formattedResumptionDate) {
        cleanReportCardMeta.resumptionDate =
          latestCalendar.formattedResumptionDate;
      }
    }

    const saved = existingSchoolDefault
      ? await this.prisma.assessmentConfig.update({
          where: { id: existingSchoolDefault.id },
          data: {
            componentsJson: cleanScheme as any,
            gradeScaleJson: resolvedScale as any,
            traitsConfigJson: cleanTraitsConfig as any,
            reportCardMetaJson: cleanReportCardMeta as any,
            gpaScaleMax,
          },
        })
      : await this.prisma.assessmentConfig.create({
          data: {
            schoolId,
            subjectId: null,
            componentsJson: cleanScheme as any,
            gradeScaleJson: resolvedScale as any,
            traitsConfigJson: cleanTraitsConfig as any,
            reportCardMetaJson: cleanReportCardMeta as any,
            gpaScaleMax,
          },
        });
    schoolAcademicCache.invalidate(schoolId);

    if (dto.overrideSubjects) {
      await this.prisma.assessmentConfig.deleteMany({
        where: { schoolId, subjectId: { not: null } },
      });
      schoolAcademicCache.invalidate(schoolId);
    }

    const updatedConfig = await this.resolveAssessmentConfig(
      schoolId,
      undefined,
      school.institutionType,
    );

    return {
      message: dto.overrideSubjects
        ? 'School grading scheme updated and applied across all subjects/courses.'
        : 'School default grading scheme updated successfully.',
      config: updatedConfig,
    };
  }

  async upsertAssessmentConfig(
    userId: string,
    subjectId: string,
    dto: UpsertConfigInput,
  ) {
    const subject = await this.verifySubjectAccess(userId, subjectId);
    const { term } = await this.resolveTermForSchool(subject.schoolId, dto.termId);
    await this.assertTermEditableForUser(userId, subject.schoolId, term.id);

    if (dto.resetToSchoolDefault) {
      await this.prisma.assessmentConfig.deleteMany({
        where: { subjectId },
      });
      schoolAcademicCache.invalidate(subject.schoolId);
    } else {
      const cleanScheme = this.validateAndSanitizeScheme(
        dto,
        subject.school.institutionType,
      );
      const gpaScaleMax = dto.gpaScaleMax === 4 ? 4.0 : 5.0;
      const resolvedScale = this.validateGradeScale(
        dto.gradeScale,
        subject.school.institutionType,
        gpaScaleMax,
      );

      await this.prisma.assessmentConfig.upsert({
        where: { subjectId },
        create: {
          schoolId: subject.schoolId,
          subjectId,
          componentsJson: cleanScheme as any,
          gradeScaleJson: resolvedScale as any,
          gpaScaleMax,
        },
        update: {
          componentsJson: cleanScheme as any,
          gradeScaleJson: resolvedScale as any,
          gpaScaleMax,
        },
      });
      schoolAcademicCache.invalidate(subject.schoolId);

      if (dto.applyToSchool) {
        await this.upsertSchoolAssessmentConfig(userId, subject.schoolId, {
          ...dto,
          components: cleanScheme.components,
          caMode: cleanScheme.caMode,
          caWeightTotal: cleanScheme.caWeightTotal,
          examWeightTotal: cleanScheme.examWeightTotal,
          gradeScale: resolvedScale,
          gpaScaleMax,
        });
      }
    }

    const updatedConfig = await this.resolveAssessmentConfig(
      subject.schoolId,
      subjectId,
      subject.school.institutionType,
    );

    // Recompute any existing saved scores in the resolved term under the updated slots/weights
    await this.recomputeAndRankSubjectTerm(this.prisma, subject, term.id, updatedConfig);

    return {
      message: dto.resetToSchoolDefault
        ? 'Reverted course/subject to school default grading scheme.'
        : 'Grading setup updated and existing scores recalculated.',
      config: updatedConfig,
    };
  }

  private async recomputeAndRankSubjectTerm(
    db: any,
    subject: { id: string; schoolId: string; school: { institutionType: string | null } },
    termId: string,
    config: Awaited<ReturnType<AssessmentsGradingService['resolveAssessmentConfig']>>,
  ) {
    const allSubjectGrades: Array<{
      id: string;
      studentId: string;
      scoresJson: unknown;
      totalScore: number;
      letterGrade: string;
      gradePoint: number;
      subjectPosition: number | null;
      subjectOrdinal: string | null;
    }> = await db.studentSubjectGrade.findMany({
      where: { termId, subjectId: subject.id },
      select: {
        id: true,
        studentId: true,
        scoresJson: true,
        totalScore: true,
        letterGrade: true,
        gradePoint: true,
        subjectPosition: true,
        subjectOrdinal: true,
      },
    });

    if (allSubjectGrades.length === 0) return;

    // Collect every component key that actually has a score entered anywhere in this class
    const activeSlotKeys = new Set<string>();
    for (const row of allSubjectGrades) {
      const sj = (row.scoresJson as Record<string, any>) ?? {};
      for (const comp of config.components) {
        const val = sj[comp.key];
        if (val !== null && val !== undefined && String(val).trim() !== '') {
          activeSlotKeys.add(comp.key);
        }
      }
    }

    const computedRows: Array<{
      id: string;
      studentId: string;
      totalScore: number;
      letterGrade: string;
      gradePoint: number;
      sanitizedScores: Record<string, number | null>;
    }> = [];

    for (const row of allSubjectGrades) {
      const { sanitizedScores, totalScore } = this.rankingCalculator.computeComponentTotal(
        row.scoresJson as Record<string, any>,
        config.components,
        {
          caMode: config.caMode,
          caWeightTotal: config.caWeightTotal,
          examWeightTotal: config.examWeightTotal,
          activeSlotKeys,
        },
      );
      const band = this.gpaCalculator.resolveGradeBand(
        totalScore,
        config.gradeScale,
        config.gpaScaleMax,
        subject.school.institutionType,
      );
      computedRows.push({
        id: row.id,
        studentId: row.studentId,
        totalScore,
        letterGrade: band.grade,
        gradePoint: band.point,
        sanitizedScores,
      });
    }

    const ranked = this.rankingCalculator.rankStudentsWithTies(
      computedRows.map((r) => ({ studentId: r.studentId, totalScore: r.totalScore })),
      {
        customScale: config.gradeScale,
        scaleMax: config.gpaScaleMax,
        schoolType: subject.school.institutionType,
      },
    );
    const rankedByStudent = new Map(ranked.map((r) => [r.studentId, r]));
    const previousById = new Map(allSubjectGrades.map((g) => [g.id, g]));

    // Only write rows whose scores / totals / grade / position actually changed.
    const changedRows: Array<{
      id: string;
      scoresJson: string;
      totalScore: number;
      letterGrade: string;
      gradePoint: number;
      subjectPosition: number | null;
      subjectOrdinal: string | null;
    }> = [];
    for (const r of computedRows) {
      const rank = rankedByStudent.get(r.studentId);
      const subjectPosition = rank?.positionNumber ?? null;
      const subjectOrdinal = rank?.positionOrdinal ?? null;
      const prev = previousById.get(r.id);
      if (
        prev &&
        prev.totalScore === r.totalScore &&
        prev.letterGrade === r.letterGrade &&
        prev.gradePoint === r.gradePoint &&
        (prev.subjectPosition ?? null) === subjectPosition &&
        (prev.subjectOrdinal ?? null) === subjectOrdinal &&
        flatScoresEqual(prev.scoresJson, r.sanitizedScores)
      ) {
        continue;
      }
      changedRows.push({
        id: r.id,
        scoresJson: JSON.stringify(r.sanitizedScores),
        totalScore: r.totalScore,
        letterGrade: r.letterGrade,
        gradePoint: r.gradePoint,
        subjectPosition,
        subjectOrdinal,
      });
    }

    const nowIso = new Date().toISOString();
    for (const chunk of chunkArray(changedRows, BULK_WRITE_CHUNK)) {
      const values = chunk.map(
        (c) =>
          Prisma.sql`(${c.id}::text, ${c.scoresJson}::jsonb, ${c.totalScore}::double precision, ${c.letterGrade}::text, ${c.gradePoint}::double precision, ${c.subjectPosition}::integer, ${c.subjectOrdinal}::text)`,
      );
      await db.$executeRaw`
        UPDATE "student_subject_grades" AS g SET
          "scoresJson" = v."scoresJson",
          "totalScore" = v."totalScore",
          "letterGrade" = v."letterGrade",
          "gradePoint" = v."gradePoint",
          "subjectPosition" = v."subjectPosition",
          "subjectOrdinal" = v."subjectOrdinal",
          "updatedAt" = ${nowIso}::timestamp(3)
        FROM (VALUES ${Prisma.join(values)})
          AS v("id", "scoresJson", "totalScore", "letterGrade", "gradePoint", "subjectPosition", "subjectOrdinal")
        WHERE g."id" = v."id"`;
    }
  }

  /**
   * Validate + de-duplicate incoming grade entries. Duplicates for the same
   * student collapse exactly like the old sequential upserts did: last scores
   * win, and the last *provided* teacherComment wins.
   */
  private normalizeGradeEntries(entries: SaveGradeEntryInput[]) {
    const byStudent = new Map<
      string,
      { studentId: string; scoresJson: string; comment: { value: string | null } | null }
    >();
    for (const entry of entries) {
      if (!entry || typeof entry.studentId !== 'string' || !entry.studentId) {
        throw new BadRequestException('Each score entry needs a valid studentId.');
      }
      if (entry.scores === null || entry.scores === undefined) {
        throw new BadRequestException(`Scores are missing for student ${entry.studentId}.`);
      }
      const prev = byStudent.get(entry.studentId);
      const comment =
        entry.teacherComment !== undefined
          ? { value: String(entry.teacherComment ?? '').trim() || null }
          : (prev?.comment ?? null);
      byStudent.set(entry.studentId, {
        studentId: entry.studentId,
        scoresJson: JSON.stringify(entry.scores),
        comment,
      });
    }
    return Array.from(byStudent.values());
  }

  /**
   * Upsert raw score entries for one subject+term with set-based
   * INSERT ... ON CONFLICT statements (1 statement per 500 rows and comment mode)
   * instead of one round trip per student. Totals/positions are filled in by
   * recomputeAndRankSubjectTerm right after, inside the same transaction.
   */
  private async bulkUpsertSubjectGradeEntries(
    db: any,
    subject: { id: string; schoolId: string; classId: string },
    termId: string,
    entries: ReturnType<AssessmentsGradingService['normalizeGradeEntries']>,
  ) {
    const nowIso = new Date().toISOString();
    const withComment = entries.filter((e) => e.comment !== null);
    const withoutComment = entries.filter((e) => e.comment === null);

    const run = async (
      group: typeof entries,
      updateComment: boolean,
    ) => {
      for (const chunk of chunkArray(group, BULK_WRITE_CHUNK)) {
        const values = chunk.map(
          (e) =>
            Prisma.sql`(${randomUUID()}::text, ${subject.schoolId}::text, ${termId}::text, ${subject.classId}::text, ${subject.id}::text, ${e.studentId}::text, ${e.scoresJson}::jsonb, 0, 'F', 0, ${e.comment?.value ?? null}::text, ${nowIso}::timestamp(3), ${nowIso}::timestamp(3))`,
        );
        await db.$executeRaw`
          INSERT INTO "student_subject_grades"
            ("id", "schoolId", "termId", "classId", "subjectId", "studentId", "scoresJson",
             "totalScore", "letterGrade", "gradePoint", "teacherComment", "createdAt", "updatedAt")
          VALUES ${Prisma.join(values)}
          ON CONFLICT ("termId", "subjectId", "studentId") DO UPDATE SET
            "scoresJson" = EXCLUDED."scoresJson",
            ${updateComment ? Prisma.sql`"teacherComment" = EXCLUDED."teacherComment",` : Prisma.empty}
            "updatedAt" = EXCLUDED."updatedAt"`;
      }
    };

    await run(withComment, true);
    await run(withoutComment, false);
  }

  /**
   * Teacher Gradebook Sheet for a specific Subject + Academic Term
   */
  async getSubjectGradebook(userId: string, subjectId: string, termId?: string) {
    const subject = await this.verifySubjectAccess(userId, subjectId);
    return this.buildSubjectGradebook(userId, subject, termId);
  }

  private async buildSubjectGradebook(
    userId: string,
    subject: Awaited<ReturnType<AssessmentsGradingService['verifySubjectAccess']>>,
    termId?: string,
    known?: { isAdmin?: boolean },
  ) {
    const [{ term, terms, sessions: schoolSessions, activeTerm }, isAdmin] =
      await Promise.all([
        this.resolveTermForSchool(subject.schoolId, termId),
        known?.isAdmin !== undefined
          ? Promise.resolve(known.isAdmin)
          : this.isUserSchoolAdmin(userId, subject.schoolId),
      ]);
    const canEdit =
      !term.isClosed && (isAdmin || term.isEnabled || term.isCurrent);
    const config = await this.resolveAssessmentConfig(
      subject.schoolId,
      subject.id,
      subject.school.institutionType,
    );

    const [enrolledStudents, existingGrades, sessions, availableCbts] = await Promise.all([
      this.getStudentsForClassTerm(
        subject.schoolId,
        subject.classId,
        term.id,
        activeTerm.id,
      ),
      this.prisma.studentSubjectGrade.findMany({
        where: { termId: term.id, subjectId: subject.id },
      }),
      this.prisma.attendanceSession.findMany({
        where: { subjectId: subject.id },
        include: {
          records: { select: { studentId: true, status: true } },
        },
      }),
      this.prisma.quiz.findMany({
        where: {
          schoolId: subject.schoolId,
          OR: [
            { subjectId: subject.id },
            { classId: subject.classId, isClassCbt: true },
          ],
        },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          title: true,
          courseCode: true,
          totalPossibleMarks: true,
          createdAt: true,
          _count: { select: { cbtSubmissions: true } },
        },
      }),
    ]);

    const gradeByStudent = new Map(existingGrades.map((g) => [g.studentId, g]));
    const totalLectures = sessions.length;

    const rows = enrolledStudents.map((student) => {
      const saved = gradeByStudent.get(student.studentId);
      let attendedCount = 0;
      if (totalLectures > 0) {
        for (const s of sessions) {
          const rec = s.records.find((r) => r.studentId === student.studentId);
          if (rec && (rec.status === 'PRESENT' || rec.status === 'LATE' || rec.status === 'EXCUSED')) {
            attendedCount += 1;
          }
        }
      }
      const attendancePercent =
        totalLectures > 0 ? Math.round((attendedCount / totalLectures) * 100) : 100;

      const scoresMap: Record<string, number> = {};
      if (saved) {
        const savedJson = (saved.scoresJson as Record<string, any>) ?? {};
        for (const comp of config.components) {
          if (savedJson[comp.key] !== undefined && savedJson[comp.key] !== null) {
            scoresMap[comp.key] = Number(savedJson[comp.key]);
          }
        }
      }

      return {
        studentId: student.studentId,
        fullName: student.fullName,
        matricOrAdmissionNo: student.matricOrAdmissionNo,
        avatarUrl: student.avatarUrl,
        attendancePercent,
        scores: scoresMap,
        totalScore: saved?.totalScore ?? 0,
        letterGrade: saved?.letterGrade ?? '-',
        gradePoint: saved?.gradePoint ?? 0,
        subjectPosition: saved?.subjectPosition ?? null,
        subjectOrdinal: saved?.subjectOrdinal ?? null,
        teacherComment: saved?.teacherComment ?? '',
        hasSavedRecord: Boolean(saved),
      };
    });

    const gradedScores = rows.filter((r) => r.hasSavedRecord).map((r) => r.totalScore);
    const classAverage =
      gradedScores.length > 0
        ? Math.round(
            (gradedScores.reduce((a, b) => a + b, 0) / gradedScores.length) * 100,
          ) / 100
        : 0;

    return {
      subject: {
        id: subject.id,
        name: subject.name,
        courseCode: subject.courseCode,
        creditUnits: subject.creditUnits,
        classId: subject.classId,
        className: subject.schoolClass.name,
        schoolId: subject.schoolId,
        schoolName: subject.school.name,
        schoolLogoUrl: subject.school.logoUrl ?? null,
        institutionType: subject.school.institutionType,
        isTertiary: this.isTertiaryInstitution(subject.school.institutionType),
      },
      term,
      terms,
      sessions: schoolSessions,
      canEdit,
      config,
      stats: {
        totalStudents: rows.length,
        gradedCount: gradedScores.length,
        classAverage,
        highestScore: gradedScores.length > 0 ? Math.max(...gradedScores) : 0,
      },
      availableCbts: availableCbts.map((q) => ({
        id: q.id,
        title: q.title,
        courseCode: q.courseCode,
        totalPossibleMarks: q.totalPossibleMarks,
        submissionCount: q._count.cbtSubmissions,
        createdAt: q.createdAt,
      })),
      students: rows,
    };
  }

  /**
   * Bulk Save / Upsert Scores for a Subject + Recompute Subject Positions & Class Broadsheet
   */
  async saveSubjectGrades(
    userId: string,
    subjectId: string,
    dto: { termId?: string; entries: SaveGradeEntryInput[] },
  ) {
    const subject = await this.verifySubjectAccess(userId, subjectId);
    const { term } = await this.resolveTermForSchool(subject.schoolId, dto.termId);
    const [{ isAdmin }, config] = await Promise.all([
      this.assertTermEditableForUser(userId, subject.schoolId, term.id),
      this.resolveAssessmentConfig(
        subject.schoolId,
        subject.id,
        subject.school.institutionType,
      ),
    ]);

    if (!Array.isArray(dto.entries) || dto.entries.length === 0) {
      throw new BadRequestException('No student score entries provided.');
    }
    const entries = this.normalizeGradeEntries(dto.entries);

    // Baseline must be taken before the write; it is a no-op (no queries) once
    // this school/term/class already has a baseline in memory.
    await this.liveRankings.captureBaselineSnapshot(subject.schoolId, term.id, {
      classId: subject.classId,
    });

    await this.prisma.$transaction(async (tx) => {
      await this.bulkUpsertSubjectGradeEntries(tx, subject, term.id, entries);

      // Evaluate totals with optional/unused CA slot awareness + tie-aware ranking across cohort
      await this.recomputeAndRankSubjectTerm(tx, subject, term.id, config);
    });

    // Keep class TerminalReportCard broadsheet & GPA/CGPA synchronized
    // (kept synchronous: report cards / student results read these rows right after a save).
    await this.computeClassBroadsheetAndPositions(subject.classId, term.id, userId);

    const updated = await this.buildSubjectGradebook(userId, subject, term.id, { isAdmin });

    // Broadcast real-time SofaScore-style live ranking updates via WebSocket.
    // Scheduled last so it runs after the response is sent (it rebuilds the
    // whole school dataset and nothing in the response depends on it).
    const broadcastParams = {
      schoolId: subject.schoolId,
      termId: term.id,
      eventType: 'GRADES_SAVED' as const,
      subjectId: subject.id,
      subjectName: subject.name,
      classId: subject.classId,
      className: subject.schoolClass?.name,
      updatedCount: dto.entries.length,
    };
    this.runAfterResponse('liveRankings.broadcastScoreMutation(GRADES_SAVED)', () =>
      this.liveRankings.broadcastScoreMutation(broadcastParams),
    );

    return {
      message: `Saved ${dto.entries.length} student grade(s) and updated class positions.`,
      ...updated,
    };
  }

  /**
   * 1-Tap Import CBT Quiz Scores into a Target CA Component
   */
  async importCbtScoresToGradebook(
    userId: string,
    subjectId: string,
    dto: { quizId: string; targetComponentKey?: string; termId?: string },
  ) {
    const subject = await this.verifySubjectAccess(userId, subjectId);
    const { term } = await this.resolveTermForSchool(subject.schoolId, dto.termId);
    await this.assertTermEditableForUser(userId, subject.schoolId, term.id);
    const config = await this.resolveAssessmentConfig(
      subject.schoolId,
      subject.id,
      subject.school.institutionType,
    );

    const quiz = await this.prisma.quiz.findUnique({
      where: { id: dto.quizId },
      include: {
        cbtSubmissions: true,
      },
    });

    if (!quiz) {
      throw new NotFoundException('CBT Quiz not found.');
    }

    if (quiz.schoolId && quiz.schoolId !== subject.schoolId) {
      throw new ForbiddenException('CBT Quiz belongs to another institution.');
    }

    const targetComp =
      config.components.find((c) => c.key === dto.targetComponentKey) ||
      config.components.find((c) => c.key === 'ca2') ||
      config.components.find((c) => c.key !== 'exam') ||
      config.components[0];

    if (!targetComp) {
      throw new BadRequestException('No target assessment component available.');
    }

    if (quiz.cbtSubmissions.length === 0) {
      throw new BadRequestException('No student CBT submissions found for this quiz yet.');
    }

    const existingGrades = await this.prisma.studentSubjectGrade.findMany({
      where: { termId: term.id, subjectId: subject.id },
    });
    const existingByStudent = new Map(existingGrades.map((g) => [g.studentId, g]));

    const entries: SaveGradeEntryInput[] = quiz.cbtSubmissions.map((sub) => {
      const prevScores = {
        ...((existingByStudent.get(sub.studentId)?.scoresJson as Record<string, number>) ?? {}),
      };
      const scaled =
        Math.round(((Number(sub.percentage) || 0) / 100) * targetComp.maxScore * 10) / 10;
      prevScores[targetComp.key] = scaled;
      return {
        studentId: sub.studentId,
        scores: prevScores,
      };
    });

    const result = await this.saveSubjectGrades(userId, subjectId, {
      termId: term.id,
      entries,
    });

    return {
      ...result,
      importedCount: entries.length,
      importedIntoComponent: targetComp,
      message: `Imported ${entries.length} CBT score(s) into "${targetComp.label}" (max ${targetComp.maxScore}) and updated rankings.`,
    };
  }

  /**
   * Compute Master Class Broadsheet (Secondary 1st/2nd/3rd) + Senate Summary (Tertiary GPA/CGPA)
   */
  async computeClassBroadsheetAndPositions(
    classId: string,
    termId?: string,
    userId?: string,
    opts?: { finalize?: boolean },
  ) {
    const schoolClass = await this.verifyClassAccess(userId, classId);
    const { term, terms, sessions, activeTerm } = await this.resolveTermForSchool(
      schoolClass.schoolId,
      termId,
    );
    const isAdmin = await this.isUserSchoolAdmin(userId, schoolClass.schoolId);
    const canEdit =
      !term.isClosed && (isAdmin || term.isEnabled || term.isCurrent);
    const config = await this.resolveAssessmentConfig(
      schoolClass.schoolId,
      undefined,
      schoolClass.school.institutionType,
    );
    const isTertiary = this.isTertiaryInstitution(schoolClass.school.institutionType);

    const enrolledStudents = await this.getStudentsForClassTerm(
      schoolClass.schoolId,
      schoolClass.id,
      term.id,
      activeTerm.id,
    );
    const studentIds = enrolledStudents.map((s) => s.studentId);

    const [termGrades, allStudentGrades, classAttendanceSessions, existingReportCards] =
      await Promise.all([
        this.prisma.studentSubjectGrade.findMany({
          where: { termId: term.id, classId: schoolClass.id },
          include: {
            subject: { select: { id: true, creditUnits: true } },
          },
        }),
        studentIds.length > 0
          ? this.prisma.studentSubjectGrade.findMany({
              where: {
                schoolId: schoolClass.schoolId,
                studentId: { in: studentIds },
              },
              include: {
                subject: { select: { id: true, creditUnits: true } },
              },
            })
          : Promise.resolve([]),
        this.prisma.attendanceSession.findMany({
          where: { classId: schoolClass.id },
          include: {
            records: { select: { studentId: true, status: true } },
          },
        }),
        this.prisma.terminalReportCard.findMany({
          where: { termId: term.id, classId: schoolClass.id },
        }),
      ]);

    const reportCardByStudent = new Map(
      existingReportCards.map((rc) => [rc.studentId, rc]),
    );
    const minAttendanceCutoff =
      schoolClass.school.defaultMinAttendancePercent ?? 75;
    const totalClassSessions = classAttendanceSessions.length;

    // Build preliminary student aggregates
    const preliminary = enrolledStudents.map((student) => {
      const studentTermGrades = termGrades.filter(
        (g) => g.studentId === student.studentId,
      );
      const studentCumulativeGrades = allStudentGrades.filter(
        (g) => g.studentId === student.studentId,
      );

      const subjectScores: Record<
        string,
        {
          totalScore: number;
          letterGrade: string;
          gradePoint: number;
          subjectPosition: number | null;
          subjectOrdinal: string | null;
        }
      > = {};

      let totalScoreSum = 0;
      for (const g of studentTermGrades) {
        totalScoreSum += Number(g.totalScore) || 0;
        subjectScores[g.subjectId] = {
          totalScore: g.totalScore,
          letterGrade: g.letterGrade,
          gradePoint: g.gradePoint,
          subjectPosition: g.subjectPosition,
          subjectOrdinal: g.subjectOrdinal,
        };
      }

      const gradedCount = studentTermGrades.length;
      const overallAverage =
        gradedCount > 0
          ? Math.round((totalScoreSum / gradedCount) * 100) / 100
          : 0;

      const termGpaSummary = this.gpaCalculator.calculateTermGpa(
        studentTermGrades.map((g) => ({
          creditUnits: g.subject?.creditUnits ?? 1,
          totalScore: g.totalScore,
          gradePoint: g.gradePoint,
        })),
        config.gpaScaleMax,
      );

      const cumulativeSummary = this.gpaCalculator.calculateCumulativeCgpa(
        studentCumulativeGrades.map((g) => ({
          creditUnits: g.subject?.creditUnits ?? 1,
          totalScore: g.totalScore,
          gradePoint: g.gradePoint,
        })),
        config.gpaScaleMax,
      );

      let attendedCount = 0;
      if (totalClassSessions > 0) {
        for (const sess of classAttendanceSessions) {
          const rec = sess.records.find((r) => r.studentId === student.studentId);
          if (rec && (rec.status === 'PRESENT' || rec.status === 'LATE' || rec.status === 'EXCUSED')) {
            attendedCount += 1;
          }
        }
      }
      const attendancePercent =
        totalClassSessions > 0
          ? Math.round((attendedCount / totalClassSessions) * 100)
          : 100;

      return {
        student,
        gradedCount,
        subjectScores,
        totalScore: Math.round(totalScoreSum * 100) / 100,
        overallAverage,
        termGpaSummary,
        cumulativeSummary,
        attendancePercent,
        examEligible: attendancePercent >= minAttendanceCutoff,
      };
    });

    // Rank graded students for Secondary/Primary overall class position (1st, 2nd, 3rd with ties)
    const gradedCandidates = preliminary
      .filter((p) => p.gradedCount > 0)
      .map((p) => ({
        studentId: p.student.studentId,
        totalScore: p.overallAverage,
      }));

    const overallRanked = this.rankingCalculator.rankStudentsWithTies(gradedCandidates, {
      customScale: config.gradeScale,
      scaleMax: config.gpaScaleMax,
      schoolType: schoolClass.school.institutionType,
    });
    const overallRankByStudent = new Map(overallRanked.map((r) => [r.studentId, r]));

    // Persist TerminalReportCard + StudentProfile CGPA snapshot.
    // Set-based writes (1 INSERT..ON CONFLICT + 1 UPDATE..FROM VALUES per 500
    // students) in one atomic batch, instead of 2 round trips per student.
    // Same values as the old per-row upsert/updateMany; last entry per student wins.
    const reportCardWrites = new Map<
      string,
      {
        studentId: string;
        totalScore: number;
        overallAverage: number;
        gpa: number | null;
        cgpa: number | null;
        overallPosition: number | null;
        overallOrdinal: string | null;
        attendancePercent: number;
        examEligible: boolean;
        published: boolean;
        profileCgpa: number;
        profileTotalCredits: number;
      }
    >();
    for (const item of preliminary) {
      const rank = overallRankByStudent.get(item.student.studentId);
      const existingRc = reportCardByStudent.get(item.student.studentId);
      reportCardWrites.set(item.student.studentId, {
        studentId: item.student.studentId,
        totalScore: item.totalScore,
        overallAverage: item.overallAverage,
        gpa: item.gradedCount > 0 ? item.termGpaSummary.gpa : null,
        cgpa: item.cumulativeSummary.totalUnits > 0 ? item.cumulativeSummary.gpa : null,
        overallPosition: rank?.positionNumber ?? null,
        overallOrdinal: rank?.positionOrdinal ?? null,
        attendancePercent: item.attendancePercent,
        examEligible: item.examEligible,
        published: existingRc?.published ?? false,
        profileCgpa: item.cumulativeSummary.gpa,
        profileTotalCredits: item.cumulativeSummary.totalUnits,
      });
    }
    const writeRows = Array.from(reportCardWrites.values());
    // A closed term's report cards / CGPA snapshot were finalized when it was
    // closed: reads must not overwrite them (only finalization itself writes).
    const persistSnapshot = !term.isClosed || Boolean(opts?.finalize);
    if (persistSnapshot && writeRows.length > 0) {
      const nowIso = new Date().toISOString();
      const ops: Prisma.PrismaPromise<number>[] = [];
      for (const chunk of chunkArray(writeRows, BULK_WRITE_CHUNK)) {
        const rcValues = chunk.map(
          (r) =>
            Prisma.sql`(${randomUUID()}::text, ${schoolClass.schoolId}::text, ${term.id}::text, ${schoolClass.id}::text, ${r.studentId}::text, ${r.totalScore}::double precision, ${r.overallAverage}::double precision, ${r.gpa}::double precision, ${r.cgpa}::double precision, ${r.overallPosition}::integer, ${r.overallOrdinal}::text, ${r.attendancePercent}::double precision, ${r.examEligible}::boolean, ${r.published}::boolean, ${nowIso}::timestamp(3), ${nowIso}::timestamp(3))`,
        );
        ops.push(this.prisma.$executeRaw`
          INSERT INTO "terminal_report_cards"
            ("id", "schoolId", "termId", "classId", "studentId", "totalScore", "overallAverage",
             "gpa", "cgpa", "overallPosition", "overallOrdinal", "attendancePercent",
             "examEligible", "published", "createdAt", "updatedAt")
          VALUES ${Prisma.join(rcValues)}
          ON CONFLICT ("termId", "classId", "studentId") DO UPDATE SET
            "totalScore" = EXCLUDED."totalScore",
            "overallAverage" = EXCLUDED."overallAverage",
            "gpa" = EXCLUDED."gpa",
            "cgpa" = EXCLUDED."cgpa",
            "overallPosition" = EXCLUDED."overallPosition",
            "overallOrdinal" = EXCLUDED."overallOrdinal",
            "attendancePercent" = EXCLUDED."attendancePercent",
            "examEligible" = EXCLUDED."examEligible",
            "updatedAt" = EXCLUDED."updatedAt"`);

        const profileValues = chunk.map(
          (r) =>
            Prisma.sql`(${r.studentId}::text, ${r.profileCgpa}::double precision, ${r.profileTotalCredits}::integer)`,
        );
        ops.push(this.prisma.$executeRaw`
          UPDATE "student_profiles" AS sp SET
            "cgpa" = v."cgpa",
            "totalCredits" = v."totalCredits",
            "updatedAt" = ${nowIso}::timestamp(3)
          FROM (VALUES ${Prisma.join(profileValues)}) AS v("userId", "cgpa", "totalCredits")
          WHERE sp."userId" = v."userId"`);
      }
      await this.prisma.$transaction(ops);
    }

    // Assemble sorted rows (by rank, then GPA, then name)
    const rows = preliminary
      .map((item) => {
        const rank = overallRankByStudent.get(item.student.studentId);
        const existingRc = reportCardByStudent.get(item.student.studentId);
        // Closed term: show the stored (finalized) snapshot values.
        const frozen = !persistSnapshot && existingRc ? existingRc : null;
        return {
          studentId: item.student.studentId,
          fullName: item.student.fullName,
          matricOrAdmissionNo: item.student.matricOrAdmissionNo,
          avatarUrl: item.student.avatarUrl,
          gradedCount: item.gradedCount,
          totalScore: frozen ? frozen.totalScore : item.totalScore,
          overallAverage: frozen ? frozen.overallAverage : item.overallAverage,
          overallPosition: frozen ? frozen.overallPosition : (rank?.positionNumber ?? null),
          overallOrdinal: frozen ? frozen.overallOrdinal : (rank?.positionOrdinal ?? null),
          gpa: frozen?.gpa ?? (item.gradedCount > 0 ? item.termGpaSummary.gpa : 0),
          cgpa: frozen?.cgpa ?? item.cumulativeSummary.gpa,
          termUnits: item.termGpaSummary.totalUnits,
          cumulativeUnits: item.cumulativeSummary.totalUnits,
          totalQualityPoints: item.termGpaSummary.totalQualityPoints,
          // Universities use degree classes; primary/secondary use school words.
          standing: isTertiary
            ? item.cumulativeSummary.standing
            : this.gpaCalculator.resolveSchoolStanding(
                item.overallAverage,
                item.gradedCount > 0,
              ),
          attendancePercent: frozen ? frozen.attendancePercent : item.attendancePercent,
          examEligible: frozen ? frozen.examEligible : item.examEligible,
          teacherRemark: existingRc?.teacherRemark ?? null,
          principalRemark: existingRc?.principalRemark ?? null,
          published: existingRc?.published ?? false,
          subjectScores: item.subjectScores,
        };
      })
      .sort((a, b) => {
        if (a.overallPosition !== null && b.overallPosition !== null) {
          return a.overallPosition - b.overallPosition;
        }
        if (a.overallPosition !== null) return -1;
        if (b.overallPosition !== null) return 1;
        return a.fullName.localeCompare(b.fullName);
      });

    const gradedRows = rows.filter((r) => r.gradedCount > 0);
    const classAverage =
      gradedRows.length > 0
        ? Math.round(
            (gradedRows.reduce((acc, r) => acc + r.overallAverage, 0) / gradedRows.length) *
              100,
          ) / 100
        : 0;
    const passedCount = gradedRows.filter((r) => r.overallAverage >= 40).length;
    const passRate =
      gradedRows.length > 0 ? Math.round((passedCount / gradedRows.length) * 100) : 0;

    return {
      school: {
        id: schoolClass.school.id,
        name: schoolClass.school.name,
        institutionType: schoolClass.school.institutionType,
        logoUrl: schoolClass.school.logoUrl ?? null,
        isTertiary,
      },
      schoolClass: {
        id: schoolClass.id,
        name: schoolClass.name,
        levelCode: schoolClass.levelCode,
        departmentName: schoolClass.department?.name ?? null,
      },
      term,
      terms,
      sessions,
      canEdit,
      gpaScaleMax: config.gpaScaleMax,
      subjects: schoolClass.subjects.map((s) => ({
        id: s.id,
        name: s.name,
        courseCode: s.courseCode,
        creditUnits: s.creditUnits,
      })),
      stats: {
        totalStudents: rows.length,
        gradedStudents: gradedRows.length,
        classAverage,
        passRate,
        highestAverage:
          gradedRows.length > 0 ? Math.max(...gradedRows.map((r) => r.overallAverage)) : 0,
        highestGpa: gradedRows.length > 0 ? Math.max(...gradedRows.map((r) => r.gpa)) : 0,
        publishedCount: rows.filter((r) => r.published).length,
        allPublished: rows.length > 0 && rows.every((r) => r.published),
      },
      rows,
    };
  }

  /**
   * Draft Editable AI Teacher/Adviser & Principal/HOD Remarks for one student
   */
  async draftStudentReportCardRemarks(
    userId: string,
    classId: string,
    studentId: string,
    dto: {
      termId?: string;
      tone?: 'ENCOURAGING' | 'FORMAL' | 'CONSTRUCTIVE';
      saveImmediately?: boolean;
    },
  ) {
    const broadsheet = await this.computeClassBroadsheetAndPositions(
      classId,
      dto.termId,
      userId,
    );
    const row = broadsheet.rows.find((r) => r.studentId === studentId);
    if (!row) {
      throw new NotFoundException('Student not found in this class broadsheet.');
    }

    const scoredSubjects = broadsheet.subjects
      .map((s) => ({
        label: `${s.courseCode} (${s.name})`,
        score: row.subjectScores[s.id]?.totalScore,
      }))
      .filter((s): s is { label: string; score: number } => typeof s.score === 'number')
      .sort((a, b) => b.score - a.score);

    const strongestSubjects = scoredSubjects.slice(0, 2).map((s) => s.label);
    const weakestSubjects =
      scoredSubjects.length > 2
        ? scoredSubjects.slice(-2).map((s) => s.label)
        : [];

    const draft = await this.remarksAi.draftReportCardRemarks({
      studentName: row.fullName,
      overallPercentage: row.overallAverage,
      classPosition: row.overallOrdinal || 'Ranked',
      attendancePercentage: row.attendancePercent,
      strongestSubjects,
      weakestSubjects,
      isTertiary: broadsheet.school.isTertiary,
      gpa: row.gpa,
      cgpa: row.cgpa,
      gpaScaleMax: broadsheet.gpaScaleMax,
      standing: row.standing,
      tone: dto.tone,
    });

    if (dto.saveImmediately) {
      await this.assertTermEditableForUser(
        userId,
        broadsheet.school.id,
        broadsheet.term.id,
      );
      await this.prisma.terminalReportCard.updateMany({
        where: {
          classId,
          termId: broadsheet.term.id,
          studentId,
        },
        data: {
          teacherRemark: draft.teacherRemarkDraft,
          principalRemark: draft.principalRemarkDraft,
        },
      });
    }

    return {
      studentId,
      termId: broadsheet.term.id,
      ...draft,
    };
  }

  /**
   * Save manually edited Teacher / Principal remarks on a student's TerminalReportCard
   */
  async updateStudentReportCardRemarks(
    userId: string,
    classId: string,
    studentId: string,
    dto: {
      termId?: string;
      teacherRemark?: string | null;
      principalRemark?: string | null;
    },
  ) {
    const schoolClass = await this.verifyClassAccess(userId, classId);
    const { term } = await this.resolveTermForSchool(schoolClass.schoolId, dto.termId);
    await this.assertTermEditableForUser(userId, schoolClass.schoolId, term.id);

    const updateData: { teacherRemark?: string | null; principalRemark?: string | null } = {};
    if (dto.teacherRemark !== undefined) {
      updateData.teacherRemark = dto.teacherRemark?.trim() || null;
    }
    if (dto.principalRemark !== undefined) {
      updateData.principalRemark = dto.principalRemark?.trim() || null;
    }

    const card = await this.prisma.terminalReportCard.upsert({
      where: {
        termId_classId_studentId: {
          termId: term.id,
          classId,
          studentId,
        },
      },
      create: {
        schoolId: schoolClass.schoolId,
        termId: term.id,
        classId,
        studentId,
        ...updateData,
      },
      update: updateData,
    });

    return {
      message: 'Report card remarks saved.',
      termId: term.id,
      studentId,
      teacherRemark: card.teacherRemark,
      principalRemark: card.principalRemark,
    };
  }

  /**
   * Bulk AI-draft missing remarks across an entire class for fast end-of-term prep
   */
  async draftAllMissingClassRemarks(
    userId: string,
    classId: string,
    dto: { termId?: string; overwriteExisting?: boolean; tone?: 'ENCOURAGING' | 'FORMAL' | 'CONSTRUCTIVE' },
  ) {
    const broadsheet = await this.computeClassBroadsheetAndPositions(
      classId,
      dto.termId,
      userId,
    );
    await this.assertTermEditableForUser(
      userId,
      broadsheet.school.id,
      broadsheet.term.id,
    );

    const targets = broadsheet.rows.filter(
      (r) =>
        r.gradedCount > 0 &&
        (dto.overwriteExisting || !r.teacherRemark || !r.principalRemark),
    );

    let updatedCount = 0;
    for (const row of targets) {
      const scoredSubjects = broadsheet.subjects
        .map((s) => ({
          label: s.name || s.courseCode,
          score: row.subjectScores[s.id]?.totalScore,
        }))
        .filter((s): s is { label: string; score: number } => typeof s.score === 'number')
        .sort((a, b) => b.score - a.score);

      const draft = await this.remarksAi.draftReportCardRemarks({
        studentName: row.fullName,
        overallPercentage: row.overallAverage,
        classPosition: row.overallOrdinal || 'Ranked',
        attendancePercentage: row.attendancePercent,
        strongestSubjects: scoredSubjects.slice(0, 2).map((s) => s.label),
        weakestSubjects: scoredSubjects.length > 2 ? scoredSubjects.slice(-2).map((s) => s.label) : [],
        isTertiary: broadsheet.school.isTertiary,
        gpa: row.gpa,
        cgpa: row.cgpa,
        gpaScaleMax: broadsheet.gpaScaleMax,
        standing: row.standing,
        tone: dto.tone,
      });

      await this.prisma.terminalReportCard.updateMany({
        where: { classId, termId: broadsheet.term.id, studentId: row.studentId },
        data: {
          teacherRemark: dto.overwriteExisting
            ? draft.teacherRemarkDraft
            : row.teacherRemark || draft.teacherRemarkDraft,
          principalRemark: dto.overwriteExisting
            ? draft.principalRemarkDraft
            : row.principalRemark || draft.principalRemarkDraft,
        },
      });
      updatedCount += 1;
    }

    return {
      message: `Drafted AI remarks for ${updatedCount} student(s) in ${broadsheet.schoolClass.name}.`,
      updatedCount,
      termId: broadsheet.term.id,
    };
  }

  /**
   * Fetch single student's official report card / semester transcript data (for PDF generation)
   */
  async getStudentReportCardForClass(
    userId: string,
    classId: string,
    studentId: string,
    termId?: string,
  ) {
    const broadsheet = await this.computeClassBroadsheetAndPositions(
      classId,
      termId,
      userId,
    );
    const row = broadsheet.rows.find((r) => r.studentId === studentId);
    if (!row) {
      throw new NotFoundException('Student report card not found in this class.');
    }

    const [
      schoolMeta,
      studentUser,
      subjectGrades,
      allClassGrades,
      classSubjects,
      reportCardRec,
      resolvedConfig,
      attendanceBreakdownMap,
    ] = await Promise.all([
      this.prisma.school.findUnique({
        where: { id: broadsheet.school.id },
        select: {
          id: true,
          name: true,
          institutionType: true,
          logoUrl: true,
          primaryColor: true,
          address: true,
          contactEmail: true,
          contactPhone: true,
        },
      }),
      this.prisma.user.findUnique({
        where: { id: studentId },
        select: {
          id: true,
          fullName: true,
          email: true,
          avatarUrl: true,
          loginId: true,
          studentCode: true,
          studentProfile: {
            select: { matricOrAdmissionNo: true, level: true },
          },
        },
      }),
      this.prisma.studentSubjectGrade.findMany({
        where: {
          studentId,
          termId: broadsheet.term.id,
          classId,
        },
        include: {
          subject: {
            select: { id: true, name: true, courseCode: true, creditUnits: true },
          },
        },
        orderBy: { subject: { name: 'asc' } },
      }),
      this.prisma.studentSubjectGrade.groupBy({
        by: ['subjectId'],
        where: { classId, termId: broadsheet.term.id },
        _avg: { totalScore: true },
      }),
      this.prisma.schoolSubject.findMany({
        where: { schoolId: broadsheet.school.id, classId },
        select: { id: true, name: true, courseCode: true, creditUnits: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.terminalReportCard.findUnique({
        where: {
          termId_classId_studentId: {
            termId: broadsheet.term.id,
            classId,
            studentId,
          },
        },
        select: { traitRatingsJson: true },
      }),
      this.resolveAssessmentConfig(
        broadsheet.school.id,
        undefined,
        broadsheet.school.institutionType,
        broadsheet.term.id,
      ),
      this.computeClassAttendanceBreakdown(
        broadsheet.school.id,
        classId,
        broadsheet.term.id,
        [studentId],
      ),
    ]);

    const classAvgBySubj = new Map<string, number>(
      allClassGrades.map((g) => [
        g.subjectId,
        Math.round((Number(g._avg?.totalScore) || 0) * 10) / 10,
      ]),
    );
    const normalizedTraitRatings = normalizeStudentTraitRatings(
      reportCardRec?.traitRatingsJson,
    );
    const autoAttendance = attendanceBreakdownMap.get(studentId) ?? {
      present: 0,
      late: 0,
      absent: 0,
      excused: 0,
      totalMarkedDays: 0,
    };
    const traitRatings = {
      ...normalizedTraitRatings,
      daysPresent: normalizedTraitRatings.daysPresent ?? autoAttendance.present,
      daysLate: normalizedTraitRatings.daysLate ?? autoAttendance.late,
      daysAbsent: normalizedTraitRatings.daysAbsent ?? autoAttendance.absent,
      daysExcused: normalizedTraitRatings.daysExcused ?? autoAttendance.excused,
      attendanceAuto: autoAttendance,
    };

    const resolvedUniqueId =
      studentUser?.studentProfile?.matricOrAdmissionNo ||
      studentUser?.loginId ||
      studentUser?.studentCode ||
      row.matricOrAdmissionNo;

    return {
      school: {
        ...broadsheet.school,
        logoUrl: schoolMeta?.logoUrl ?? null,
        primaryColor: schoolMeta?.primaryColor ?? '#4338CA',
        address: schoolMeta?.address ?? null,
        contactEmail: schoolMeta?.contactEmail ?? null,
        contactPhone: schoolMeta?.contactPhone ?? null,
      },
      schoolClass: {
        ...broadsheet.schoolClass,
        totalStudents: broadsheet.stats.totalStudents,
        classAverage: broadsheet.stats.classAverage,
      },
      term: broadsheet.term,
      gpaScaleMax: broadsheet.gpaScaleMax,
      assessmentConfig: {
        caMode: resolvedConfig.caMode,
        caWeightTotal: resolvedConfig.caWeightTotal,
        examWeightTotal: resolvedConfig.examWeightTotal,
        components: resolvedConfig.components,
        gradeScale: resolvedConfig.gradeScale,
        traitsConfig: resolvedConfig.traitsConfig,
        reportCardMeta: resolvedConfig.reportCardMeta,
      },
      traitRatings,
      student: {
        studentId,
        fullName: studentUser?.fullName || row.fullName,
        email: studentUser?.email || null,
        avatarUrl: studentUser?.avatarUrl ?? row.avatarUrl ?? null,
        matricOrAdmissionNo: resolvedUniqueId,
        loginId: studentUser?.loginId ?? null,
        studentCode: studentUser?.studentCode ?? null,
        level: studentUser?.studentProfile?.level || broadsheet.schoolClass.levelCode || null,
      },
      summary: {
        totalScore: row.totalScore,
        overallAverage: row.overallAverage,
        overallPosition: row.overallPosition,
        overallOrdinal: row.overallOrdinal,
        gpa: row.gpa,
        cgpa: row.cgpa,
        termUnits: row.termUnits,
        cumulativeUnits: row.cumulativeUnits,
        totalQualityPoints: row.totalQualityPoints,
        standing: row.standing,
        attendancePercent: row.attendancePercent,
        examEligible: row.examEligible,
        teacherRemark: row.teacherRemark ?? null,
        principalRemark: row.principalRemark ?? null,
        published: row.published,
      },
      subjectGrades: (() => {
        const gradeBySubj = new Map(subjectGrades.map((sg) => [sg.subjectId, sg]));
        const merged = classSubjects.map((subj) => {
          const sg = gradeBySubj.get(subj.id);
          if (sg) {
            return {
              subjectId: sg.subjectId,
              name: sg.subject.name,
              courseCode: sg.subject.courseCode,
              creditUnits: sg.subject.creditUnits,
              scoresJson: sg.scoresJson,
              totalScore: sg.totalScore,
              classAverage: classAvgBySubj.get(sg.subjectId) ?? null,
              letterGrade: sg.letterGrade,
              gradePoint: sg.gradePoint,
              subjectPosition: sg.subjectPosition,
              subjectOrdinal: sg.subjectOrdinal,
              teacherComment: sg.teacherComment,
              isRecorded: true,
            };
          }
          return {
            subjectId: subj.id,
            name: subj.name,
            courseCode: subj.courseCode,
            creditUnits: subj.creditUnits,
            scoresJson: {},
            totalScore: null,
            classAverage: classAvgBySubj.get(subj.id) ?? null,
            letterGrade: null,
            gradePoint: null,
            subjectPosition: null,
            subjectOrdinal: null,
            teacherComment: null,
            isRecorded: false,
          };
        });
        const classSubjIds = new Set(classSubjects.map((s) => s.id));
        for (const sg of subjectGrades) {
          if (!classSubjIds.has(sg.subjectId)) {
            merged.push({
              subjectId: sg.subjectId,
              name: sg.subject.name,
              courseCode: sg.subject.courseCode,
              creditUnits: sg.subject.creditUnits,
              scoresJson: sg.scoresJson,
              totalScore: sg.totalScore,
              classAverage: classAvgBySubj.get(sg.subjectId) ?? null,
              letterGrade: sg.letterGrade,
              gradePoint: sg.gradePoint,
              subjectPosition: sg.subjectPosition,
              subjectOrdinal: sg.subjectOrdinal,
              teacherComment: sg.teacherComment,
              isRecorded: true,
            });
          }
        }
        return merged;
      })(),
    };
  }

  /**
   * Fetch School's Configurable Qualities / Affective & Psychomotor Traits +
   * Student Ratings in a Class (so Teachers can tick & grade students per quality).
   */
  async getClassTraitRatings(
    userId: string,
    classId: string,
    termId?: string,
  ) {
    const schoolClass = await this.verifyClassAccess(userId, classId);
    const { term, terms } = await this.resolveTermForSchool(
      schoolClass.schoolId,
      termId,
    );
    const isAdmin = await this.isUserSchoolAdmin(userId, schoolClass.schoolId);
    const canEdit =
      !term.isClosed && (isAdmin || term.isEnabled || term.isCurrent);
    const config = await this.resolveAssessmentConfig(
      schoolClass.schoolId,
      undefined,
      schoolClass.school.institutionType,
      term.id,
    );

    const [enrollments, profiles, legacyUsers, reportCards] = await Promise.all([
      this.prisma.classEnrollment.findMany({
        where: { classId },
        include: {
          student: {
            select: {
              id: true,
              fullName: true,
              avatarUrl: true,
              loginId: true,
              studentCode: true,
              studentProfile: { select: { matricOrAdmissionNo: true } },
            },
          },
        },
      }),
      this.prisma.studentProfile.findMany({
        where: { classId },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              avatarUrl: true,
              loginId: true,
              studentCode: true,
            },
          },
        },
      }),
      this.prisma.user.findMany({
        where: { classId, role: 'STUDENT' },
        select: {
          id: true,
          fullName: true,
          avatarUrl: true,
          loginId: true,
          studentCode: true,
          studentProfile: { select: { matricOrAdmissionNo: true } },
        },
      }),
      this.prisma.terminalReportCard.findMany({
        where: { classId, termId: term.id },
      }),
    ]);

    const studentMap = new Map<
      string,
      {
        studentId: string;
        fullName: string;
        avatarUrl: string | null;
        matricOrAdmissionNo: string;
      }
    >();

    for (const e of enrollments) {
      studentMap.set(e.student.id, {
        studentId: e.student.id,
        fullName: e.student.fullName || 'Student',
        avatarUrl: e.student.avatarUrl,
        matricOrAdmissionNo:
          e.student.studentProfile?.matricOrAdmissionNo ||
          e.student.loginId ||
          e.student.studentCode ||
          '—',
      });
    }
    for (const p of profiles) {
      if (!studentMap.has(p.user.id)) {
        studentMap.set(p.user.id, {
          studentId: p.user.id,
          fullName: p.user.fullName || 'Student',
          avatarUrl: p.user.avatarUrl,
          matricOrAdmissionNo:
            p.matricOrAdmissionNo ||
            p.user.loginId ||
            p.user.studentCode ||
            '—',
        });
      }
    }
    for (const u of legacyUsers) {
      if (!studentMap.has(u.id)) {
        studentMap.set(u.id, {
          studentId: u.id,
          fullName: u.fullName || 'Student',
          avatarUrl: u.avatarUrl,
          matricOrAdmissionNo:
            u.studentProfile?.matricOrAdmissionNo ||
            u.loginId ||
            u.studentCode ||
            '—',
        });
      }
    }

    const attendanceByStudent = await this.computeClassAttendanceBreakdown(
      schoolClass.schoolId,
      classId,
      term.id,
      Array.from(studentMap.keys()),
    );

    const rcByStudent = new Map(reportCards.map((rc) => [rc.studentId, rc]));
    const totalTraitsCount = config.traitsConfig.categories.reduce(
      (acc, cat) => acc + cat.items.length,
      0,
    );

    const students = Array.from(studentMap.values())
      .map((s) => {
        const rc = rcByStudent.get(s.studentId);
        const norm = normalizeStudentTraitRatings(rc?.traitRatingsJson);
        const auto = attendanceByStudent.get(s.studentId) ?? {
          present: 0,
          late: 0,
          absent: 0,
          excused: 0,
          totalMarkedDays: 0,
        };
        const ratedCount = config.traitsConfig.categories
          .flatMap((c) => c.items)
          .filter((it) => Boolean(norm.ratings[it.key])).length;

        return {
          ...s,
          overallAverage: rc?.overallAverage ?? 0,
          overallOrdinal: rc?.overallOrdinal ?? null,
          teacherRemark: rc?.teacherRemark ?? null,
          principalRemark: rc?.principalRemark ?? null,
          ratings: norm.ratings,
          daysPresent: norm.daysPresent ?? auto.present,
          daysLate: norm.daysLate ?? auto.late,
          daysAbsent: norm.daysAbsent ?? auto.absent,
          daysExcused: norm.daysExcused ?? auto.excused,
          attendanceAuto: auto,
          isAttendanceAuto:
            norm.daysPresent === null &&
            norm.daysLate === null &&
            norm.daysAbsent === null &&
            norm.daysExcused === null,
          ratedCount,
          totalTraitsCount,
          updatedAt: norm.updatedAt ?? null,
        };
      })
      .sort((a, b) => a.fullName.localeCompare(b.fullName));

    return {
      school: {
        id: schoolClass.school.id,
        name: schoolClass.school.name,
        institutionType: schoolClass.school.institutionType,
        logoUrl: schoolClass.school.logoUrl ?? null,
        isTertiary: this.isTertiaryInstitution(
          schoolClass.school.institutionType,
        ),
      },
      schoolClass: {
        id: schoolClass.id,
        name: schoolClass.name,
        levelCode: schoolClass.levelCode,
        departmentName: schoolClass.department?.name ?? null,
      },
      term,
      terms,
      canEdit,
      traitsConfig: config.traitsConfig,
      reportCardMeta: config.reportCardMeta,
      students,
    };
  }

  /**
   * Teacher / Form Teacher / Admin ticks and saves a student's Affective & Psychomotor Qualities
   */
  async updateStudentTraitRatings(
    userId: string,
    classId: string,
    studentId: string,
    dto: {
      termId?: string;
      ratings: Record<string, string>;
      daysPresent?: number | null;
      daysLate?: number | null;
      daysAbsent?: number | null;
      daysExcused?: number | null;
      teacherRemark?: string | null;
    },
  ) {
    const schoolClass = await this.verifyClassAccess(userId, classId);
    const { term } = await this.resolveTermForSchool(
      schoolClass.schoolId,
      dto.termId,
    );
    await this.assertTermEditableForUser(userId, schoolClass.schoolId, term.id);

    const rater = userId
      ? await this.prisma.user.findUnique({
          where: { id: userId },
          select: { fullName: true },
        })
      : null;

    const cleanRatings: Record<string, string> = {};
    if (dto.ratings && typeof dto.ratings === 'object') {
      for (const [k, v] of Object.entries(dto.ratings)) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          cleanRatings[k] = String(v).trim();
        }
      }
    }

    const clampDays = (val: number | null | undefined): number | null =>
      val !== undefined && val !== null && Number.isFinite(Number(val))
        ? Math.max(0, Math.min(365, Math.round(Number(val))))
        : null;

    const payload = {
      ratings: cleanRatings,
      daysPresent: clampDays(dto.daysPresent),
      daysLate: clampDays(dto.daysLate),
      daysAbsent: clampDays(dto.daysAbsent),
      daysExcused: clampDays(dto.daysExcused),
      ratedByName: rater?.fullName || null,
      updatedAt: new Date().toISOString(),
    };

    const existing = await this.prisma.terminalReportCard.findUnique({
      where: {
        termId_classId_studentId: { termId: term.id, classId, studentId },
      },
    });

    const saved = existing
      ? await this.prisma.terminalReportCard.update({
          where: { id: existing.id },
          data: {
            traitRatingsJson: payload as any,
            teacherRemark:
              dto.teacherRemark !== undefined
                ? dto.teacherRemark?.trim() || null
                : undefined,
          },
        })
      : await this.prisma.terminalReportCard.create({
          data: {
            schoolId: schoolClass.schoolId,
            termId: term.id,
            classId,
            studentId,
            traitRatingsJson: payload as any,
            teacherRemark:
              dto.teacherRemark !== undefined
                ? dto.teacherRemark?.trim() || null
                : null,
          },
        });

    return {
      message: 'Student quality & conduct ratings saved.',
      studentId,
      termId: term.id,
      traitRatings: normalizeStudentTraitRatings(saved.traitRatingsJson),
      teacherRemark: saved.teacherRemark,
    };
  }

  /**
   * Publish or Unpublish Class Results to Students (triggers Push + In-App + Email on publish)
   */
  async publishClassResults(
    userId: string,
    classId: string,
    dto: { termId?: string; published: boolean },
  ) {
    const broadsheet = await this.computeClassBroadsheetAndPositions(
      classId,
      dto.termId,
      userId,
    );
    await this.assertTermEditableForUser(
      userId,
      broadsheet.school.id,
      broadsheet.term.id,
    );

    await this.prisma.terminalReportCard.updateMany({
      where: {
        classId,
        termId: broadsheet.term.id,
      },
      data: {
        published: Boolean(dto.published),
      },
    });

    let notifiedCount = 0;
    if (dto.published && broadsheet.rows.length > 0) {
      const dispatchResults = await Promise.allSettled(
        broadsheet.rows.map((row) => {
          const metricText = broadsheet.school.isTertiary
            ? `Semester GPA: ${row.gpa.toFixed(2)}/${broadsheet.gpaScaleMax} (${row.standing})`
            : `Overall Average: ${row.overallAverage.toFixed(1)}%${
                row.overallOrdinal ? ` • Position: ${row.overallOrdinal}` : ''
              }`;

          return this.notifications.dispatchNotification({
            userId: row.studentId,
            schoolId: broadsheet.school.id,
            title: `${broadsheet.term.name} Results Published!`,
            body: `Your ${broadsheet.schoolClass.name} report card for ${broadsheet.term.sessionName} (${broadsheet.term.name}) is ready. ${metricText}. Open your Result Slip PDF in StudentSpark.`,
            category: 'SCHOOL',
            deepLink: '/results',
            dataJson: {
              termId: broadsheet.term.id,
              classId,
            },
            channels: {
              inApp: true,
              push: true,
              email: true,
            },
            emailSubject: `${broadsheet.school.name}: ${broadsheet.term.name} Results Published`,
            emailCtaLabel: 'View My Report Card',
          });
        }),
      );
      notifiedCount = dispatchResults.filter(
        (r) => r.status === 'fulfilled' && r.value !== null,
      ).length;
    }

    await this.liveRankings.broadcastScoreMutation({
      schoolId: broadsheet.school.id,
      termId: broadsheet.term.id,
      eventType: 'RESULTS_PUBLISHED',
      classId,
      className: broadsheet.schoolClass.name,
      updatedCount: broadsheet.rows.length,
    });

    return {
      message: dto.published
        ? `Results published for ${broadsheet.schoolClass.name} (${broadsheet.term.name})${
            notifiedCount > 0 ? ` • ${notifiedCount} student(s) notified` : ''
          }.`
        : `Results unpublished for ${broadsheet.schoolClass.name}.`,
      published: Boolean(dto.published),
      termId: broadsheet.term.id,
      notifiedCount,
    };
  }

  /**
   * Student Academic Transcript / Terminal Results View
   */
  async getStudentGradesSummary(
    actorId: string,
    termId?: string,
    requestedStudentId?: string,
  ) {
    let studentUserId = actorId;
    const caller = await this.prisma.user.findUnique({
      where: { id: actorId },
      select: { id: true, role: true, schoolId: true },
    });

    if (caller?.role === 'PARENT' || requestedStudentId) {
      const links = await this.prisma.parentChildLink.findMany({
        where: { parentId: actorId },
        orderBy: { createdAt: 'asc' },
      });
      const matched = requestedStudentId
        ? links.find((l) => l.studentId === requestedStudentId)
        : links[0];
      if (matched) {
        studentUserId = matched.studentId;
      } else if (
        requestedStudentId &&
        (caller?.role === 'SCHOOL_ADMIN' ||
          caller?.role === 'TEACHER' ||
          caller?.role === 'SUPER_ADMIN')
      ) {
        // Staff may only open students of their own school.
        if (caller.role !== 'SUPER_ADMIN') {
          const target = await this.prisma.user.findUnique({
            where: { id: requestedStudentId },
            select: { schoolId: true },
          });
          if (!target?.schoolId || target.schoolId !== caller.schoolId) {
            throw new ForbiddenException(
              'You can only view results of students in your school.',
            );
          }
        }
        studentUserId = requestedStudentId;
      }
    }

    const user = await this.prisma.user.findUnique({
      where: { id: studentUserId },
      select: {
        id: true,
        fullName: true,
        email: true,
        avatarUrl: true,
        schoolId: true,
        classId: true,
        studentProfile: {
          select: {
            classId: true,
            matricOrAdmissionNo: true,
            level: true,
            cgpa: true,
            totalCredits: true,
            department: { select: { name: true, code: true } },
            schoolClass: { select: { id: true, name: true, levelCode: true } },
          },
        },
      },
    });

    if (!user?.schoolId) {
      return {
        hasSchool: false,
        publishedCards: [],
        subjectGrades: [],
      };
    }

    const school = await this.prisma.school.findUnique({
      where: { id: user.schoolId },
      select: {
        id: true,
        name: true,
        institutionType: true,
        logoUrl: true,
        primaryColor: true,
        address: true,
        contactEmail: true,
        contactPhone: true,
      },
    });

    const isTertiary = this.isTertiaryInstitution(school?.institutionType);
    const config = await this.resolveAssessmentConfig(
      user.schoolId,
      undefined,
      school?.institutionType,
    );

    const { term, terms, sessions } = await this.resolveTermForSchool(user.schoolId, termId);
    const effectiveClassId = user.studentProfile?.classId || user.classId || null;

    const [reportCards, subjectGrades, offeredSubjects] = await Promise.all([
      this.prisma.terminalReportCard.findMany({
        where: {
          studentId: studentUserId,
          schoolId: user.schoolId,
          published: true,
        },
        include: {
          term: { include: { session: true } },
          schoolClass: { select: { id: true, name: true, levelCode: true } },
        },
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.studentSubjectGrade.findMany({
        where: {
          studentId: studentUserId,
          termId: term.id,
        },
        include: {
          subject: {
            select: { id: true, name: true, courseCode: true, creditUnits: true },
          },
        },
        orderBy: { subject: { name: 'asc' } },
      }),
      effectiveClassId
        ? this.prisma.schoolSubject.findMany({
            where: {
              schoolId: user.schoolId,
              classId: effectiveClassId,
            },
            select: { id: true, name: true, courseCode: true, creditUnits: true },
            orderBy: { name: 'asc' },
          })
        : Promise.resolve([]),
    ]);

    const currentPublishedCard = reportCards.find((rc) => rc.termId === term.id) ?? null;
    const targetClassId = currentPublishedCard?.classId || effectiveClassId;
    const classSubjects =
      targetClassId && targetClassId !== effectiveClassId
        ? await this.prisma.schoolSubject.findMany({
            where: { schoolId: user.schoolId, classId: targetClassId },
            select: { id: true, name: true, courseCode: true, creditUnits: true },
            orderBy: { name: 'asc' },
          })
        : offeredSubjects;

    let classTotalStudents = 0;
    let studentClassAvgs = new Map<string, number>();
    if (currentPublishedCard?.classId) {
      const [cnt, classSubjAvgs] = await Promise.all([
        this.prisma.terminalReportCard.count({
          where: {
            classId: currentPublishedCard.classId,
            termId: term.id,
          },
        }),
        this.prisma.studentSubjectGrade.groupBy({
          by: ['subjectId'],
          where: {
            classId: currentPublishedCard.classId,
            termId: term.id,
          },
          _avg: { totalScore: true },
        }),
      ]);
      classTotalStudents = cnt;
      studentClassAvgs = new Map(
        classSubjAvgs.map((g) => [
          g.subjectId,
          Math.round((Number(g._avg?.totalScore) || 0) * 10) / 10,
        ]),
      );
    }

    const standing = isTertiary
      ? this.gpaCalculator.resolveStanding(
          currentPublishedCard?.cgpa ?? user.studentProfile?.cgpa ?? 0,
          config.gpaScaleMax,
        )
      : this.gpaCalculator.resolveSchoolStanding(
          currentPublishedCard?.overallAverage ?? 0,
          Boolean(currentPublishedCard),
        );

    const traitRatings = normalizeStudentTraitRatings(
      currentPublishedCard?.traitRatingsJson,
    );

    return {
      hasSchool: true,
      school: {
        id: school?.id ?? user.schoolId,
        name: school?.name ?? 'Institution',
        institutionType: school?.institutionType ?? 'SECONDARY',
        isTertiary,
        logoUrl: school?.logoUrl ?? null,
        primaryColor: school?.primaryColor ?? '#4338CA',
        address: school?.address ?? null,
        contactEmail: school?.contactEmail ?? null,
        contactPhone: school?.contactPhone ?? null,
      },
      student: {
        id: user.id,
        fullName: user.fullName || 'Student',
        email: user.email,
        avatarUrl: user.avatarUrl ?? null,
        matricOrAdmissionNo: user.studentProfile?.matricOrAdmissionNo ?? null,
        level:
          user.studentProfile?.level ??
          currentPublishedCard?.schoolClass?.levelCode ??
          user.studentProfile?.schoolClass?.levelCode ??
          null,
        className:
          currentPublishedCard?.schoolClass?.name ??
          user.studentProfile?.schoolClass?.name ??
          'Assigned Class',
        departmentName: user.studentProfile?.department?.name ?? null,
      },
      term,
      terms,
      sessions,
      gpaScaleMax: config.gpaScaleMax,
      assessmentConfig: {
        caMode: config.caMode,
        caWeightTotal: config.caWeightTotal,
        examWeightTotal: config.examWeightTotal,
        components: config.components,
        gradeScale: config.gradeScale,
        traitsConfig: config.traitsConfig,
        reportCardMeta: config.reportCardMeta,
      },
      traitRatings,
      classTotalStudents,
      standing,
      profileSummary: {
        cgpa: user.studentProfile?.cgpa ?? 0,
        totalCredits: user.studentProfile?.totalCredits ?? 0,
        matricOrAdmissionNo: user.studentProfile?.matricOrAdmissionNo ?? null,
      },
      currentReportCard: currentPublishedCard,
      publishedCards: reportCards,
      // Expose all subjects the student offers once published, marking unrecorded scores with null ("—")
      subjectGrades: currentPublishedCard
        ? (() => {
            const gradeBySubj = new Map(subjectGrades.map((sg) => [sg.subjectId, sg]));
            const merged: any[] = classSubjects.map((subj) => {
              const sg = gradeBySubj.get(subj.id);
              if (sg) {
                return {
                  ...sg,
                  classAverage: studentClassAvgs.get(sg.subjectId) ?? null,
                  isRecorded: true,
                };
              }
              return {
                id: `unrecorded-${subj.id}`,
                studentId: studentUserId,
                schoolId: user.schoolId,
                classId: targetClassId,
                termId: term.id,
                subjectId: subj.id,
                scoresJson: {},
                totalScore: null,
                letterGrade: null,
                gradePoint: null,
                subjectPosition: null,
                subjectOrdinal: null,
                teacherComment: null,
                classAverage: studentClassAvgs.get(subj.id) ?? null,
                isRecorded: false,
                subject: {
                  id: subj.id,
                  name: subj.name,
                  courseCode: subj.courseCode,
                  creditUnits: subj.creditUnits,
                },
              };
            });
            const seen = new Set(classSubjects.map((s) => s.id));
            for (const sg of subjectGrades) {
              if (!seen.has(sg.subjectId)) {
                merged.push({
                  ...sg,
                  classAverage: studentClassAvgs.get(sg.subjectId) ?? null,
                  isRecorded: true,
                });
              }
            }
            return merged;
          })()
        : [],
    };
  }

  /**
   * SofaScore-style Session & Term Analytics (Overall Best, Class Champions, Subject Leaders,
   * Grade Distribution, Registered Student Counts, Attendance & Term Form Guide).
   */
  async getSessionTermAnalytics(
    userId: string,
    schoolId: string,
    query: { sessionId?: string; termId?: string },
  ) {
    const school = await this.verifySchoolAdminAccess(userId, schoolId);
    const isTertiary = this.isTertiaryInstitution(school.institutionType);
    const { activeTerm, sessions } = await this.ensureDefaultTerms(schoolId);

    let selectedTerm = query.termId
      ? sessions.flatMap((s) => s.terms).find((t) => t.id === query.termId)
      : undefined;

    if (query.termId && !selectedTerm) {
      throw new NotFoundException('Selected term does not belong to this institution.');
    }

    let selectedSession = selectedTerm
      ? sessions.find((s) => s.id === selectedTerm!.sessionId)
      : query.sessionId
      ? sessions.find((s) => s.id === query.sessionId)
      : sessions.find((s) => s.isCurrent) ?? sessions[0];

    if (!selectedSession) {
      throw new NotFoundException('Academic session not found for this institution.');
    }

    const scopeMode: 'TERM' | 'SESSION' = selectedTerm ? 'TERM' : 'SESSION';
    const targetTermIds = selectedTerm
      ? [selectedTerm.id]
      : selectedSession.terms.map((t) => t.id);
    const allSessionTermIds = selectedSession.terms.map((t) => t.id);

    const [
      classes,
      studentProfiles,
      subjectsCount,
      sessionGrades,
      reportCards,
      attendanceSessions,
      attendanceStatusCounts,
      quizzesCount,
      cbtSubmissionsCount,
    ] = await Promise.all([
      this.prisma.schoolClass.findMany({
        where: { schoolId },
        select: {
          id: true,
          name: true,
          levelCode: true,
          _count: {
            select: { enrollments: true, studentProfiles: true },
          },
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.studentProfile.findMany({
        where: { schoolId },
        select: {
          userId: true,
          classId: true,
          level: true,
          matricOrAdmissionNo: true,
          user: {
            select: { fullName: true, avatarUrl: true },
          },
        },
      }),
      this.prisma.schoolSubject.count({ where: { schoolId } }),
      allSessionTermIds.length > 0
        ? this.prisma.studentSubjectGrade.findMany({
            where: {
              schoolId,
              termId: { in: allSessionTermIds },
            },
            include: {
              student: {
                select: {
                  id: true,
                  fullName: true,
                  avatarUrl: true,
                  studentProfile: {
                    select: { matricOrAdmissionNo: true, level: true },
                  },
                },
              },
              subject: {
                select: { id: true, name: true, courseCode: true, creditUnits: true },
              },
              schoolClass: {
                select: { id: true, name: true, levelCode: true },
              },
            },
          })
        : Promise.resolve([]),
      targetTermIds.length > 0
        ? this.prisma.terminalReportCard.findMany({
            where: {
              schoolId,
              termId: { in: targetTermIds },
            },
            select: {
              studentId: true,
              classId: true,
              overallAverage: true,
              gpa: true,
              attendancePercent: true,
              examEligible: true,
              published: true,
            },
          })
        : Promise.resolve([]),
      this.prisma.attendanceSession.count({ where: { schoolId } }),
      this.prisma.attendanceRecord.groupBy({
        by: ['status'],
        where: { session: { schoolId } },
        _count: { _all: true },
      }),
      this.prisma.quiz.count({ where: { schoolId } }),
      this.prisma.cbtSubmission.count({ where: { quiz: { schoolId } } }),
    ]);

    const targetTermSet = new Set(targetTermIds);
    const scopedGrades = sessionGrades.filter((g) => targetTermSet.has(g.termId));

    // Student aggregates inside current scope
    interface StudentAgg {
      studentId: string;
      fullName: string;
      matricOrAdmissionNo: string;
      avatarUrl: string | null;
      classId: string;
      className: string;
      levelCode: string | null;
      totalSum: number;
      weightedGpaPoints: number;
      totalUnits: number;
      count: number;
      bestSubject: { courseCode: string; name: string; score: number } | null;
    }

    const studentMap = new Map<string, StudentAgg>();
    const classStudentMap = new Map<string, Map<string, StudentAgg>>();
    const subjectAggMap = new Map<
      string,
      {
        subjectId: string;
        name: string;
        courseCode: string;
        totalSum: number;
        count: number;
        passCount: number;
        highestScore: number;
        lowestScore: number;
        topStudentName: string;
      }
    >();

    const gradeBuckets: Record<string, number> = {
      A: 0,
      B: 0,
      C: 0,
      D: 0,
      E: 0,
      F: 0,
    };

    const classNameById = new Map(classes.map((c) => [c.id, c]));

    for (const g of scopedGrades) {
      const bandKey = (g.letterGrade || 'F').trim().charAt(0).toUpperCase();
      if (gradeBuckets[bandKey] !== undefined) {
        gradeBuckets[bandKey] += 1;
      }

      const units = Math.max(1, Number(g.subject?.creditUnits) || 1);
      const score = Number(g.totalScore) || 0;
      const gp = Number(g.gradePoint) || 0;

      // Global per-student agg
      const existing = studentMap.get(g.studentId);
      const matric = g.student?.studentProfile?.matricOrAdmissionNo || '—';
      const studentName = g.student?.fullName || 'Student';
      const clsName = g.schoolClass?.name || 'Class';
      const lvlCode =
        g.schoolClass?.levelCode || g.student?.studentProfile?.level || null;

      if (!existing) {
        studentMap.set(g.studentId, {
          studentId: g.studentId,
          fullName: studentName,
          matricOrAdmissionNo: matric,
          avatarUrl: g.student?.avatarUrl ?? null,
          classId: g.classId,
          className: clsName,
          levelCode: lvlCode,
          totalSum: score,
          weightedGpaPoints: gp * units,
          totalUnits: units,
          count: 1,
          bestSubject: {
            courseCode: g.subject?.courseCode || 'SUBJ',
            name: g.subject?.name || 'Subject',
            score,
          },
        });
      } else {
        existing.totalSum += score;
        existing.weightedGpaPoints += gp * units;
        existing.totalUnits += units;
        existing.count += 1;
        if (!existing.bestSubject || score > existing.bestSubject.score) {
          existing.bestSubject = {
            courseCode: g.subject?.courseCode || 'SUBJ',
            name: g.subject?.name || 'Subject',
            score,
          };
        }
      }

      // Per-class per-student agg
      if (!classStudentMap.has(g.classId)) {
        classStudentMap.set(g.classId, new Map());
      }
      const perCls = classStudentMap.get(g.classId)!;
      const clsExisting = perCls.get(g.studentId);
      if (!clsExisting) {
        perCls.set(g.studentId, {
          studentId: g.studentId,
          fullName: studentName,
          matricOrAdmissionNo: matric,
          avatarUrl: g.student?.avatarUrl ?? null,
          classId: g.classId,
          className: clsName,
          levelCode: lvlCode,
          totalSum: score,
          weightedGpaPoints: gp * units,
          totalUnits: units,
          count: 1,
          bestSubject: null,
        });
      } else {
        clsExisting.totalSum += score;
        clsExisting.weightedGpaPoints += gp * units;
        clsExisting.totalUnits += units;
        clsExisting.count += 1;
      }

      // Subject agg
      const subExisting = subjectAggMap.get(g.subjectId);
      if (!subExisting) {
        subjectAggMap.set(g.subjectId, {
          subjectId: g.subjectId,
          name: g.subject?.name || 'Subject',
          courseCode: g.subject?.courseCode || 'SUBJ',
          totalSum: score,
          count: 1,
          passCount: score >= 40 ? 1 : 0,
          highestScore: score,
          lowestScore: score,
          topStudentName: studentName,
        });
      } else {
        subExisting.totalSum += score;
        subExisting.count += 1;
        if (score >= 40) subExisting.passCount += 1;
        if (score > subExisting.highestScore) {
          subExisting.highestScore = score;
          subExisting.topStudentName = studentName;
        }
        if (score < subExisting.lowestScore) {
          subExisting.lowestScore = score;
        }
      }
    }

    const formatStudentRank = (agg: StudentAgg) => {
      const averageScore =
        agg.count > 0 ? Math.round((agg.totalSum / agg.count) * 100) / 100 : 0;
      const gpa =
        agg.totalUnits > 0
          ? Math.round((agg.weightedGpaPoints / agg.totalUnits) * 100) / 100
          : 0;
      const rating = Math.min(
        10,
        Math.max(1, Math.round((averageScore / 10) * 10) / 10),
      );
      return {
        studentId: agg.studentId,
        fullName: agg.fullName,
        matricOrAdmissionNo: agg.matricOrAdmissionNo,
        avatarUrl: agg.avatarUrl,
        classId: agg.classId,
        className: agg.className,
        levelCode: agg.levelCode,
        averageScore,
        gpa,
        rating,
        subjectsCount: agg.count,
        bestSubject: agg.bestSubject,
      };
    };

    const leaderboard = Array.from(studentMap.values())
      .map(formatStudentRank)
      .sort((a, b) => {
        if (isTertiary && Math.abs(b.gpa - a.gpa) > 0.001) {
          return b.gpa - a.gpa;
        }
        return b.averageScore - a.averageScore;
      });

    const overallBest = leaderboard[0] ?? null;

    // Top student + stats per class / level
    const classChampions = classes
      .map((cls) => {
        const stuMap = classStudentMap.get(cls.id);
        const studentsList = stuMap
          ? Array.from(stuMap.values())
              .map(formatStudentRank)
              .sort((a, b) =>
                isTertiary && Math.abs(b.gpa - a.gpa) > 0.001
                  ? b.gpa - a.gpa
                  : b.averageScore - a.averageScore,
              )
          : [];
        const gradedStudentsCount = studentsList.length;
        const classAverage =
          gradedStudentsCount > 0
            ? Math.round(
                (studentsList.reduce((acc, s) => acc + s.averageScore, 0) /
                  gradedStudentsCount) *
                  100,
              ) / 100
            : 0;
        const passed = studentsList.filter((s) => s.averageScore >= 40).length;
        const passRate =
          gradedStudentsCount > 0
            ? Math.round((passed / gradedStudentsCount) * 100)
            : 0;

        return {
          classId: cls.id,
          className: cls.name,
          levelCode: cls.levelCode,
          registeredCount: Math.max(
            cls._count.studentProfiles,
            cls._count.enrollments,
          ),
          gradedStudentsCount,
          classAverage,
          passRate,
          topStudent: studentsList[0] ?? null,
        };
      })
      .sort((a, b) => b.classAverage - a.classAverage || b.registeredCount - a.registeredCount);

    const bestPerformingClass =
      classChampions.find((c) => c.gradedStudentsCount > 0) ?? null;

    // Subject Insights
    const subjectStatsList = Array.from(subjectAggMap.values()).map((sub) => ({
      subjectId: sub.subjectId,
      name: sub.name,
      courseCode: sub.courseCode,
      entriesCount: sub.count,
      averageScore: Math.round((sub.totalSum / sub.count) * 100) / 100,
      passRate: Math.round((sub.passCount / sub.count) * 100),
      highestScore: Math.round(sub.highestScore * 100) / 100,
      lowestScore: Math.round(sub.lowestScore * 100) / 100,
      topStudentName: sub.topStudentName,
    }));

    const highestScoringSubjects = [...subjectStatsList]
      .sort((a, b) => b.averageScore - a.averageScore)
      .slice(0, 5);
    const toughestSubjects = [...subjectStatsList]
      .sort((a, b) => a.averageScore - b.averageScore)
      .slice(0, 3);

    // Grade Distribution Bars
    const totalGradeCount = scopedGrades.length;
    const gradeDistribution = (['A', 'B', 'C', 'D', 'E', 'F'] as const).map(
      (grade) => {
        const count = gradeBuckets[grade] ?? 0;
        return {
          grade,
          count,
          percent:
            totalGradeCount > 0 ? Math.round((count / totalGradeCount) * 100) : 0,
        };
      },
    );

    // Term Form Trend across the selected Session
    const termFormTrend = selectedSession.terms.map((t) => {
      const termGrades = sessionGrades.filter((g) => g.termId === t.id);
      const distinctStudents = new Set(termGrades.map((g) => g.studentId)).size;
      const avg =
        termGrades.length > 0
          ? Math.round(
              (termGrades.reduce((sum, g) => sum + (Number(g.totalScore) || 0), 0) /
                termGrades.length) *
                100,
            ) / 100
          : 0;
      const passCount = termGrades.filter((g) => (Number(g.totalScore) || 0) >= 40).length;
      const topScore =
        termGrades.length > 0
          ? Math.max(...termGrades.map((g) => Number(g.totalScore) || 0))
          : 0;
      return {
        termId: t.id,
        termName: t.name,
        isCurrent: t.isCurrent,
        entriesCount: termGrades.length,
        gradedStudentsCount: distinctStudents,
        averageScore: avg,
        passRate:
          termGrades.length > 0
            ? Math.round((passCount / termGrades.length) * 100)
            : 0,
        topScore: Math.round(topScore * 100) / 100,
      };
    });

    // Overview KPIs
    const schoolAverage =
      leaderboard.length > 0
        ? Math.round(
            (leaderboard.reduce((sum, s) => sum + s.averageScore, 0) /
              leaderboard.length) *
              100,
          ) / 100
        : 0;
    const passedStudentsCount = leaderboard.filter((s) => s.averageScore >= 40).length;
    const schoolPassRate =
      leaderboard.length > 0
        ? Math.round((passedStudentsCount / leaderboard.length) * 100)
        : 0;

    let attTotal = 0;
    let attAttended = 0;
    for (const row of attendanceStatusCounts) {
      const cnt = row._count._all;
      attTotal += cnt;
      if (row.status !== 'ABSENT') attAttended += cnt;
    }
    const attendanceRate =
      attTotal > 0 ? Math.round((attAttended / attTotal) * 100) : null;

    return {
      school: {
        id: school.id,
        name: school.name,
        institutionType: school.institutionType,
        logoUrl: school.logoUrl ?? null,
        isTertiary,
      },
      scope: {
        mode: scopeMode,
        session: selectedSession,
        term: selectedTerm ?? null,
        activeTerm,
      },
      sessions,
      overview: {
        registeredStudents: studentProfiles.length,
        participatingStudents: leaderboard.length,
        classesCount: classes.length,
        gradedClassesCount: classChampions.filter((c) => c.gradedStudentsCount > 0).length,
        subjectsCount,
        evaluatedSubjectsCount: subjectStatsList.length,
        totalGradeEntries: scopedGrades.length,
        schoolAverage,
        schoolPassRate,
        distinctionCount: leaderboard.filter((s) => s.averageScore >= 70).length,
        atRiskCount: leaderboard.filter((s) => s.averageScore < 40).length,
        publishedCardsCount: reportCards.filter((rc) => rc.published).length,
        totalReportCardsCount: reportCards.length,
        attendanceRate,
        attendanceSessionsCount: attendanceSessions,
        cbtCount: quizzesCount,
        cbtSubmissionsCount,
      },
      overallBest,
      bestPerformingClass,
      topStudentsLeaderboard: leaderboard.slice(0, 5),
      classChampions,
      subjectInsights: {
        topScoringSubject: highestScoringSubjects[0] ?? null,
        hardestSubject: toughestSubjects[0] ?? null,
        highestScoringSubjects,
        toughestSubjects,
      },
      gradeDistribution,
      termFormTrend,
    };
  }

  // ============================================================================
  // SCHOOL ACADEMIC CALENDAR (TERM DATES, HOLIDAYS & MID-TERM BREAKS)
  // ============================================================================

  async getSchoolAcademicCalendar(
    userId: string,
    schoolId: string,
    termId?: string,
  ) {
    const [school, user] = await Promise.all([
      this.prisma.school.findUnique({
        where: { id: schoolId },
        select: { id: true, name: true, institutionType: true, logoUrl: true },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, role: true, schoolId: true },
      }),
    ]);

    if (!school) {
      throw new NotFoundException('Institution not found.');
    }
    if (!user) {
      throw new ForbiddenException('Authenticated user not found.');
    }
    if (
      user.role !== 'SUPER_ADMIN' &&
      user.role !== 'PARENT' &&
      user.schoolId &&
      user.schoolId !== schoolId
    ) {
      throw new ForbiddenException('Access denied to another institution.');
    }

    await this.ensureDefaultTerms(schoolId);

    const sessions = await this.prisma.academicSession.findMany({
      where: { schoolId },
      orderBy: [{ isCurrent: 'desc' }, { createdAt: 'desc' }],
      include: {
        terms: {
          orderBy: { createdAt: 'asc' },
          include: {
            calendarEvents: {
              orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }],
            },
          },
        },
      },
    });

    const allTerms = sessions.flatMap((s) =>
      s.terms.map((t) => ({ ...t, sessionName: s.name })),
    );
    const activeTerm = allTerms.find((t) => t.isCurrent) ?? allTerms[0] ?? null;
    const selectedTerm =
      (termId ? allTerms.find((t) => t.id === termId) : null) ??
      activeTerm;

    if (!selectedTerm) {
      throw new NotFoundException('No academic term configured for this institution.');
    }

    const events = selectedTerm.calendarEvents.map((ev) => ({
      id: ev.id,
      termId: ev.termId,
      title: ev.title,
      type: ev.type as CalendarBreakKind,
      startDate: toUtcDateKey(ev.startDate),
      endDate: toUtcDateKey(ev.endDate),
      description: ev.description ?? null,
      createdAt: ev.createdAt,
    }));

    const metrics = computeTermCalendarMetrics({
      createdAt: selectedTerm.createdAt,
      startDate: selectedTerm.startDate,
      endDate: selectedTerm.endDate,
      nextTermResumesDate: selectedTerm.nextTermResumesDate,
      events,
    });

    const canEdit =
      (user.role === 'SCHOOL_ADMIN' || user.role === 'SUPER_ADMIN') &&
      !selectedTerm.isClosed;

    return {
      canEdit,
      school: {
        id: school.id,
        name: school.name,
        institutionType: school.institutionType,
        logoUrl: school.logoUrl ?? null,
        isTertiary: this.isTertiaryInstitution(school.institutionType),
      },
      sessions: sessions.map((s) => ({
        id: s.id,
        name: s.name,
        isCurrent: s.isCurrent,
        isClosed: isSessionClosed(s.terms),
        terms: s.terms.map((t) => ({
          id: t.id,
          name: t.name,
          isCurrent: t.isCurrent,
          isEnabled: t.isEnabled,
          isClosed: t.isClosed,
          createdDate: toUtcDateKey(t.createdAt),
          startDate: t.startDate ? toUtcDateKey(t.startDate) : null,
          endDate: t.endDate ? toUtcDateKey(t.endDate) : null,
          nextTermResumesDate: t.nextTermResumesDate
            ? toUtcDateKey(t.nextTermResumesDate)
            : null,
        })),
      })),
      selectedTerm: {
        id: selectedTerm.id,
        name: selectedTerm.name,
        sessionId: selectedTerm.sessionId,
        sessionName: selectedTerm.sessionName,
        isCurrent: selectedTerm.isCurrent,
        isClosed: selectedTerm.isClosed,
        createdDate: toUtcDateKey(selectedTerm.createdAt),
        startDate: selectedTerm.startDate
          ? toUtcDateKey(selectedTerm.startDate)
          : null,
        endDate: selectedTerm.endDate
          ? toUtcDateKey(selectedTerm.endDate)
          : null,
        nextTermResumesDate: selectedTerm.nextTermResumesDate
          ? toUtcDateKey(selectedTerm.nextTermResumesDate)
          : null,
      },
      metrics,
      events,
    };
  }

  async updateTermCalendarDates(
    userId: string,
    schoolId: string,
    termId: string,
    dto: {
      startDate?: string | null;
      endDate?: string | null;
      nextTermResumesDate?: string | null;
    },
  ) {
    await this.verifySchoolAdminAccess(userId, schoolId);

    const term = await this.prisma.academicTerm.findFirst({
      where: { id: termId, session: { schoolId } },
    });
    if (!term) {
      throw new NotFoundException('Academic term not found for this institution.');
    }
    assertTermRowOpen(term);

    const nextStart =
      dto.startDate === undefined
        ? undefined
        : dto.startDate
        ? this.parseFlexibleDateInput(dto.startDate)
        : null;
    const nextEnd =
      dto.endDate === undefined
        ? undefined
        : dto.endDate
        ? this.parseFlexibleDateInput(dto.endDate)
        : null;
    const nextResumes =
      dto.nextTermResumesDate === undefined
        ? undefined
        : dto.nextTermResumesDate
        ? this.parseFlexibleDateInput(dto.nextTermResumesDate)
        : null;

    if (dto.startDate && !nextStart) {
      throw new BadRequestException('Invalid term start date.');
    }
    if (dto.endDate && !nextEnd) {
      throw new BadRequestException('Invalid school vacates date.');
    }
    if (dto.nextTermResumesDate && !nextResumes) {
      throw new BadRequestException('Invalid next term resumes date.');
    }

    const effectiveStart =
      nextStart === undefined
        ? term.startDate ?? term.createdAt
        : nextStart ?? term.createdAt;
    const effectiveEnd = nextEnd === undefined ? term.endDate : nextEnd;
    if (effectiveEnd && toUtcDateKey(effectiveEnd) < toUtcDateKey(effectiveStart)) {
      throw new BadRequestException(
        'School vacates date cannot be earlier than the term start date.',
      );
    }

    await this.prisma.academicTerm.update({
      where: { id: term.id },
      data: {
        ...(nextStart !== undefined ? { startDate: nextStart } : {}),
        ...(nextEnd !== undefined ? { endDate: nextEnd } : {}),
        ...(nextResumes !== undefined
          ? { nextTermResumesDate: nextResumes }
          : {}),
      },
    });
    schoolAcademicCache.invalidate(schoolId);

    return this.getSchoolAcademicCalendar(userId, schoolId, term.id);
  }

  async createCalendarEvent(
    userId: string,
    schoolId: string,
    termId: string,
    dto: {
      title: string;
      type?: CalendarBreakKind;
      startDate: string;
      endDate?: string;
      description?: string;
    },
  ) {
    await this.verifySchoolAdminAccess(userId, schoolId);

    const term = await this.prisma.academicTerm.findFirst({
      where: { id: termId, session: { schoolId } },
    });
    if (!term) {
      throw new NotFoundException('Academic term not found for this institution.');
    }
    assertTermRowOpen(term);

    const cleanTitle = String(dto.title || '').trim();
    if (!cleanTitle) {
      throw new BadRequestException('Holiday or break title is required.');
    }

    const start = this.parseFlexibleDateInput(dto.startDate);
    const end = this.parseFlexibleDateInput(dto.endDate || dto.startDate);
    if (!start || !end) {
      throw new BadRequestException('Valid start and end dates are required.');
    }
    if (toUtcDateKey(end) < toUtcDateKey(start)) {
      throw new BadRequestException('End date cannot be before start date.');
    }

    const allowedTypes: CalendarBreakKind[] = ['HOLIDAY', 'MID_TERM', 'OTHER'];
    const breakType: CalendarBreakKind = allowedTypes.includes(
      dto.type as CalendarBreakKind,
    )
      ? (dto.type as CalendarBreakKind)
      : 'HOLIDAY';

    await this.prisma.schoolCalendarEvent.create({
      data: {
        schoolId,
        termId: term.id,
        title: cleanTitle,
        type: breakType,
        startDate: start,
        endDate: end,
        description: dto.description ? String(dto.description).trim() : null,
      },
    });
    schoolAcademicCache.invalidate(schoolId);

    return this.getSchoolAcademicCalendar(userId, schoolId, term.id);
  }

  async updateCalendarEvent(
    userId: string,
    schoolId: string,
    eventId: string,
    dto: {
      title?: string;
      type?: CalendarBreakKind;
      startDate?: string;
      endDate?: string;
      description?: string | null;
    },
  ) {
    await this.verifySchoolAdminAccess(userId, schoolId);

    const existing = await this.prisma.schoolCalendarEvent.findFirst({
      where: { id: eventId, schoolId },
      include: { term: { select: { name: true, isClosed: true } } },
    });
    if (!existing) {
      throw new NotFoundException('Calendar event not found.');
    }
    assertTermRowOpen(existing.term);

    const nextTitle =
      dto.title !== undefined ? String(dto.title || '').trim() : existing.title;
    if (!nextTitle) {
      throw new BadRequestException('Holiday or break title is required.');
    }

    const nextStart =
      dto.startDate !== undefined
        ? this.parseFlexibleDateInput(dto.startDate)
        : existing.startDate;
    const nextEnd =
      dto.endDate !== undefined
        ? this.parseFlexibleDateInput(dto.endDate)
        : existing.endDate;
    if (!nextStart || !nextEnd) {
      throw new BadRequestException('Valid start and end dates are required.');
    }
    if (toUtcDateKey(nextEnd) < toUtcDateKey(nextStart)) {
      throw new BadRequestException('End date cannot be before start date.');
    }

    const allowedTypes: CalendarBreakKind[] = ['HOLIDAY', 'MID_TERM', 'OTHER'];
    const nextType: CalendarBreakKind =
      dto.type && allowedTypes.includes(dto.type)
        ? dto.type
        : (existing.type as CalendarBreakKind);

    await this.prisma.schoolCalendarEvent.update({
      where: { id: existing.id },
      data: {
        title: nextTitle,
        type: nextType,
        startDate: nextStart,
        endDate: nextEnd,
        description:
          dto.description === undefined
            ? existing.description
            : dto.description
            ? String(dto.description).trim()
            : null,
      },
    });
    schoolAcademicCache.invalidate(schoolId);

    return this.getSchoolAcademicCalendar(userId, schoolId, existing.termId);
  }

  async deleteCalendarEvent(
    userId: string,
    schoolId: string,
    eventId: string,
  ) {
    await this.verifySchoolAdminAccess(userId, schoolId);

    const existing = await this.prisma.schoolCalendarEvent.findFirst({
      where: { id: eventId, schoolId },
      include: { term: { select: { name: true, isClosed: true } } },
    });
    if (!existing) {
      throw new NotFoundException('Calendar event not found.');
    }
    assertTermRowOpen(existing.term);

    await this.prisma.schoolCalendarEvent.delete({
      where: { id: existing.id },
    });
    schoolAcademicCache.invalidate(schoolId);

    return this.getSchoolAcademicCalendar(userId, schoolId, existing.termId);
  }
}
