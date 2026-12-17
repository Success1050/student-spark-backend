import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { findAdminMembership } from '../../common/guards/admin-permission.guard.js';
import { isSessionClosed } from '../../common/utils/term-lock.util.js';

type HiddenReason = 'NO_PERMISSION';

export interface TermSnapshotFeeCategory {
  key: string;
  title: string;
  structuresCount: number;
  expectedKobo: number;
  collectedKobo: number;
  outstandingKobo: number;
  collectionRatePercent: number;
  invoicesCount: number;
  paidCount: number;
  partPaidCount: number;
  unpaidCount: number;
}

export interface TermSnapshotIntakeClass {
  classId: string | null;
  className: string;
  count: number;
  isTop: boolean;
}

interface TermLike {
  id: string;
  name: string;
  startDate: Date | null;
  endDate: Date | null;
  createdAt: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Fees + new-intake snapshot for the school admin "Session & Term" stats screen.
 * Read-only: never creates sessions/terms. Fee numbers follow FinanceService.getFinanceAnalytics
 * (collected = sum of invoice paidAmountKobo, outstanding = sum of balanceAmountKobo).
 */
@Injectable()
export class TermSnapshotService {
  constructor(private readonly prisma: PrismaService) {}

  async getSnapshot(
    actor: { userId: string; role?: string; membershipId?: string },
    schoolId: string,
    query: { sessionId?: string; termId?: string; details?: boolean },
  ) {
    const access = await this.resolveAccess(actor, schoolId);
    const { session, term, sessions } = await this.resolveScope(schoolId, query);
    const period = this.resolvePeriod(session.terms, term);

    const [fees, intake] = await Promise.all([
      access.fees ? this.buildFees(schoolId, session, term) : Promise.resolve(null),
      access.intake
        ? this.buildIntake(schoolId, period, {
            details: Boolean(query.details),
            showStudents: access.students,
            showTeachers: access.staff,
          })
        : Promise.resolve(null),
    ]);

    const hidden: { fees?: HiddenReason; intake?: HiddenReason } = {};
    if (!access.fees) hidden.fees = 'NO_PERMISSION';
    if (!access.intake) hidden.intake = 'NO_PERMISSION';

    return {
      scope: {
        mode: term ? ('TERM' as const) : ('SESSION' as const),
        session: { id: session.id, name: session.name },
        term: term ? { id: term.id, name: term.name } : null,
        periodStart: period.start.toISOString(),
        periodEnd: period.end.toISOString(),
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
          isClosed: t.isClosed,
          startDate: t.startDate,
          endDate: t.endDate,
        })),
      })),
      fees,
      intake,
      hidden,
    };
  }

  // ---------------------------------------------------------------------------
  // Access
  // ---------------------------------------------------------------------------

  private async resolveAccess(
    actor: { userId: string; role?: string; membershipId?: string },
    schoolId: string,
  ) {
    const all = { fees: true, intake: true, students: true, staff: true };
    if (!actor.userId) throw new ForbiddenException('Sign in to view school stats.');

    const user = await this.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { role: true, schoolId: true },
    });
    if (!user) throw new ForbiddenException('Sign in to view school stats.');
    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { id: true } });
    if (!school) throw new NotFoundException('Institution not found.');

    if (user.role === 'SUPER_ADMIN' || String(actor.role || '').toUpperCase() === 'SUPER_ADMIN') {
      return all;
    }

    let membership = await findAdminMembership(this.prisma, actor.userId, actor.membershipId, schoolId);
    if (membership && membership.schoolId !== schoolId) {
      membership = await findAdminMembership(this.prisma, actor.userId, undefined, schoolId);
    }
    if (!membership) {
      // Older admin accounts may have no membership row; fall back to the user's own school.
      if (user.role === 'SCHOOL_ADMIN' && user.schoolId === schoolId) return all;
      throw new ForbiddenException('Access denied to another institution.');
    }
    if (!membership.isRestrictedAdmin) return all;

    const perms = new Set(membership.adminPermissions || []);
    const students = perms.has('STUDENTS');
    const staff = perms.has('STAFF');
    return { fees: perms.has('FINANCE'), intake: students || staff, students, staff };
  }

  // ---------------------------------------------------------------------------
  // Scope + period
  // ---------------------------------------------------------------------------

  private async resolveScope(schoolId: string, query: { sessionId?: string; termId?: string }) {
    const sessions = await this.prisma.academicSession.findMany({
      where: { schoolId },
      include: { terms: { orderBy: { createdAt: 'asc' } } },
    });
    const year = (name: string) => {
      const m = String(name || '').match(/(19|20)\d{2}/);
      return m ? parseInt(m[0], 10) : 0;
    };
    sessions.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      const d = year(b.name) - year(a.name);
      if (d !== 0) return d;
      return b.createdAt.getTime() - a.createdAt.getTime();
    });

    const term = query.termId
      ? sessions.flatMap((s) => s.terms).find((t) => t.id === query.termId)
      : undefined;
    if (query.termId && !term) {
      throw new NotFoundException('Selected term does not belong to this institution.');
    }
    const session = term
      ? sessions.find((s) => s.id === term.sessionId)
      : query.sessionId
        ? sessions.find((s) => s.id === query.sessionId)
        : (sessions.find((s) => s.isCurrent) ?? sessions[0]);
    if (!session) throw new NotFoundException('Academic session not found for this institution.');
    return { session, term: term ?? null, sessions };
  }

  /** Term: startDate→endDate (fallbacks: createdAt; next term's startDate or now). Session: all terms. */
  resolvePeriod(terms: TermLike[], term: TermLike | null) {
    const now = new Date();
    const startOf = (t: TermLike) => t.startDate ?? t.createdAt;
    const ordered = [...terms].sort((a, b) => startOf(a).getTime() - startOf(b).getTime());
    const endOf = (t: TermLike): Date => {
      if (t.endDate) {
        const e = new Date(t.endDate);
        // A date-only end (midnight UTC) should still count that whole day.
        if (e.getUTCHours() === 0 && e.getUTCMinutes() === 0 && e.getUTCSeconds() === 0 && e.getUTCMilliseconds() === 0) {
          return new Date(e.getTime() + DAY_MS - 1);
        }
        return e;
      }
      const idx = ordered.findIndex((x) => x.id === t.id);
      const next = idx >= 0 ? ordered[idx + 1] : undefined;
      if (next?.startDate) return new Date(next.startDate.getTime() - 1);
      return now;
    };

    if (term) return { start: startOf(term), end: endOf(term) };
    if (ordered.length === 0) return { start: now, end: now };
    const start = new Date(Math.min(...ordered.map((t) => startOf(t).getTime())));
    const end = new Date(Math.max(...ordered.map((t) => endOf(t).getTime())));
    return { start, end };
  }

  // ---------------------------------------------------------------------------
  // Fees
  // ---------------------------------------------------------------------------

  private async buildFees(
    schoolId: string,
    session: { id: string; name: string; terms: TermLike[] },
    term: TermLike | null,
  ) {
    const sessionName = { equals: session.name, mode: 'insensitive' as const };
    const scopeOr = term
      ? [
          { termId: term.id },
          { termId: null, sessionName, termOrSemester: { equals: term.name, mode: 'insensitive' as const } },
        ]
      : [{ termId: { in: session.terms.map((t) => t.id) } }, { termId: null, sessionName }];

    const structures = await this.prisma.feeStructure.findMany({
      where: { schoolId, approvalStatus: 'APPROVED', isPublished: true, OR: scopeOr },
      select: { id: true, title: true },
      orderBy: { createdAt: 'asc' },
    });
    const invoices = structures.length
      ? await this.prisma.studentInvoice.findMany({
          where: { schoolId, feeStructureId: { in: structures.map((s) => s.id) } },
          select: {
            feeStructureId: true,
            totalAmountKobo: true,
            paidAmountKobo: true,
            balanceAmountKobo: true,
            status: true,
          },
        })
      : [];

    const keyOf = (title: string) => String(title || '').trim().replace(/\s+/g, ' ').toLowerCase() || 'untitled';
    const categories = new Map<string, TermSnapshotFeeCategory>();
    const structureKey = new Map<string, string>();
    for (const s of structures) {
      const key = keyOf(s.title);
      structureKey.set(s.id, key);
      const cat = categories.get(key);
      if (cat) cat.structuresCount += 1;
      else
        categories.set(key, {
          key,
          title: String(s.title || '').trim().replace(/\s+/g, ' ') || 'Untitled fee',
          structuresCount: 1,
          expectedKobo: 0,
          collectedKobo: 0,
          outstandingKobo: 0,
          collectionRatePercent: 0,
          invoicesCount: 0,
          paidCount: 0,
          partPaidCount: 0,
          unpaidCount: 0,
        });
    }
    for (const inv of invoices) {
      const cat = categories.get(structureKey.get(inv.feeStructureId) || '');
      if (!cat) continue;
      cat.invoicesCount += 1;
      cat.expectedKobo += inv.totalAmountKobo;
      cat.collectedKobo += inv.paidAmountKobo;
      cat.outstandingKobo += Math.max(0, inv.balanceAmountKobo);
      // Same buckets as FinanceService.getFinanceConfigOptions class stats.
      if (inv.status === 'PAID' || inv.balanceAmountKobo <= 0) cat.paidCount += 1;
      else if (inv.paidAmountKobo > 0) cat.partPaidCount += 1;
      else cat.unpaidCount += 1;
    }

    const rate = (collected: number, expected: number) =>
      expected > 0 ? Math.round((collected / expected) * 100) : 0;
    const list = Array.from(categories.values())
      .map((c) => ({ ...c, collectionRatePercent: rate(c.collectedKobo, c.expectedKobo) }))
      .sort((a, b) => b.expectedKobo - a.expectedKobo || a.title.localeCompare(b.title));
    const sum = (f: (c: TermSnapshotFeeCategory) => number) => list.reduce((acc, c) => acc + f(c), 0);
    const totalExpectedKobo = sum((c) => c.expectedKobo);
    const totalCollectedKobo = sum((c) => c.collectedKobo);

    return {
      totalExpectedKobo,
      totalCollectedKobo,
      totalOutstandingKobo: sum((c) => c.outstandingKobo),
      collectionRatePercent: rate(totalCollectedKobo, totalExpectedKobo),
      structuresCount: structures.length,
      invoicesCount: sum((c) => c.invoicesCount),
      paidCount: sum((c) => c.paidCount),
      partPaidCount: sum((c) => c.partPaidCount),
      unpaidCount: sum((c) => c.unpaidCount),
      categories: list,
    };
  }

  // ---------------------------------------------------------------------------
  // Intake
  // ---------------------------------------------------------------------------

  private async buildIntake(
    schoolId: string,
    period: { start: Date; end: Date },
    opts: { details: boolean; showStudents: boolean; showTeachers: boolean },
  ) {
    const memberships = await this.prisma.membership.findMany({
      where: {
        schoolId,
        role: { in: ['STUDENT', 'TEACHER'] },
        createdAt: { gte: period.start, lte: period.end },
      },
      select: {
        role: true,
        loginId: true,
        createdAt: true,
        user: {
          select: {
            id: true,
            fullName: true,
            avatarUrl: true,
            classId: true,
            studentProfile: { select: { id: true, schoolId: true, classId: true, matricOrAdmissionNo: true } },
            teacherProfile: { select: { id: true, schoolId: true, staffId: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const studentRows = memberships.filter((m) => m.role === 'STUDENT');
    const teacherRows = memberships.filter((m) => m.role === 'TEACHER');
    const studentIds = studentRows.map((m) => m.user.id);

    const [enrollments, classes] = await Promise.all([
      studentIds.length
        ? this.prisma.classEnrollment.findMany({
            where: { studentId: { in: studentIds }, schoolClass: { schoolId } },
            select: { studentId: true, classId: true, enrolledAt: true },
            orderBy: { enrolledAt: 'desc' },
          })
        : Promise.resolve([] as Array<{ studentId: string; classId: string; enrolledAt: Date }>),
      this.prisma.schoolClass.findMany({ where: { schoolId }, select: { id: true, name: true } }),
    ]);
    const classNames = new Map(classes.map((c) => [c.id, c.name]));
    const enrolledClass = new Map<string, string>();
    for (const e of enrollments) if (!enrolledClass.has(e.studentId)) enrolledClass.set(e.studentId, e.classId);

    const classOf = (m: (typeof studentRows)[number]): string | null => {
      const candidates = [
        enrolledClass.get(m.user.id),
        m.user.studentProfile?.schoolId === schoolId ? m.user.studentProfile?.classId : null,
        m.user.classId,
      ];
      return candidates.find((c): c is string => Boolean(c && classNames.has(c))) ?? null;
    };

    const students = studentRows.map((m) => {
      const classId = classOf(m);
      const profile = m.user.studentProfile?.schoolId === schoolId ? m.user.studentProfile : null;
      return {
        userId: m.user.id,
        studentProfileId: profile?.id ?? null,
        fullName: m.user.fullName,
        avatarUrl: m.user.avatarUrl,
        loginId: m.loginId,
        matricOrAdmissionNo: profile?.matricOrAdmissionNo ?? null,
        classId,
        className: classId ? classNames.get(classId) || 'Class' : null,
        joinedAt: m.createdAt.toISOString(),
      };
    });
    const teachers = teacherRows.map((m) => {
      const profile = m.user.teacherProfile?.schoolId === schoolId ? m.user.teacherProfile : null;
      return {
        userId: m.user.id,
        teacherProfileId: profile?.id ?? null,
        fullName: m.user.fullName,
        avatarUrl: m.user.avatarUrl,
        loginId: m.loginId,
        staffId: profile?.staffId ?? null,
        joinedAt: m.createdAt.toISOString(),
      };
    });

    const counts = new Map<string, number>();
    for (const s of students) counts.set(s.classId ?? '', (counts.get(s.classId ?? '') || 0) + 1);
    const byClass: TermSnapshotIntakeClass[] = Array.from(counts.entries())
      .map(([classId, count]) => ({
        classId: classId || null,
        className: classId ? classNames.get(classId) || 'Class' : 'No class yet',
        count,
        isTop: false,
      }))
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        if (!a.classId !== !b.classId) return a.classId ? -1 : 1;
        return a.className.localeCompare(b.className);
      });
    const top = byClass.find((c) => c.classId && c.count > 0) || null;
    if (top) top.isTop = true;

    return {
      newStudents: students.length,
      newTeachers: teachers.length,
      total: students.length + teachers.length,
      byClass,
      topClass: top ? { classId: top.classId, className: top.className, count: top.count } : null,
      ...(opts.details
        ? {
            students: opts.showStudents ? students : null,
            teachers: opts.showTeachers ? teachers : null,
          }
        : {}),
    };
  }
}
