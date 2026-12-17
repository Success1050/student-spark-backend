import { ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../../database/prisma.service.js';

/**
 * Closed-term lock shared by every module that writes records tied to an
 * AcademicTerm (grades, report cards, traits, attendance, exam papers,
 * calendar events...).
 *
 * Once a term is closed its records are final for EVERYONE, school admins
 * included. The only way to change them is to reopen the term
 * (AssessmentsGradingService.updateTermStatus with isClosed=false).
 *
 * Finance (fees, invoices, payments) is intentionally NOT locked: parents
 * keep paying old debts after a term closes.
 */

type TermDb = Pick<PrismaService, 'academicTerm' | 'academicSession'>;

export function closedTermMessage(termName?: string | null): string {
  return `${termName || 'This term'} is closed. Records are final. A school admin can reopen the term to make changes.`;
}

export function closedSessionMessage(sessionName?: string | null): string {
  return `${sessionName || 'This session'} is closed. Records are final. A school admin can reopen a term to make changes.`;
}

/** Throws a ForbiddenException when the given term is closed. No-op for a null/unknown term. */
export function assertTermRowOpen(
  term: { name?: string | null; isClosed?: boolean | null } | null | undefined,
): void {
  if (term && term.isClosed) {
    throw new ForbiddenException(closedTermMessage(term.name));
  }
}

/**
 * Rejects a write tied to `termId` when that term is closed.
 * A missing termId (null/undefined) is allowed: the record isn't tied to a term.
 */
export async function assertTermOpenForWrite(
  db: TermDb,
  termId: string | null | undefined,
): Promise<void> {
  if (!termId) return;
  const term = await db.academicTerm.findUnique({
    where: { id: termId },
    select: { name: true, isClosed: true },
  });
  assertTermRowOpen(term);
}

/**
 * Rejects a write tied to a whole session when the session is closed
 * (it has at least one term and all of its terms are closed).
 */
export async function assertSessionOpenForWrite(
  db: TermDb,
  sessionId: string | null | undefined,
): Promise<void> {
  if (!sessionId) return;
  const session = await db.academicSession.findUnique({
    where: { id: sessionId },
    select: { name: true, terms: { select: { isClosed: true } } },
  });
  if (session && isSessionClosed(session.terms)) {
    throw new ForbiddenException(closedSessionMessage(session.name));
  }
}

/**
 * Rejects a write dated `date` (attendance, slips) when the term it falls in
 * is closed. The term is the one whose start/end dates cover the date,
 * otherwise the school's current term (same rule as the attendance lock).
 */
export async function assertTermOpenForDate(
  db: TermDb,
  schoolId: string,
  date: Date = new Date(),
): Promise<void> {
  const terms = await db.academicTerm.findMany({
    where: { session: { schoolId } },
    select: { name: true, isClosed: true, isCurrent: true, startDate: true, endDate: true },
  });
  const ts = date.getTime();
  const byDate = terms.find((t) => {
    if (!t.startDate || !t.endDate) return false;
    const start = new Date(t.startDate).setUTCHours(0, 0, 0, 0);
    const end = new Date(t.endDate).setUTCHours(23, 59, 59, 999);
    return ts >= start && ts <= end;
  });
  assertTermRowOpen(byDate ?? terms.find((t) => t.isCurrent));
}

/** A session is closed when it has at least one term and every term is closed. */
export function isSessionClosed(
  terms: Array<{ isClosed?: boolean | null }> | null | undefined,
): boolean {
  return Array.isArray(terms) && terms.length > 0 && terms.every((t) => Boolean(t.isClosed));
}

type PickableTerm = {
  id: string;
  isCurrent?: boolean | null;
  isEnabled?: boolean | null;
  isClosed?: boolean | null;
  createdAt?: Date | string | null;
  startDate?: Date | string | null;
};

const termTime = (t: PickableTerm) => {
  const raw = t.startDate ?? t.createdAt;
  const ms = raw ? new Date(raw).getTime() : 0;
  return Number.isFinite(ms) ? ms : 0;
};

/**
 * Default term for pickers: the current term when it is open, otherwise the
 * latest open enabled term, otherwise null (every term is closed).
 * `terms` is expected in display order (newest session first, terms oldest
 * first) when dates are missing; dated terms are compared by start date.
 */
export function pickDefaultOpenTerm<T extends PickableTerm>(terms: T[]): T | null {
  const current = terms.find((t) => t.isCurrent && !t.isClosed);
  if (current) return current;
  const open = terms
    .map((t, idx) => ({ t, idx }))
    .filter(({ t }) => !t.isClosed && (t.isEnabled || t.isCurrent));
  if (open.length === 0) return null;
  open.sort((a, b) => termTime(b.t) - termTime(a.t) || a.idx - b.idx);
  return open[0].t;
}
