import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { MasteryService, lagosDate, subjectKeyOf } from '../mastery.service.js';
import { lagosMidnight } from '../drills/drill-utils.js';
import { StudyStatsService } from './study-stats.service.js';

const DAY_MS = 86_400_000;
const MAX_SUBJECTS = 40;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

type Source = 'saved' | 'exam' | 'notes' | 'mastery';
type ReadinessRow = Awaited<ReturnType<MasteryService['readiness']>>['subjects'][number];

interface Bucket {
  dedupe: string;
  name: string;
  subjectKey: string;
  /** Every mastery / focus key that belongs to this subject. */
  keys: Set<string>;
  sources: Set<Source>;
  examCode: string | null;
  saved: { id: string; examDate: Date | null; weeklyGoalMinutes: number | null; color: string | null } | null;
  trackDate: Date | null;
}

interface Context {
  buckets: Bucket[];
  readiness: Map<string, ReadinessRow>;
  notes: { id: string; title: string; courseCode: string; createdAt: Date }[];
  papers: { id: string; title: string; subject: string; year: string; createdAt: Date }[];
}

const clean = (v: unknown, max = 80) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
const lc = (v: string) => v.toLowerCase();
const keyRank = (k: string) => (k.startsWith('COURSE:') ? 2 : k.startsWith('SUBJECT:') ? 3 : 1);

/** Loose "is this item about this subject" check (exact, or one name contains the other for 3+ chars). */
function nameMatches(subject: string, other: string): boolean {
  const a = lc(clean(subject));
  const b = lc(clean(other));
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length < 3 || b.length < 3) return false;
  return a.includes(b) || b.includes(a);
}

@Injectable()
export class SubjectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mastery: MasteryService,
    private readonly stats: StudyStatsService,
  ) {}

  // ─────────────────────────── merge ───────────────────────────

  private async context(userId: string): Promise<Context> {
    const [saved, tracks, notes, papers, readiness] = await Promise.all([
      this.prisma.studySubject.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.examTrackEnrollment.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.note.findMany({
        where: { userId },
        select: { id: true, title: true, courseCode: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 500,
      }),
      this.prisma.pastQuestion.findMany({
        where: { userId },
        select: { id: true, title: true, subject: true, year: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 300,
      }),
      this.mastery.readiness(userId),
    ]);

    const byDedupe = new Map<string, Bucket>();
    const order: Bucket[] = [];
    const add = (name: string, subjectKey: string, source: Source, examCode: string | null = null): Bucket | null => {
      const display = clean(name);
      if (!display || lc(display) === 'general') return null;
      let dedupe = lc(display);
      const existing = byDedupe.get(dedupe);
      // Same subject in two different exams (JAMB Biology vs WAEC Biology) stays separate.
      if (existing && examCode && existing.examCode && existing.examCode !== examCode) dedupe = `${lc(examCode)}:${dedupe}`;
      let b = byDedupe.get(dedupe);
      if (!b) {
        b = { dedupe, name: display, subjectKey, keys: new Set(), sources: new Set(), examCode, saved: null, trackDate: null };
        byDedupe.set(dedupe, b);
        order.push(b);
      } else if (keyRank(subjectKey) < keyRank(b.subjectKey)) {
        b.subjectKey = subjectKey;
        if (examCode) b.examCode = examCode;
      }
      b.keys.add(subjectKey);
      b.sources.add(source);
      return b;
    };

    for (const t of tracks) {
      for (const subj of t.subjects) {
        const b = add(subj, subjectKeyOf({ examCode: t.examCode, subject: subj }), 'exam', clean(t.examCode).toUpperCase());
        if (b && t.targetDate && (!b.trackDate || t.targetDate < b.trackDate)) b.trackDate = t.targetDate;
      }
    }
    for (const s of saved) {
      const b = add(s.name, subjectKeyOf({ subject: s.name }), 'saved');
      if (b) b.saved = { id: s.id, examDate: s.examDate, weeklyGoalMinutes: s.weeklyGoalMinutes, color: s.color };
    }
    const readinessMap = new Map<string, ReadinessRow>();
    for (const r of readiness.subjects) {
      readinessMap.set(r.subjectKey, r);
      const name = r.subjectKey.startsWith('COURSE:') ? r.subjectKey.slice(7) : r.subject;
      add(name, r.subjectKey, 'mastery', r.examCode);
    }
    for (const n of notes) {
      const code = clean(n.courseCode).toUpperCase();
      if (code && code !== 'GENERAL') add(code, subjectKeyOf({ courseCode: code }), 'notes');
    }

    return { buckets: order.slice(0, MAX_SUBJECTS), readiness: readinessMap, notes, papers };
  }

  /** Best readiness row among a subject's keys (prefer exam keys, then most practice). */
  private readinessOf(b: Bucket, ctx: Context): ReadinessRow | null {
    const rows = [...b.keys].map((k) => ctx.readiness.get(k)).filter((r): r is ReadinessRow => Boolean(r));
    if (!rows.length) return null;
    rows.sort((x, y) => keyRank(x.subjectKey) - keyRank(y.subjectKey) || y.topicsPractised - x.topicsPractised);
    const primary = rows.find((r) => r.subjectKey === b.subjectKey);
    return primary && (primary.topicsPractised > 0 || rows.every((r) => r.topicsPractised === 0)) ? primary : rows.sort((x, y) => y.topicsPractised - x.topicsPractised)[0];
  }

  private notesFor(b: Bucket, ctx: Context) {
    const codes = new Set([...b.keys].filter((k) => k.startsWith('COURSE:')).map((k) => k.slice(7)));
    return ctx.notes.filter((n) => {
      const code = clean(n.courseCode).toUpperCase();
      if (codes.has(code)) return true;
      if (code && code !== 'GENERAL' && lc(code) === lc(b.name)) return true;
      return b.name.length >= 4 && lc(n.title).includes(lc(b.name));
    });
  }

  private papersFor(b: Bucket, ctx: Context) {
    return ctx.papers.filter((p) => nameMatches(b.name, p.subject) || (b.name.length >= 4 && lc(p.title).includes(lc(b.name))));
  }

  /** Minutes per week to close the readiness gap before the exam (no exam: steady upkeep). */
  static suggestedMinutes(readiness: number, daysToExam: number | null): number {
    const gap = Math.max(0, 100 - readiness);
    let minutes: number;
    if (daysToExam !== null && daysToExam >= 0) {
      // ~12 minutes of focused work per readiness point, spread over the weeks left.
      const weeks = Math.max(1, daysToExam / 7);
      minutes = (gap * 12) / weeks;
      minutes = Math.min(900, Math.max(60, minutes));
    } else {
      minutes = Math.min(360, Math.max(60, 60 + gap * 3));
    }
    return Math.round(minutes / 15) * 15;
  }

  private nextExam(b: Bucket): { date: Date | null; source: 'saved' | 'exam_track' | null } {
    if (b.saved?.examDate) return { date: b.saved.examDate, source: 'saved' };
    if (b.trackDate) return { date: b.trackDate, source: 'exam_track' };
    return { date: null, source: null };
  }

  private daysTo(date: Date | null): number | null {
    if (!date) return null;
    const today = lagosMidnight(lagosDate());
    return Math.floor((date.getTime() - today.getTime()) / DAY_MS);
  }

  private async focusThisWeek(userId: string) {
    const { start, end, weekStart } = this.stats.thisWeek();
    const sessions = await this.prisma.focusSession.findMany({
      where: { userId, startedAt: { gte: start, lt: end }, focusedSeconds: { gt: 0 } },
      select: { subject: true, subjectKey: true, focusedSeconds: true },
    });
    return { weekStart, sessions };
  }

  private focusMatches(b: Bucket, s: { subject: string | null; subjectKey: string | null }) {
    if (s.subjectKey && b.keys.has(s.subjectKey)) return true;
    if (s.subjectKey && lc(s.subjectKey) === lc(b.subjectKey)) return true;
    return Boolean(s.subject) && lc(clean(s.subject)) === lc(b.name);
  }

  private summary(b: Bucket, ctx: Context, focusSeconds: number) {
    const r = this.readinessOf(b, ctx);
    const readiness = r?.readiness ?? 0;
    const exam = this.nextExam(b);
    const daysToExam = this.daysTo(exam.date);
    const autoMinutes = SubjectsService.suggestedMinutes(readiness, daysToExam);
    const goal = b.saved?.weeklyGoalMinutes ?? null;
    const notes = this.notesFor(b, ctx);
    const papers = this.papersFor(b, ctx);
    const examTrack = b.examCode && b.sources.has('exam') ? { examCode: b.examCode, subject: b.name } : null;
    const topicsTotal = r?.syllabusTopics || null;
    return {
      subjectKey: b.subjectKey,
      keys: [...b.keys],
      name: b.name,
      examCode: b.examCode,
      color: b.saved?.color ?? null,
      saved: Boolean(b.saved),
      savedId: b.saved?.id ?? null,
      sources: [...b.sources],
      readiness,
      practised: Boolean(r && r.topicsPractised > 0),
      topicsPractised: r?.topicsPractised ?? 0,
      topicsTotal,
      weakest: (r?.weakest || []).slice(0, 2).map((w) => ({ topic: w.topic, score: w.score, subjectKey: r!.subjectKey })),
      examDate: exam.date ? exam.date.toISOString() : null,
      examDateSource: exam.source,
      daysToExam: daysToExam !== null && daysToExam >= 0 ? daysToExam : null,
      weeklyGoalMinutes: goal,
      focusMinutesThisWeek: Math.round(focusSeconds / 60),
      suggestedWeeklyMinutes: goal ?? autoMinutes,
      autoSuggestedWeeklyMinutes: autoMinutes,
      goalSource: goal ? ('saved' as const) : ('auto' as const),
      counts: { notes: notes.length, pastQuestions: papers.length },
      links: {
        notes: notes.slice(0, 3).map((n) => ({ id: n.id, title: n.title, href: `/notesDetails?id=${encodeURIComponent(n.id)}` })),
        pastQuestions: papers.slice(0, 3).map((p) => ({
          id: p.id,
          title: p.title,
          year: p.year,
          href: `/pqStudy?pastQuestionId=${encodeURIComponent(p.id)}`,
        })),
        examTrack: examTrack
          ? {
              ...examTrack,
              href: `/exam-tracks/subject?examCode=${encodeURIComponent(examTrack.examCode)}&subject=${encodeURIComponent(examTrack.subject)}`,
            }
          : null,
      },
      lastPracticedAt: r?.lastPracticedAt ?? null,
    };
  }

  // ─────────────────────────── API ───────────────────────────

  async list(userId: string) {
    const [ctx, focus] = await Promise.all([this.context(userId), this.focusThisWeek(userId)]);
    const subjects = ctx.buckets.map((b) => {
      const secs = focus.sessions.filter((s) => this.focusMatches(b, s)).reduce((t, s) => t + s.focusedSeconds, 0);
      return this.summary(b, ctx, secs);
    });
    // Nearest exam first, then saved, then most recently practised.
    subjects.sort((a, b) => {
      const da = a.daysToExam ?? Number.MAX_SAFE_INTEGER;
      const db = b.daysToExam ?? Number.MAX_SAFE_INTEGER;
      if (da !== db) return da - db;
      if (a.saved !== b.saved) return a.saved ? -1 : 1;
      return (b.lastPracticedAt?.getTime() || 0) - (a.lastPracticedAt?.getTime() || 0);
    });
    const totalFocusMinutes = Math.round(focus.sessions.reduce((t, s) => t + s.focusedSeconds, 0) / 60);
    return {
      success: true,
      weekStart: focus.weekStart,
      totalFocusMinutesThisWeek: totalFocusMinutes,
      subjects,
    };
  }

  private findBucket(ctx: Context, subjectKey: string): Bucket | null {
    const key = clean(subjectKey, 200);
    if (!key) return null;
    return (
      ctx.buckets.find((b) => b.subjectKey === key) ||
      ctx.buckets.find((b) => b.keys.has(key)) ||
      ctx.buckets.find((b) => lc(b.subjectKey) === lc(key) || lc(b.name) === lc(key.replace(/^(SUBJECT|COURSE):/i, ''))) ||
      null
    );
  }

  async detail(userId: string, subjectKey: string) {
    const ctx = await this.context(userId);
    const b = this.findBucket(ctx, subjectKey);
    if (!b) throw new NotFoundException('Subject not found');
    const keys = [...b.keys];
    const todayStart = lagosMidnight(lagosDate());
    const { start, end } = this.stats.thisWeek();

    const [mastery, syllabus, recentFocus, tasks] = await Promise.all([
      this.prisma.topicMastery.findMany({ where: { userId, subjectKey: { in: keys } }, orderBy: { score: 'asc' } }),
      b.examCode
        ? this.prisma.syllabusTopic.findMany({ where: { examCode: b.examCode, subject: b.name }, select: { topic: true, weight: true } })
        : Promise.resolve([] as { topic: string; weight: number }[]),
      this.prisma.focusSession.findMany({
        where: {
          userId,
          focusedSeconds: { gt: 0 },
          OR: [{ subjectKey: { in: keys } }, { subject: { equals: b.name, mode: 'insensitive' } }],
        },
        orderBy: { startedAt: 'desc' },
        take: 20,
        select: { id: true, subject: true, topic: true, focusedSeconds: true, plannedMinutes: true, status: true, startedAt: true, deepFocus: true },
      }),
      this.prisma.studyTask.findMany({
        where: { userId, completed: false, date: { gte: todayStart } },
        orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
        take: 200,
        select: { id: true, title: true, topic: true, courseCode: true, date: true, startTime: true, durationMinutes: true, linkType: true, linkId: true, linkMeta: true },
      }),
    ]);

    // Topics: practised ones with scores + unpractised syllabus topics.
    const topicMap = new Map<
      string,
      { topic: string; subjectKey: string; score: number | null; attempts: number; weight: number | null; lastPracticedAt: Date | null }
    >();
    for (const m of mastery) {
      const k = lc(m.topic);
      const prev = topicMap.get(k);
      if (!prev || (prev.attempts || 0) < m.attempts) {
        topicMap.set(k, { topic: m.topic, subjectKey: m.subjectKey, score: m.attempts > 0 ? Math.round(m.score) : null, attempts: m.attempts, weight: null, lastPracticedAt: m.lastPracticedAt });
      }
    }
    for (const s of syllabus) {
      const k = lc(s.topic);
      const prev = topicMap.get(k);
      if (prev) prev.weight = s.weight;
      else topicMap.set(k, { topic: s.topic, subjectKey: b.subjectKey, score: null, attempts: 0, weight: s.weight, lastPracticedAt: null });
    }
    const topics = [...topicMap.values()].sort((x, y) => {
      if ((x.score === null) !== (y.score === null)) return x.score === null ? 1 : -1;
      return (x.score ?? 0) - (y.score ?? 0);
    });

    const matchingTasks = tasks
      .filter((t) => {
        const meta = (t.linkMeta && typeof t.linkMeta === 'object' ? t.linkMeta : {}) as Record<string, unknown>;
        if (typeof meta.subjectKey === 'string' && b.keys.has(meta.subjectKey)) return true;
        if (typeof meta.subject === 'string' && lc(clean(meta.subject)) === lc(b.name)) return true;
        const code = clean(t.courseCode);
        if (code && lc(code) !== 'general' && (lc(code) === lc(b.name) || b.keys.has(`COURSE:${code.toUpperCase()}`))) return true;
        return b.name.length >= 4 && lc(t.title).includes(lc(b.name));
      })
      .slice(0, 15);

    const weekSeconds = recentFocus.filter((f) => f.startedAt >= start && f.startedAt < end).reduce((t, f) => t + f.focusedSeconds, 0);
    const summary = this.summary(b, ctx, weekSeconds);
    const notes = this.notesFor(b, ctx);
    const papers = this.papersFor(b, ctx);

    return {
      success: true,
      subject: summary,
      notes: notes.slice(0, 50).map((n) => ({
        id: n.id,
        title: n.title,
        courseCode: n.courseCode,
        createdAt: n.createdAt,
        href: `/notesDetails?id=${encodeURIComponent(n.id)}`,
      })),
      pastQuestions: papers.slice(0, 50).map((p) => ({
        id: p.id,
        title: p.title,
        subject: p.subject,
        year: p.year,
        createdAt: p.createdAt,
        href: `/pqStudy?pastQuestionId=${encodeURIComponent(p.id)}`,
      })),
      topics,
      focusSessions: recentFocus.map((f) => ({
        id: f.id,
        topic: f.topic,
        minutes: Math.round(f.focusedSeconds / 60),
        plannedMinutes: f.plannedMinutes,
        status: f.status,
        deepFocus: f.deepFocus,
        startedAt: f.startedAt,
      })),
      upcomingTasks: matchingTasks.map((t) => ({
        id: t.id,
        title: t.title,
        topic: t.topic,
        date: t.date,
        startTime: t.startTime,
        durationMinutes: t.durationMinutes,
        linkType: t.linkType,
        linkId: t.linkId,
      })),
    };
  }

  async save(userId: string, body: { id?: unknown; name?: unknown; examDate?: unknown; weeklyGoalMinutes?: unknown; color?: unknown }) {
    const name = clean(body?.name, 60);
    if (name.length < 2) throw new BadRequestException('Enter a subject name (at least 2 characters).');

    let examDate: Date | null | undefined;
    if (body?.examDate === null || body?.examDate === '') examDate = null;
    else if (body?.examDate !== undefined) {
      const raw = String(body.examDate);
      const d = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? lagosMidnight(raw) : new Date(raw);
      if (Number.isNaN(d.getTime())) throw new BadRequestException('Exam date is not a valid date.');
      if (d.getTime() < Date.now() - 2 * 365 * DAY_MS || d.getTime() > Date.now() + 5 * 365 * DAY_MS) {
        throw new BadRequestException('Exam date looks wrong. Please check it.');
      }
      examDate = d;
    }

    let weeklyGoalMinutes: number | null | undefined;
    if (body?.weeklyGoalMinutes === null || body?.weeklyGoalMinutes === '') weeklyGoalMinutes = null;
    else if (body?.weeklyGoalMinutes !== undefined) {
      const n = Math.round(Number(body.weeklyGoalMinutes));
      if (!Number.isFinite(n) || n < 15 || n > 3000) throw new BadRequestException('Weekly goal must be between 15 and 3000 minutes.');
      weeklyGoalMinutes = n;
    }

    let color: string | null | undefined;
    if (body?.color === null || body?.color === '') color = null;
    else if (body?.color !== undefined) {
      const c = String(body.color).trim();
      if (!COLOR_RE.test(c)) throw new BadRequestException('Color must look like #RRGGBB.');
      color = c;
    }

    const data = {
      ...(examDate !== undefined ? { examDate } : {}),
      ...(weeklyGoalMinutes !== undefined ? { weeklyGoalMinutes } : {}),
      ...(color !== undefined ? { color } : {}),
    };

    // Editing an existing row (rename allowed).
    const id = typeof body?.id === 'string' ? body.id : null;
    if (id) {
      const row = await this.prisma.studySubject.findFirst({ where: { id, userId } });
      if (!row) throw new NotFoundException('Subject not found');
      const clash = await this.prisma.studySubject.findFirst({ where: { userId, id: { not: id }, name: { equals: name, mode: 'insensitive' } } });
      if (clash) throw new BadRequestException(`You already have a subject called "${clash.name}".`);
      const saved = await this.prisma.studySubject.update({ where: { id }, data: { name, ...data } });
      return { success: true, subject: saved };
    }

    // Create, or update the one with the same name (case-insensitive).
    const existing = await this.prisma.studySubject.findFirst({ where: { userId, name: { equals: name, mode: 'insensitive' } } });
    if (existing) {
      const saved = await this.prisma.studySubject.update({ where: { id: existing.id }, data });
      return { success: true, subject: saved, updated: true };
    }
    const count = await this.prisma.studySubject.count({ where: { userId } });
    if (count >= MAX_SUBJECTS) throw new BadRequestException(`You can save up to ${MAX_SUBJECTS} subjects.`);
    const saved = await this.prisma.studySubject.create({ data: { userId, name, ...data } });
    return { success: true, subject: saved, created: true };
  }

  async remove(userId: string, id: string) {
    const res = await this.prisma.studySubject.deleteMany({ where: { id, userId } });
    if (!res.count) throw new NotFoundException('Subject not found');
    return { success: true };
  }
}
