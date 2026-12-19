import { BadRequestException, ForbiddenException, HttpException, Injectable, Logger } from '@nestjs/common';
import type { StudyTask } from '@prisma/client';
import { randomUUID } from 'crypto';
import { getRandomColor } from '../../../common/utils/helpers.util.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { MasteryService, subjectKeyOf } from '../mastery.service.js';
import { PremiumStudyService } from '../premium-study.service.js';
import {
  addDays,
  buildTaskLinks,
  dayStart,
  daysBetween,
  DEFAULT_START_MIN,
  formatClock,
  lagosDay,
  lagosInstant,
  lagosMinutesOf,
  parseExamDay,
  STUDY_TASK_LINK_TYPES,
  StudyTaskLinkType,
} from './study-plan-links.util.js';
import { markStudyTasksChanged } from '../../../common/utils/study-task-signal.js';

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

/** One step of a ready-to-go study session (stored in StudyTask.linkMeta.steps). */
export type SessionStepType = 'NOTE' | 'QUIZ' | 'DRILL' | 'EXAM_TOPIC' | 'PAST_QUESTION' | 'FOCUS';

export interface SessionStep {
  type: SessionStepType;
  label: string;
  minutes: number;
  noteId?: string;
  quizId?: string;
  pastQuestionId?: string;
  examCode?: string;
  subject?: string;
  subjectKey?: string;
  topic?: string;
  /** DRILL: 'fix' = targeted topic drill, 'daily' = due review questions. */
  mode?: 'fix' | 'daily';
}

export interface SmartRebuildDto {
  examDate?: string | null;
  hoursPerDay?: number | string | null;
  days?: number | string | null;
  subjects?: string[] | string | null;
}

export type StudyNowActionType = 'TASK' | 'NOTE' | 'QUIZ' | 'DRILL' | 'EXAM_TOPIC' | 'PAST_QUESTION' | 'FOCUS';

export interface StudyNowAction {
  type: StudyNowActionType;
  /** expo-router path for the mobile app. */
  route: string;
  params: Record<string, string>;
  /** Path for the web student app. */
  webHref: string;
  studyTaskId?: string;
  steps?: SessionStep[];
}

export interface StudyNowSuggestion {
  kind: 'OVERDUE_TASK' | 'DUE_REVIEW' | 'WEAK_TOPIC' | 'NEXT_TASK' | 'FOCUS';
  title: string;
  reason: string;
  minutes: number;
  action: StudyNowAction;
}

type ItemSource = 'WEAK' | 'UNPRACTISED' | 'MISSED' | 'SUBJECT';

interface FocusItem {
  key: string;
  subjectKey: string;
  subject: string;
  examCode: string | null;
  courseCode: string | null;
  topic: string;
  /** Mastery score 0-100; null = never practised. */
  score: number | null;
  source: ItemSource;
  syllabusWeight: number;
  dueCount: number;
  subjectReadiness: number | null;
  examDay: string | null;
  weight: number;
  note?: { id: string; title: string } | null;
  quizId?: string | null;
}

interface Interval {
  start: number;
  end: number;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const DAY_END_MIN = 22 * 60 + 30;
const EARLIEST_START_MIN = 7 * 60;
const BREAK_MIN = 10;
const MAX_ITEMS = 24;

const norm = (v: unknown) =>
  String(v || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const looseMatch = (a: unknown, b: unknown) => {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  return x === y || (x.length >= 3 && y.includes(x)) || (y.length >= 3 && x.includes(y));
};

const metaOf = (t: { linkMeta: unknown }) =>
  (t.linkMeta && typeof t.linkMeta === 'object' && !Array.isArray(t.linkMeta) ? t.linkMeta : {}) as Record<string, any>;

const hasRealTime = (t: { startTime: Date; endTime: Date }) => t.startTime.getTime() !== t.endTime.getTime();

const roundUp = (min: number, step = 15) => Math.ceil(min / step) * step;

const shortDay = (day: string) =>
  dayStart(day).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

const qs = (params: Record<string, string>) =>
  Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');

const withQuery = (path: string, params: Record<string, string>) => {
  const q = qs(params);
  return q ? `${path}${path.includes('?') ? '&' : '?'}${q}` : path;
};

const clean = (params: Record<string, string | undefined | null>) => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && String(v) !== '') out[k] = String(v);
  return out;
};

/** First free gap of `dur` minutes in [from, to) avoiding `busy`. */
function findGap(busy: Interval[], from: number, to: number, dur: number): number | null {
  const sorted = [...busy].sort((a, b) => a.start - b.start);
  let cursor = from;
  for (const b of sorted) {
    if (b.end <= cursor) continue;
    if (b.start >= cursor + dur) break;
    cursor = Math.max(cursor, b.end);
  }
  return cursor + dur <= to ? cursor : null;
}

/** Mobile + web route for one session step (or a whole task's main step). */
export function routeForStep(step: SessionStep, ctx: { studyTaskId?: string; minutes?: number } = {}): StudyNowAction {
  switch (step.type) {
    case 'NOTE':
      return {
        type: 'NOTE',
        route: '/notesDetails',
        params: clean({ id: step.noteId }),
        webHref: step.noteId ? `/app/academics?noteId=${encodeURIComponent(step.noteId)}` : '/app/academics',
        studyTaskId: ctx.studyTaskId,
      };
    case 'QUIZ':
      return {
        type: 'QUIZ',
        route: '/quizDetails',
        params: clean({ quizId: step.quizId }),
        webHref: '/app/academics?tab=QUIZZES',
        studyTaskId: ctx.studyTaskId,
      };
    case 'DRILL': {
      const fix = step.mode !== 'daily' && step.topic && step.subjectKey;
      return {
        type: 'DRILL',
        route: '/drill',
        params: fix ? clean({ mode: 'fix', subjectKey: step.subjectKey, topic: step.topic }) : {},
        webHref: fix
          ? withQuery('/app/planner', { tab: 'DRILLS', topic: step.topic!, subject: step.subjectKey! })
          : '/app/planner?tab=DRILLS',
        studyTaskId: ctx.studyTaskId,
      };
    }
    case 'EXAM_TOPIC':
      return {
        type: 'EXAM_TOPIC',
        route: '/exam-tracks',
        params: clean({ examCode: step.examCode, subject: step.subject, topic: step.topic }),
        webHref: '/app/exam-tracks',
        studyTaskId: ctx.studyTaskId,
      };
    case 'PAST_QUESTION':
      return {
        type: 'PAST_QUESTION',
        route: '/pqStudy',
        params: clean({ pastQuestionId: step.pastQuestionId }),
        webHref: '/app/past-questions',
        studyTaskId: ctx.studyTaskId,
      };
    case 'FOCUS':
    default:
      return {
        type: 'FOCUS',
        route: '/(main)/studyPlan',
        params: clean({
          focus: '1',
          minutes: String(ctx.minutes || step.minutes || 25),
          topic: step.topic,
          subject: step.subject,
          studyTaskId: ctx.studyTaskId,
        }),
        webHref: withQuery('/app/planner', clean({ focus: '1', topic: step.topic, studyTaskId: ctx.studyTaskId })),
        studyTaskId: ctx.studyTaskId,
      };
  }
}

/** Steps saved on a task, or one step derived from its legacy link. */
export function stepsOfTask(t: Pick<StudyTask, 'linkType' | 'linkId' | 'linkMeta' | 'topic' | 'courseCode' | 'durationMinutes'>): SessionStep[] {
  const meta = metaOf(t);
  if (Array.isArray(meta.steps) && meta.steps.length) return meta.steps as SessionStep[];
  const topic = String(meta.topic || t.topic || '');
  const minutes = t.durationMinutes || 30;
  switch (t.linkType) {
    case 'NOTE':
      return t.linkId ? [{ type: 'NOTE', noteId: t.linkId, label: `Read: ${meta.noteTitle || topic}`, minutes }] : [];
    case 'QUIZ':
      return t.linkId ? [{ type: 'QUIZ', quizId: t.linkId, label: 'Take the quiz', minutes }] : [];
    case 'DRILL':
      return [{ type: 'DRILL', topic, subjectKey: meta.subjectKey, mode: meta.subjectKey ? 'fix' : 'daily', label: 'Drill', minutes }];
    case 'EXAM_TOPIC':
      return [{ type: 'EXAM_TOPIC', examCode: meta.examCode, subject: meta.subject, topic, label: `Practise ${topic}`, minutes }];
    case 'PAST_QUESTION':
      return t.linkId ? [{ type: 'PAST_QUESTION', pastQuestionId: t.linkId, label: 'Past questions', minutes }] : [];
    default:
      return [{ type: 'FOCUS', topic, subject: t.courseCode, label: `Focus: ${topic || t.courseCode}`, minutes }];
  }
}

/* -------------------------------------------------------------------------- */
/* Service                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Smart plan that adapts:
 * - smartRebuild: deterministic plan around weak / unpractised topics, due reviews and exam dates
 * - catchUp: compress missed tasks into the days left before the exam
 * - studyNow: the single best thing to do right now for 15 / 30 / 60 minutes
 */
@Injectable()
export class SmartPlanService {
  private readonly logger = new Logger(SmartPlanService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly premium: PremiumStudyService,
    private readonly mastery: MasteryService,
  ) {}

  private async isAuto(userId: string) {
    const t = await this.premium.tierOf(userId);
    return t.unlimited || t.tier !== 'free';
  }

  // ---------------------------------------------------------------------------
  // Smart rebuild
  // ---------------------------------------------------------------------------

  private parseRebuild(dto: SmartRebuildDto, today: string) {
    const examRaw = dto?.examDate ? String(dto.examDate).trim() : '';
    const examDay = examRaw ? parseExamDay(examRaw) : null;
    if (examRaw && !examDay) throw new BadRequestException('examDate must be a date like 2027-05-20.');
    if (examDay && examDay < today) throw new BadRequestException('Exam date cannot be in the past.');

    let hoursPerDay: number | null = null;
    if (dto?.hoursPerDay !== undefined && dto?.hoursPerDay !== null && String(dto.hoursPerDay) !== '') {
      hoursPerDay = Number(dto.hoursPerDay);
      if (!Number.isFinite(hoursPerDay) || hoursPerDay < 0.5 || hoursPerDay > 12) {
        throw new BadRequestException('hoursPerDay must be between 0.5 and 12.');
      }
    }
    let days: number | null = null;
    if (dto?.days !== undefined && dto?.days !== null && String(dto.days) !== '') {
      days = Math.round(Number(dto.days));
      if (!Number.isFinite(days) || days < 7 || days > 60) throw new BadRequestException('days must be between 7 and 60.');
    }
    const subjectsRaw = Array.isArray(dto?.subjects)
      ? dto.subjects
      : typeof dto?.subjects === 'string'
        ? dto.subjects.split(',')
        : [];
    const subjects = [...new Set(subjectsRaw.map((s) => String(s || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 12);
    return { examDay, hoursPerDay, days, subjects };
  }

  async smartRebuild(userId: string, dto: SmartRebuildDto = {}, now = new Date()) {
    if (!userId) throw new ForbiddenException('Please sign in.');
    const today = lagosDay(now);
    const opts = this.parseRebuild(dto, today);

    // Read-only planning first: invalid input / nothing to build => no charge.
    const draft = await this.draftPlan(userId, opts, now);

    const used = await this.premium.consume(userId, 'smart_plan');
    try {
      const saved = await this.saveDraft(userId, draft, now);
      return { success: true, ...saved, creditsSpent: used.creditsSpent };
    } catch (err) {
      await this.premium.rollback(used.usageId);
      this.logger.warn(`smart rebuild failed for ${userId}: ${(err as Error)?.message}`);
      if (err instanceof HttpException) throw err;
      throw new BadRequestException('Could not rebuild your plan. You were not charged — please try again.');
    }
  }

  /** Everything needed to write the new plan, computed without writing anything. */
  private async draftPlan(
    userId: string,
    opts: { examDay: string | null; hoursPerDay: number | null; days: number | null; subjects: string[] },
    now: Date,
  ) {
    const today = lagosDay(now);
    const nowMin = lagosMinutesOf(now);

    const plan = await this.prisma.studyPlan.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' } });

    const [readiness, weakRows, practisedRows, enrollments, studySubjects, dueGroups, missedTasks, notes, upcoming, planTimed] =
      await Promise.all([
        this.mastery.readiness(userId),
        this.prisma.topicMastery.findMany({
          where: { userId, attempts: { gt: 0 }, score: { lt: 70 } },
          orderBy: { score: 'asc' },
          take: 80,
        }),
        this.prisma.topicMastery.findMany({ where: { userId, attempts: { gt: 0 } }, select: { subjectKey: true, topic: true } }),
        this.prisma.examTrackEnrollment.findMany({ where: { userId } }),
        this.prisma.studySubject.findMany({ where: { userId } }),
        this.prisma.reviewItem.groupBy({
          by: ['subjectKey', 'subject', 'topic'],
          where: { userId, dueAt: { lte: now } },
          _count: { _all: true },
        }),
        plan
          ? this.prisma.studyTask.findMany({
              where: { userId, studyPlanId: plan.id, completed: false, isManualSession: false, date: { lt: dayStart(today) } },
              orderBy: { date: 'asc' },
              take: 100,
            })
          : Promise.resolve([] as StudyTask[]),
        this.prisma.note.findMany({
          where: { userId },
          select: { id: true, title: true, courseCode: true, listsOfTopic: true },
          orderBy: { createdAt: 'desc' },
          take: 8,
        }),
        this.prisma.studyTask.findMany({
          where: { userId, date: { gte: dayStart(today) } },
          select: {
            id: true,
            studyPlanId: true,
            completed: true,
            isManualSession: true,
            date: true,
            startTime: true,
            endTime: true,
            durationMinutes: true,
          },
        }),
        plan
          ? this.prisma.studyTask.findMany({
              where: { studyPlanId: plan.id },
              select: { date: true, startTime: true, endTime: true },
              orderBy: { startTime: 'asc' },
              take: 300,
            })
          : Promise.resolve([] as Array<{ date: Date; startTime: Date; endTime: Date }>),
      ]);

    const practised = new Set(practisedRows.map((r) => `${r.subjectKey}|${r.topic.toLowerCase()}`));
    const readinessByKey = new Map(readiness.subjects.map((s) => [s.subjectKey, s.readiness]));
    const dueByKey = new Map<string, number>();
    let dueTotal = 0;
    for (const g of dueGroups) {
      dueByKey.set(`${g.subjectKey}|${g.topic.toLowerCase()}`, g._count._all);
      dueTotal += g._count._all;
    }

    // ----- exam days -----
    const planExamDay = plan ? parseExamDay(plan.examDate) : null;
    const subjectExamDay = (subject: string, examCode: string | null): string | null => {
      let best: string | null = null;
      const consider = (d: Date | null | undefined) => {
        if (!d) return;
        const day = lagosDay(d);
        if (day < today) return;
        if (!best || day < best) best = day;
      };
      for (const s of studySubjects) if (looseMatch(s.name, subject)) consider(s.examDate);
      if (examCode) for (const e of enrollments) if (e.examCode === examCode) consider(e.targetDate);
      return best;
    };
    const futureSubjectDays = [
      ...studySubjects.map((s) => (s.examDate ? lagosDay(s.examDate) : null)),
      ...enrollments.map((e) => (e.targetDate ? lagosDay(e.targetDate) : null)),
    ].filter((d): d is string => Boolean(d && d >= today));
    const overallExamDay =
      opts.examDay ||
      (planExamDay && planExamDay >= today ? planExamDay : null) ||
      (futureSubjectDays.length ? futureSubjectDays.sort().slice(-1)[0] : null);

    // ----- candidate topics -----
    const items = new Map<string, FocusItem>();
    const add = (it: Omit<FocusItem, 'key' | 'weight' | 'examDay' | 'subjectReadiness' | 'dueCount'>) => {
      const key = `${it.subjectKey}|${it.topic.toLowerCase()}`;
      if (items.has(key)) {
        const prev = items.get(key)!;
        if (it.source === 'MISSED' && prev.source !== 'MISSED') prev.source = prev.source === 'WEAK' ? 'WEAK' : 'MISSED';
        return;
      }
      let examDay = subjectExamDay(it.subject, it.examCode);
      if (opts.examDay && (!examDay || examDay > opts.examDay)) examDay = opts.examDay;
      if (!examDay) examDay = overallExamDay;
      items.set(key, {
        ...it,
        key,
        examDay,
        subjectReadiness: readinessByKey.get(it.subjectKey) ?? null,
        dueCount: dueByKey.get(key) || 0,
        weight: 0,
      });
    };
    const examOf = (subjectKey: string) => {
      const [code, name] = subjectKey.includes(':') ? subjectKey.split(/:(.+)/) : ['SUBJECT', subjectKey];
      const isExam = !['COURSE', 'SUBJECT'].includes(code);
      return { examCode: isExam ? code : null, courseCode: code === 'COURSE' ? name : null };
    };

    for (const m of weakRows) {
      const { examCode, courseCode } = examOf(m.subjectKey);
      add({
        subjectKey: m.subjectKey,
        subject: m.subject,
        examCode,
        courseCode,
        topic: m.topic,
        score: Math.round(m.score),
        source: 'WEAK',
        syllabusWeight: 1,
      });
    }

    // Unpractised syllabus topics of enrolled exam subjects (most important first).
    const pairs = enrollments.flatMap((e) => e.subjects.map((s) => ({ examCode: e.examCode, subject: s })));
    if (pairs.length) {
      const syllabus = await this.prisma.syllabusTopic.findMany({
        where: { OR: pairs.map((p) => ({ examCode: p.examCode, subject: p.subject })) },
        orderBy: [{ weight: 'desc' }, { orderIndex: 'asc' }],
        take: 600,
      });
      const perSubject = new Map<string, number>();
      for (const s of syllabus) {
        const subjectKey = subjectKeyOf({ examCode: s.examCode, subject: s.subject });
        if (practised.has(`${subjectKey}|${s.topic.toLowerCase()}`)) continue;
        const n = perSubject.get(subjectKey) || 0;
        if (n >= 4) continue;
        perSubject.set(subjectKey, n + 1);
        add({
          subjectKey,
          subject: s.subject,
          examCode: s.examCode,
          courseCode: null,
          topic: s.topic,
          score: null,
          source: 'UNPRACTISED',
          syllabusWeight: s.weight,
        });
      }
    }

    // Topics of missed tasks are folded into the new plan.
    for (const t of missedTasks) {
      const meta = metaOf(t);
      const topic = String(meta.topic || t.topic || '').trim();
      if (!topic) continue;
      const subjectKey =
        String(meta.subjectKey || '') ||
        subjectKeyOf({ examCode: meta.examCode, subject: meta.subject || t.title, courseCode: t.courseCode });
      const { examCode, courseCode } = examOf(subjectKey);
      add({
        subjectKey,
        subject: String(meta.subject || t.title || t.courseCode),
        examCode,
        courseCode: courseCode || (t.courseCode !== 'General' ? t.courseCode : null),
        topic,
        score: null,
        source: 'MISSED',
        syllabusWeight: 1,
      });
    }

    // Course topics from the student's notes that were never practised.
    for (const n of notes) {
      const topics = (Array.isArray(n.listsOfTopic) ? n.listsOfTopic : [])
        .map((x: unknown) =>
          typeof x === 'string' ? x : x && typeof x === 'object' ? String((x as any).topic || (x as any).title || (x as any).name || '') : '',
        )
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, 3);
      const subjectKey = subjectKeyOf({ courseCode: n.courseCode, subject: n.title });
      for (const topic of topics) {
        if (practised.has(`${subjectKey}|${topic.toLowerCase()}`)) continue;
        add({
          subjectKey,
          subject: n.courseCode && n.courseCode !== 'General' ? n.courseCode : n.title,
          examCode: null,
          courseCode: n.courseCode && n.courseCode !== 'General' ? n.courseCode : null,
          topic: topic.slice(0, 120),
          score: null,
          source: 'UNPRACTISED',
          syllabusWeight: 1,
        });
      }
    }

    // Subject filter + generic revision for subjects with nothing specific yet.
    let list = [...items.values()];
    const genericSubjects = opts.subjects.length
      ? opts.subjects
      : list.length
        ? []
        : [...new Set([...studySubjects.map((s) => s.name), ...(plan?.subjects || [])])].slice(0, 6);
    if (opts.subjects.length) {
      list = list.filter((it) => opts.subjects.some((s) => looseMatch(s, it.subject) || looseMatch(s, it.courseCode) || looseMatch(s, it.subjectKey)));
    }
    for (const s of genericSubjects) {
      if (list.some((it) => looseMatch(s, it.subject) || looseMatch(s, it.courseCode))) continue;
      const subjectKey = subjectKeyOf({ subject: s });
      let examDay = subjectExamDay(s, null) || overallExamDay;
      if (opts.examDay && (!examDay || examDay > opts.examDay)) examDay = opts.examDay;
      list.push({
        key: `${subjectKey}|general revision`,
        subjectKey,
        subject: s,
        examCode: null,
        courseCode: null,
        topic: `${s} revision`,
        score: null,
        source: 'SUBJECT',
        syllabusWeight: 1,
        dueCount: 0,
        subjectReadiness: readinessByKey.get(subjectKey) ?? null,
        examDay,
        weight: 0,
      });
    }
    if (!list.length) {
      throw new BadRequestException(
        'There is nothing to build a plan around yet. Add your subjects, join an exam track or practise a few questions first.',
      );
    }

    // ----- weights: lower readiness, due reviews and a close exam weigh more -----
    for (const it of list) {
      let w =
        it.source === 'WEAK'
          ? 40 + (100 - (it.score ?? 0)) * 0.9
          : it.source === 'MISSED'
            ? 60
            : it.source === 'UNPRACTISED'
              ? (it.examCode ? 55 : 45) + Math.min(5, it.syllabusWeight) * 5
              : 35;
      if (it.subjectReadiness !== null) w += (100 - it.subjectReadiness) * 0.25;
      w += Math.min(20, it.dueCount * 4);
      if (it.examDay) {
        const d = daysBetween(today, it.examDay);
        if (d <= 7) w *= 1.4;
        else if (d <= 21) w *= 1.15;
      }
      it.weight = Math.round(w * 10) / 10;
    }
    list.sort((a, b) => b.weight - a.weight || a.topic.localeCompare(b.topic));
    list = list.slice(0, MAX_ITEMS);

    // Notes / quizzes for each topic (one query set for all).
    const links = await buildTaskLinks(
      this.prisma,
      userId,
      list.map((it) => ({ subject: it.courseCode || it.subject, topic: it.topic, learningMethod: 'practice quiz' })),
    ).catch(() => list.map(() => ({ linkType: null, linkId: null, linkMeta: {} as Record<string, unknown> })));
    list.forEach((it, i) => {
      const l = links[i];
      if (l?.linkType === 'QUIZ') {
        it.note = { id: String(l.linkMeta.noteId), title: String(l.linkMeta.noteTitle || it.topic) };
        it.quizId = l.linkId;
      } else if (l?.linkType === 'NOTE' && l.linkId) {
        it.note = { id: l.linkId, title: String(l.linkMeta.noteTitle || it.topic) };
      }
    });

    // ----- horizon + day capacity -----
    let horizon = opts.days ?? (overallExamDay ? daysBetween(today, overallExamDay) : 14);
    horizon = Math.max(7, Math.min(60, horizon));
    if (overallExamDay) horizon = Math.min(horizon, Math.max(1, daysBetween(today, overallExamDay)));
    const hoursPerDay = opts.hoursPerDay ?? (plan?.hoursPerDay ? Math.min(12, Math.max(0.5, plan.hoursPerDay)) : 2);
    const capacity = Math.round(hoursPerDay * 60);

    // Preferred start: the student's usual first-task time; else after school / late morning at weekends.
    const firstByDay = new Map<string, number>();
    for (const t of planTimed) {
      if (!hasRealTime(t)) continue;
      const d = t.date.toISOString().slice(0, 10);
      const m = lagosMinutesOf(t.startTime);
      if (!firstByDay.has(d) || m < firstByDay.get(d)!) firstByDay.set(d, m);
    }
    const counts = new Map<number, number>();
    for (const m of firstByDay.values()) counts.set(m, (counts.get(m) || 0) + 1);
    const usualStart = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? null;
    const startFor = (day: string) => {
      if (usualStart !== null) return Math.max(EARLIEST_START_MIN, Math.min(usualStart, DAY_END_MIN - 60));
      const dow = dayStart(day).getUTCDay();
      return dow === 0 || dow === 6 ? 10 * 60 : 16 * 60;
    };

    // Busy time from tasks that stay (manual sessions, completed tasks, other plans).
    const replacedIds = new Set(
      upcoming.filter((u) => plan && u.studyPlanId === plan.id && !u.completed && !u.isManualSession).map((u) => u.id),
    );
    const busy = new Map<string, Interval[]>();
    const usedMin = new Map<string, number>();
    for (const u of upcoming) {
      if (replacedIds.has(u.id)) continue;
      const d = u.date.toISOString().slice(0, 10);
      usedMin.set(d, (usedMin.get(d) || 0) + (u.completed ? 0 : u.durationMinutes));
      if (hasRealTime(u)) {
        const s = lagosMinutesOf(u.startTime);
        busy.set(d, [...(busy.get(d) || []), { start: s, end: s + u.durationMinutes }]);
      }
    }

    // ----- schedule -----
    const timesUsed = new Map<string, number>();
    const lastDayIdx = new Map<string, number>();
    const totalSlotsEstimate = Math.max(1, Math.floor((capacity * horizon) / 45));
    const perItemCap = Math.max(2, Math.ceil(totalSlotsEstimate * 0.25));
    const sessions: Array<{
      day: string;
      startMin: number;
      minutes: number;
      title: string;
      topic: string;
      subject: string;
      courseCode: string;
      priority: 'High' | 'Medium' | 'Low';
      kind: 'LEARN' | 'REVIEW' | 'FINAL' | 'DUE_REVIEW';
      reason: string;
      steps: SessionStep[];
      item: FocusItem | null;
    }> = [];

    for (let i = 0; i < horizon; i++) {
      const day = addDays(today, i);
      let cursor = startFor(day);
      if (i === 0) cursor = Math.max(cursor, roundUp(nowMin + 15));
      if (cursor > DAY_END_MIN - 25) continue;
      let left = capacity - (usedMin.get(day) || 0);
      const dayBusy = [...(busy.get(day) || [])];
      const usedToday = new Set<string>();

      const place = (minutes: number): number | null => {
        if (minutes > left) return null;
        const at = findGap(dayBusy, cursor, DAY_END_MIN, minutes);
        if (at === null) return null;
        dayBusy.push({ start: at, end: at + minutes });
        cursor = at + minutes + BREAK_MIN;
        left -= minutes;
        return at;
      };

      // Due review questions: first thing on day 1, then a short review every third day.
      if ((i === 0 && dueTotal > 0) || (i > 0 && i % 3 === 0 && list.length)) {
        const minutes = i === 0 ? 15 : 10;
        const at = place(minutes);
        if (at !== null) {
          sessions.push({
            day,
            startMin: at,
            minutes,
            title: i === 0 ? `Review ${dueTotal} due question${dueTotal === 1 ? '' : 's'}` : 'Spaced review drill',
            topic: 'Spaced review',
            subject: 'Review',
            courseCode: 'Review',
            priority: 'Medium',
            kind: 'DUE_REVIEW',
            reason: i === 0 ? `${dueTotal} question${dueTotal === 1 ? ' is' : 's are'} due for review` : 'Keep what you studied fresh',
            steps: [{ type: 'DRILL', mode: 'daily', label: `Review drill ${minutes} min`, minutes }],
            item: null,
          });
        }
      }

      for (;;) {
        let best: FocusItem | null = null;
        let bestScore = -1;
        for (const it of list) {
          if (usedToday.has(it.key)) continue;
          if ((timesUsed.get(it.key) || 0) >= perItemCap) continue;
          if (it.examDay && it.examDay > today && day >= it.examDay) continue; // nothing on/after that exam
          if (it.examDay && it.examDay <= today && day > it.examDay) continue;
          let s = it.weight / (1 + (timesUsed.get(it.key) || 0) * 1.3);
          const last = lastDayIdx.get(it.key);
          if (last !== undefined && i - last < 2) s *= 0.4; // space repeats out
          if (it.examDay && daysBetween(day, it.examDay) === 1) s *= 2; // last day before that exam
          if (s > bestScore) {
            bestScore = s;
            best = it;
          }
        }
        if (!best) break;
        const n = timesUsed.get(best.key) || 0;
        const isFinal = Boolean(best.examDay && daysBetween(day, best.examDay) === 1 && n > 0);
        const kind = isFinal ? 'FINAL' : n === 0 ? 'LEARN' : 'REVIEW';
        const steps = this.stepsFor(best, kind === 'LEARN' ? 'LEARN' : 'REVIEW');
        const minutes = steps.reduce((s, x) => s + x.minutes, 0);
        const at = place(minutes);
        if (at === null) {
          // Try a review-sized session before giving up on the day.
          if (kind !== 'LEARN') break;
          const small = this.stepsFor(best, 'REVIEW');
          const smallMin = small.reduce((s, x) => s + x.minutes, 0);
          const at2 = place(smallMin);
          if (at2 === null) break;
          sessions.push(this.sessionOf(day, at2, smallMin, best, 'REVIEW', small));
        } else {
          sessions.push(this.sessionOf(day, at, minutes, best, kind, steps));
        }
        usedToday.add(best.key);
        timesUsed.set(best.key, n + 1);
        lastDayIdx.set(best.key, i);
      }
    }

    if (!sessions.length) {
      throw new BadRequestException('Your days are already full before the exam. Free up some time or raise your hours per day.');
    }

    const lastDay = sessions.reduce((d, s) => (s.day > d ? s.day : d), today);
    return {
      plan,
      today,
      overallExamDay,
      hoursPerDay,
      horizon,
      lastDay,
      sessions,
      missedIds: missedTasks.map((t) => t.id),
      topics: list.slice(0, 8).map((it) => ({
        topic: it.topic,
        subject: it.subject,
        score: it.score,
        source: it.source,
        examDay: it.examDay,
      })),
    };
  }

  private stepsFor(it: FocusItem, mode: 'LEARN' | 'REVIEW'): SessionStep[] {
    const drill: SessionStep = {
      type: 'DRILL',
      mode: 'fix',
      topic: it.topic,
      subjectKey: it.subjectKey,
      label: 'Drill 10 min',
      minutes: 10,
    };
    const exam: SessionStep | null = it.examCode
      ? { type: 'EXAM_TOPIC', examCode: it.examCode, subject: it.subject, topic: it.topic, label: `Lesson: ${it.topic}`, minutes: 15 }
      : null;
    const quiz: SessionStep | null = it.quizId ? { type: 'QUIZ', quizId: it.quizId, label: 'Quiz yourself', minutes: 15 } : null;
    const generic = it.source === 'SUBJECT';
    if (mode === 'REVIEW') {
      return [
        generic ? { type: 'FOCUS', subject: it.subject, topic: it.topic, label: `Recall: ${it.subject}`, minutes: 15 } : drill,
        quiz
          ? { ...quiz, minutes: 10 }
          : exam
            ? { ...exam, label: `Practise: ${it.topic}`, minutes: 10 }
            : { type: 'FOCUS', subject: it.subject, topic: it.topic, label: 'Recall from memory', minutes: 10 },
      ];
    }
    const first: SessionStep = it.note
      ? { type: 'NOTE', noteId: it.note.id, label: `Read: ${it.note.title}`, minutes: 15 }
      : exam || { type: 'FOCUS', subject: it.subject, topic: it.topic, label: `Study: ${it.topic}`, minutes: generic ? 30 : 20 };
    const steps: SessionStep[] = [first];
    if (!generic) steps.push(drill);
    if (quiz) steps.push(quiz);
    else if (exam && it.note) steps.push({ ...exam, label: `Practise: ${it.topic}`, minutes: 10 });
    else if (it.score !== null && it.score < 50) {
      steps.push({ type: 'FOCUS', subject: it.subject, topic: it.topic, label: 'Redo the questions you missed', minutes: 10 });
    }
    return steps;
  }

  private sessionOf(
    day: string,
    startMin: number,
    minutes: number,
    it: FocusItem,
    kind: 'LEARN' | 'REVIEW' | 'FINAL',
    steps: SessionStep[],
  ) {
    const title =
      kind === 'FINAL'
        ? `Final review: ${it.topic}`
        : kind === 'REVIEW'
          ? `Review: ${it.topic}`
          : it.source === 'WEAK'
            ? `Fix: ${it.topic}`
            : it.source === 'MISSED'
              ? `Catch up: ${it.topic}`
              : it.source === 'SUBJECT'
                ? it.topic
                : `Learn: ${it.topic}`;
    const reason =
      it.source === 'WEAK'
        ? `Weak topic: ${it.topic} (${it.score ?? 0}%)`
        : it.source === 'MISSED'
          ? 'You missed this earlier'
          : it.source === 'UNPRACTISED'
            ? it.examCode
              ? `Not practised yet — on the ${it.examCode} syllabus`
              : 'Not practised yet'
            : 'General revision';
    const priority: 'High' | 'Medium' | 'Low' =
      it.source === 'WEAK' && (it.score ?? 0) < 60 ? 'High' : it.source === 'SUBJECT' ? 'Low' : 'Medium';
    return {
      day,
      startMin,
      minutes,
      title,
      topic: it.topic,
      subject: it.subject,
      courseCode: (it.courseCode || it.subject).slice(0, 60),
      priority,
      kind,
      reason,
      steps,
      item: it,
    };
  }

  private async saveDraft(userId: string, draft: Awaited<ReturnType<SmartPlanService['draftPlan']>>, now: Date) {
    const { today, sessions, overallExamDay, hoursPerDay, lastDay } = draft;
    const subjects = [...new Set(sessions.filter((s) => s.item).map((s) => s.subject))].slice(0, 20);
    const examDateStr = overallExamDay || draft.plan?.examDate || lastDay;

    const planId = await this.prisma.$transaction(async (tx) => {
      let plan = draft.plan;
      if (!plan) {
        plan = await tx.studyPlan.create({
          data: {
            userId,
            planName: 'Smart Plan',
            examDate: examDateStr,
            subjects,
            studyHoursRange: `${Math.floor(hoursPerDay)}-${Math.ceil(hoursPerDay + 0.01)}`,
            startDate: dayStart(today),
            endDate: dayStart(lastDay),
            durationDays: Math.max(1, daysBetween(today, lastDay) + 1),
            hoursPerDay,
            planJson: { days: [], plan_metadata: {}, study_tips: [] },
            studyProgress: 0,
          },
        });
      }
      // Replace future incomplete plan tasks; missed ones were folded into the new sessions.
      await tx.studyTask.deleteMany({
        where: {
          studyPlanId: plan.id,
          completed: false,
          isManualSession: false,
          OR: [{ date: { gte: dayStart(today) } }, { id: { in: draft.missedIds } }],
        },
      });
      const planStart = plan.startDate.toISOString().slice(0, 10) <= today ? plan.startDate.toISOString().slice(0, 10) : today;
      markStudyTasksChanged();
      await tx.studyTask.createMany({
        data: sessions.map((s) => {
          const planTaskId = `smart-${randomUUID().slice(0, 12)}`;
          const main = s.steps.find((x) => (STUDY_TASK_LINK_TYPES as string[]).includes(x.type));
          const linkType = (main?.type as StudyTaskLinkType | undefined) ?? null;
          const linkId =
            main?.type === 'NOTE' ? main.noteId : main?.type === 'QUIZ' ? main.quizId : main?.type === 'PAST_QUESTION' ? main.pastQuestionId : null;
          const linkMeta: Record<string, unknown> = {
            planTaskId,
            smart: true,
            sessionTitle: s.title,
            kind: s.kind,
            priority: s.priority.toUpperCase(),
            weak: s.item?.source === 'WEAK',
            score: s.item?.score ?? null,
            reason: s.reason,
            subject: s.item?.examCode ? s.item.subject : s.subject,
            ...(s.item ? { subjectKey: s.item.subjectKey, topic: s.topic } : {}),
            ...(s.item?.examCode ? { examCode: s.item.examCode } : {}),
            ...(main?.type === 'NOTE' ? { noteTitle: main.label.replace(/^Read: /, '') } : {}),
            steps: s.steps,
          };
          return {
            userId,
            studyPlanId: plan!.id,
            date: dayStart(s.day),
            dayNumber: Math.max(1, daysBetween(planStart, s.day) + 1),
            title: s.subject.slice(0, 120),
            topic: s.topic.slice(0, 160),
            courseCode: s.courseCode,
            color: getRandomColor(),
            startTime: lagosInstant(s.day, s.startMin),
            endTime: lagosInstant(s.day, s.startMin + s.minutes),
            durationMinutes: s.minutes,
            completed: false,
            isManualSession: false,
            linkType,
            linkId: linkId ?? null,
            linkMeta: linkMeta as object,
          };
        }),
      });
      const endDay = lastDay > plan.endDate.toISOString().slice(0, 10) ? lastDay : plan.endDate.toISOString().slice(0, 10);
      await tx.studyPlan.update({
        where: { id: plan.id },
        data: {
          examDate: overallExamDay || plan.examDate,
          hoursPerDay,
          subjects: subjects.length ? subjects : plan.subjects,
          endDate: dayStart(endDay),
          durationDays: Math.max(1, daysBetween(planStart, endDay) + 1),
        },
      });
      return plan.id;
    });

    await this.syncPlanJson(planId, { strategy: 'Smart plan: weak topics first, spaced review, exam-date aware' }).catch((e) =>
      this.logger.warn(`planJson sync failed: ${(e as Error)?.message}`),
    );

    const byDay = new Map<string, number>();
    for (const s of sessions) byDay.set(s.day, (byDay.get(s.day) || 0) + 1);
    return {
      planId,
      examDay: overallExamDay,
      daysPlanned: byDay.size,
      tasksCreated: sessions.length,
      replacedMissed: draft.missedIds.length,
      hoursPerDay,
      focusTopics: draft.topics,
      firstTasks: sessions.slice(0, 5).map((s) => ({
        title: s.title,
        day: s.day,
        time: formatClock(s.startMin),
        minutes: s.minutes,
        reason: s.reason,
        steps: s.steps.map((x) => x.label),
      })),
      message: `Your plan was rebuilt: ${sessions.length} session${sessions.length === 1 ? '' : 's'} over ${byDay.size} day${
        byDay.size === 1 ? '' : 's'
      }${overallExamDay ? `, finishing before your exam on ${shortDay(overallExamDay)}` : ''}.`,
    };
  }

  /**
   * Rewrites planJson.days from the plan's StudyTask rows (keeps day / task extras that already existed),
   * so the legacy plan screen and older app versions stay in step. Also refreshes progress.
   */
  async syncPlanJson(planId: string, extra: { strategy?: string } = {}) {
    const plan = await this.prisma.studyPlan.findUnique({ where: { id: planId } });
    if (!plan) return;
    const rows = await this.prisma.studyTask.findMany({
      where: { studyPlanId: planId },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
    });
    const pj = (plan.planJson && typeof plan.planJson === 'object' && !Array.isArray(plan.planJson) ? plan.planJson : {}) as Record<string, any>;
    const oldDays: any[] = Array.isArray(pj.days) ? pj.days : [];
    const oldDayByDate = new Map(oldDays.map((d) => [String(d?.date), d]));
    const oldTaskById = new Map<string, any>();
    for (const d of oldDays) for (const t of Array.isArray(d?.tasks) ? d.tasks : []) oldTaskById.set(String(t?.id), t);

    const byDay = new Map<string, StudyTask[]>();
    for (const r of rows) {
      const d = r.date.toISOString().slice(0, 10);
      byDay.set(d, [...(byDay.get(d) || []), r]);
    }
    const dates = [...byDay.keys()].sort();
    let done = 0;
    const days = dates.map((date, i) => {
      const old = oldDayByDate.get(date) || {};
      const tasks = byDay.get(date)!.map((r) => {
        const meta = metaOf(r);
        const id = String(meta.planTaskId || `st-${r.id}`);
        const prev = oldTaskById.get(id) || {};
        if (r.completed) done += 1;
        const steps = Array.isArray(meta.steps) ? (meta.steps as SessionStep[]) : null;
        return {
          ...prev,
          id,
          topic: r.topic || prev.topic || r.title,
          subject: prev.subject || r.title || r.courseCode,
          priority: meta.priority ? String(meta.priority).charAt(0) + String(meta.priority).slice(1).toLowerCase() : prev.priority || 'Medium',
          suggested_time: hasRealTime(r) ? formatClock(lagosMinutesOf(r.startTime)) : prev.suggested_time || '',
          learning_method: steps ? steps.map((s) => s.label).join(' → ') : prev.learning_method || 'Study',
          difficulty_level: prev.difficulty_level || (meta.weak ? 'Hard' : 'Medium'),
          duration_minutes: r.durationMinutes,
          completed: r.completed,
          ...(r.rescheduledFrom ? { rescheduled_from: r.rescheduledFrom.toISOString().slice(0, 10) } : {}),
        };
      });
      const minutes = tasks.reduce((s, t) => s + (Number(t.duration_minutes) || 0), 0);
      const focus = [...new Set(tasks.map((t) => t.subject).filter(Boolean))].slice(0, 3).join(', ');
      return {
        ...old,
        date,
        day_name: dayStart(date).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }),
        day_number: i + 1,
        daily_goal: old.daily_goal || 'Work through your sessions',
        daily_focus: old.daily_focus && oldDayByDate.has(date) ? old.daily_focus : focus || 'Study',
        total_tasks: tasks.length,
        is_break_day: false,
        break_reminders: Array.isArray(old.break_reminders) ? old.break_reminders : [],
        estimated_hours: Math.round((minutes / 60) * 10) / 10,
        tasks,
      };
    });
    const total = rows.length;
    const progress = total ? Math.round((done / total) * 100) : 0;
    const meta = (pj.plan_metadata && typeof pj.plan_metadata === 'object' ? pj.plan_metadata : {}) as Record<string, any>;
    await this.prisma.studyPlan.update({
      where: { id: planId },
      data: {
        planJson: {
          ...pj,
          days,
          plan_metadata: {
            ...meta,
            exam_date: plan.examDate || meta.exam_date || '',
            start_date: dates[0] || meta.start_date || '',
            total_days: days.length,
            subjects_count: plan.subjects.length,
            total_study_hours: Math.round((rows.reduce((s, r) => s + r.durationMinutes, 0) / 60) * 10) / 10,
            ...(extra.strategy ? { study_strategy: extra.strategy } : {}),
          },
          study_tips: Array.isArray(pj.study_tips) && pj.study_tips.length
            ? pj.study_tips
            : ['Start each session with the drill: recall before you re-read.', 'Weak topics come back every few days until they stick.'],
        } as object,
        studyProgress: progress,
        completed: total > 0 && progress === 100,
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Catch-up
  // ---------------------------------------------------------------------------

  /** Free for personal-plan / unlimited users; else 'smart_reschedule'. */
  async catchUp(userId: string, now = new Date()) {
    if (!userId) throw new ForbiddenException('Please sign in.');
    const today = lagosDay(now);
    const missed = await this.prisma.studyTask.findMany({
      where: { userId, completed: false, isManualSession: false, studyPlanId: { not: null }, date: { lt: dayStart(today) } },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
      take: 300,
    });
    if (!missed.length) {
      return { success: true, moved: [], merged: [], dropped: [], creditsSpent: 0, message: "Nothing to catch up — you're on track." };
    }
    const auto = await this.isAuto(userId);
    let usageId: string | null = null;
    let creditsSpent = 0;
    if (!auto) {
      const used = await this.premium.consume(userId, 'smart_reschedule');
      usageId = used.usageId;
      creditsSpent = used.creditsSpent;
    }
    try {
      const res = await this.runCatchUp(userId, missed, now);
      if (!res.moved.length && !res.merged.length && !res.dropped.length && usageId) {
        await this.premium.rollback(usageId);
        creditsSpent = 0;
      }
      return { success: true, ...res, creditsSpent };
    } catch (err) {
      await this.premium.rollback(usageId);
      this.logger.warn(`catch-up failed for ${userId}: ${(err as Error)?.message}`);
      throw new BadRequestException('Could not catch up your plan. You were not charged — please try again.');
    }
  }

  private async runCatchUp(userId: string, missed: StudyTask[], now: Date) {
    const today = lagosDay(now);
    const nowMin = lagosMinutesOf(now);
    const planIds = [...new Set(missed.map((t) => t.studyPlanId!))];
    const [plans, weakRows, future] = await Promise.all([
      this.prisma.studyPlan.findMany({ where: { id: { in: planIds } } }),
      this.prisma.topicMastery.findMany({ where: { userId, attempts: { gt: 0 }, score: { lt: 60 } }, select: { topic: true } }),
      this.prisma.studyTask.findMany({ where: { userId, date: { gte: dayStart(today) } }, orderBy: [{ date: 'asc' }, { startTime: 'asc' }] }),
    ]);
    const planById = new Map(plans.map((p) => [p.id, p]));
    const weakTopics = new Set(weakRows.map((r) => norm(r.topic)));

    const keyOf = (t: StudyTask) => `${t.studyPlanId}|${norm(metaOf(t).topic || t.topic || t.title)}`;
    const priorityOf = (t: StudyTask) => {
      const meta = metaOf(t);
      if (meta.weak || weakTopics.has(norm(meta.topic || t.topic)) || String(meta.priority).toUpperCase() === 'HIGH') return 3;
      if (String(meta.priority).toUpperCase() === 'LOW' || meta.kind === 'DUE_REVIEW') return 1;
      return 2;
    };

    const merged: Array<{ id: string; title: string; into: string; intoDay: string }> = [];
    const dropped: Array<{ id: string; title: string; reason: string }> = [];
    const label = (t: StudyTask) => String(metaOf(t).sessionTitle || t.topic || t.title);

    // 1) Same topic already coming up => merge into it. Same topic missed twice => keep one.
    const futureByKey = new Map<string, StudyTask>();
    for (const f of future) if (!f.completed && f.studyPlanId) if (!futureByKey.has(keyOf(f))) futureByKey.set(keyOf(f), f);
    const keepers = new Map<string, { task: StudyTask; minutes: number; priority: number; mergedTitles: string[] }>();
    for (const t of missed) {
      const k = keyOf(t);
      const ahead = futureByKey.get(k);
      if (ahead) {
        merged.push({ id: t.id, title: label(t), into: ahead.id, intoDay: ahead.date.toISOString().slice(0, 10) });
        continue;
      }
      const prev = keepers.get(k);
      if (prev) {
        prev.minutes = Math.min(90, prev.minutes + Math.min(15, t.durationMinutes));
        prev.priority = Math.max(prev.priority, priorityOf(t));
        prev.mergedTitles.push(label(t));
        merged.push({ id: t.id, title: label(t), into: prev.task.id, intoDay: '' });
        continue;
      }
      keepers.set(k, { task: t, minutes: Math.max(10, t.durationMinutes || 30), priority: priorityOf(t), mergedTitles: [] });
    }

    // 2) Capacity of the days left before the exam.
    const latest = plans.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    const examDay = latest ? parseExamDay(latest.examDate) : null;
    const capacity = latest?.hoursPerDay ? Math.max(30, Math.round(latest.hoursPerDay * 60)) : 4 * 60;
    let lastDay: string;
    if (examDay && examDay > today) lastDay = addDays(examDay, -1);
    else if (examDay === today) lastDay = today;
    else lastDay = addDays(today, 6);
    const days: string[] = [];
    for (let d = today; d <= lastDay && days.length < 60; d = addDays(d, 1)) days.push(d);

    const busy = new Map<string, Interval[]>();
    const used = new Map<string, number>();
    for (const f of future) {
      const d = f.date.toISOString().slice(0, 10);
      if (!f.completed) used.set(d, (used.get(d) || 0) + f.durationMinutes);
      if (hasRealTime(f)) {
        const s = lagosMinutesOf(f.startTime);
        busy.set(d, [...(busy.get(d) || []), { start: s, end: s + f.durationMinutes }]);
      }
    }
    const windowStart = (d: string) => (d === today ? Math.max(EARLIEST_START_MIN, roundUp(nowMin + 15)) : EARLIEST_START_MIN);
    const freeOn = (d: string) => (windowStart(d) > DAY_END_MIN - 20 ? 0 : Math.max(0, capacity - (used.get(d) || 0)));
    const available = days.reduce((s, d) => s + freeOn(d), 0);

    // 3) Compress: shorten low-priority, then drop low-priority, then shorten medium, then drop medium.
    const list = [...keepers.values()];
    const original = new Map(list.map((k) => [k.task.id, k.minutes]));
    const need = () => list.reduce((s, k) => s + k.minutes, 0);
    const shorten = (p: number) => {
      for (const k of list) if (k.priority === p && need() > available) k.minutes = Math.max(20, Math.round((k.minutes * 0.6) / 5) * 5);
    };
    const drop = (p: number) => {
      const cands = list.filter((k) => k.priority === p).sort((a, b) => b.task.date.getTime() - a.task.date.getTime());
      for (const k of cands) {
        if (need() <= available) break;
        list.splice(list.indexOf(k), 1);
        dropped.push({ id: k.task.id, title: label(k.task), reason: 'Not enough time left before the exam (low priority)' });
      }
    };
    if (need() > available) shorten(1);
    if (need() > available) drop(1);
    if (need() > available) shorten(2);
    if (need() > available) drop(2);
    if (need() > available) for (const k of list) k.minutes = Math.max(30, Math.round((k.minutes * 0.75) / 5) * 5);

    // 4) Place: weak topics first, earliest days first.
    list.sort((a, b) => b.priority - a.priority || a.task.date.getTime() - b.task.date.getTime());
    const placements: Array<{ k: (typeof list)[number]; day: string; startMin: number }> = [];
    for (const k of list) {
      const pref = hasRealTime(k.task) ? lagosMinutesOf(k.task.startTime) : DEFAULT_START_MIN;
      let placed: { day: string; startMin: number } | null = null;
      for (const d of days) {
        if (freeOn(d) < k.minutes) continue;
        const ws = windowStart(d);
        const b = busy.get(d) || [];
        const at = findGap(b, Math.max(ws, Math.min(pref, DAY_END_MIN - k.minutes)), DAY_END_MIN, k.minutes) ?? findGap(b, ws, DAY_END_MIN, k.minutes);
        if (at !== null) {
          placed = { day: d, startMin: at };
          break;
        }
      }
      if (!placed) {
        // Weak topics always stay: least-loaded day, first gap (or late slot).
        const candidates = days.filter((d) => windowStart(d) <= DAY_END_MIN - k.minutes);
        const d = (candidates.length ? candidates : [addDays(today, 1)]).reduce((best, x) =>
          (used.get(x) || 0) < (used.get(best) || 0) ? x : best,
        );
        const ws = windowStart(d);
        const at = findGap(busy.get(d) || [], ws, 24 * 60, k.minutes) ?? Math.min(ws, 24 * 60 - k.minutes);
        if (k.priority < 3 && freeOn(d) < k.minutes) {
          dropped.push({ id: k.task.id, title: label(k.task), reason: 'No free slot left before the exam' });
          continue;
        }
        placed = { day: d, startMin: at };
      }
      used.set(placed.day, (used.get(placed.day) || 0) + k.minutes);
      busy.set(placed.day, [...(busy.get(placed.day) || []), { start: placed.startMin, end: placed.startMin + k.minutes }]);
      placements.push({ k, ...placed });
    }

    // 5) Write.
    const removeIds = [...merged.map((m) => m.id), ...dropped.map((d) => d.id)];
    await this.prisma.$transaction(async (tx) => {
      for (const p of placements) {
        const t = p.k.task;
        const plan = planById.get(t.studyPlanId!);
        const planStart = plan ? plan.startDate.toISOString().slice(0, 10) : p.day;
        const meta = metaOf(t);
        const before = t.durationMinutes || p.k.minutes;
        const ratio = before ? p.k.minutes / before : 1;
        const steps = Array.isArray(meta.steps)
          ? (meta.steps as SessionStep[]).map((s) => ({ ...s, minutes: Math.max(5, Math.round((s.minutes * ratio) / 5) * 5) }))
          : undefined;
        markStudyTasksChanged();
        await tx.studyTask.update({
          where: { id: t.id },
          data: {
            date: dayStart(p.day),
            startTime: lagosInstant(p.day, p.startMin),
            endTime: lagosInstant(p.day, p.startMin + p.k.minutes),
            durationMinutes: p.k.minutes,
            dayNumber: Math.max(1, daysBetween(planStart, p.day) + 1),
            rescheduledFrom: t.rescheduledFrom ?? t.date,
            rescheduleCount: { increment: 1 },
            reminderSentAt: null,
            linkMeta: {
              ...meta,
              ...(steps ? { steps } : {}),
              ...(p.k.mergedTitles.length ? { mergedTopics: [...(meta.mergedTopics || []), ...p.k.mergedTitles].slice(0, 10) } : {}),
              ...(p.k.minutes < before ? { shortenedFrom: before } : {}),
            } as object,
          },
        });
      }
      if (removeIds.length) await tx.studyTask.deleteMany({ where: { id: { in: removeIds }, userId, completed: false } });
    });
    for (const id of planIds) {
      await this.syncPlanJson(id).catch((e) => this.logger.warn(`planJson sync failed: ${(e as Error)?.message}`));
    }

    const moved = placements.map((p) => ({
      id: p.k.task.id,
      title: label(p.k.task),
      from: p.k.task.date.toISOString().slice(0, 10),
      to: p.day,
      time: formatClock(p.startMin),
      minutes: p.k.minutes,
      originalMinutes: original.get(p.k.task.id) ?? p.k.task.durationMinutes,
      shortened: p.k.minutes < (p.k.task.durationMinutes || p.k.minutes),
      weak: p.k.priority === 3,
    }));
    for (const m of merged) if (!m.intoDay) m.intoDay = moved.find((x) => x.id === m.into)?.to || '';
    const parts = [
      moved.length ? `${moved.length} moved` : '',
      merged.length ? `${merged.length} merged` : '',
      dropped.length ? `${dropped.length} dropped` : '',
    ].filter(Boolean);
    return {
      moved,
      merged,
      dropped,
      daysLeft: days.length,
      examDay,
      message: parts.length
        ? `Caught up: ${parts.join(', ')}${examDay ? ` — all before your exam on ${shortDay(examDay)}` : ''}.`
        : 'Nothing needed to change.',
    };
  }

  // ---------------------------------------------------------------------------
  // Study now
  // ---------------------------------------------------------------------------

  async studyNow(userId: string, minutesRaw?: string | number, now = new Date()) {
    if (!userId) throw new ForbiddenException('Please sign in.');
    const asked = Number(minutesRaw) || 30;
    const minutes = asked <= 20 ? 15 : asked <= 45 ? 30 : 60;
    const today = lagosDay(now);
    const nowMin = lagosMinutesOf(now);

    const [overdue, todays, nextTasks, readiness] = await Promise.all([
      this.prisma.studyTask.findMany({
        where: { userId, completed: false, studyPlanId: { not: null }, isManualSession: false, date: { lt: dayStart(today) } },
        orderBy: [{ date: 'desc' }],
        take: 30,
      }),
      this.prisma.studyTask.findMany({
        where: { userId, completed: false, date: dayStart(today) },
        orderBy: [{ startTime: 'asc' }],
      }),
      this.prisma.studyTask.findMany({
        where: { userId, completed: false, date: { gt: dayStart(today) } },
        orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
        take: 3,
      }),
      this.mastery.readiness(userId),
    ]);

    const weakest = readiness.subjects
      .flatMap((s) => s.weakest.map((w) => ({ ...w, subjectKey: s.subjectKey, subject: s.subject, examCode: s.examCode })))
      .sort((a, b) => a.score - b.score);
    const weakSet = new Set(weakest.map((w) => norm(w.topic)));
    const candidates: StudyNowSuggestion[] = [];

    // 1) Overdue: today's tasks whose time has passed, then missed days (weak topics first).
    const passedToday = todays.filter((t) => hasRealTime(t) && lagosMinutesOf(t.startTime) + 5 < nowMin);
    const overdueSorted = [
      ...passedToday,
      ...[...overdue].sort((a, b) => {
        const wa = weakSet.has(norm(metaOf(a).topic || a.topic)) || metaOf(a).weak ? 1 : 0;
        const wb = weakSet.has(norm(metaOf(b).topic || b.topic)) || metaOf(b).weak ? 1 : 0;
        return wb - wa || b.date.getTime() - a.date.getTime();
      }),
    ];
    const od = overdueSorted[0];
    if (od) {
      const day = od.date.toISOString().slice(0, 10);
      const meta = metaOf(od);
      const isToday = day === today;
      const weakNote = meta.weak && meta.score !== null && meta.score !== undefined ? ` — weak topic (${meta.score}%)` : '';
      candidates.push(
        this.taskSuggestion(
          od,
          minutes,
          'OVERDUE_TASK',
          isToday
            ? `Planned for ${formatClock(lagosMinutesOf(od.startTime))} today and not done yet${weakNote}`
            : `Overdue from ${shortDay(day)}${overdueSorted.length > 1 ? ` (${overdueSorted.length} tasks behind)` : ''}${weakNote}`,
        ),
      );
    }

    // 2) Due review questions.
    if (readiness.dueReviewCount > 0) {
      const n = readiness.dueReviewCount;
      const mins = Math.min(minutes, n >= 15 ? 15 : 10);
      candidates.push({
        kind: 'DUE_REVIEW',
        title: `Review ${n} due question${n === 1 ? '' : 's'}`,
        reason: `${n} question${n === 1 ? ' is' : 's are'} due — reviewing now locks them into memory`,
        minutes: mins,
        action: routeForStep({ type: 'DRILL', mode: 'daily', label: 'Review drill', minutes: mins }),
      });
    }

    // 3) Weakest topic practice.
    const w = weakest[0];
    if (w) {
      const steps: SessionStep[] = [];
      const drill: SessionStep = { type: 'DRILL', mode: 'fix', topic: w.topic, subjectKey: w.subjectKey, label: 'Drill 10 min', minutes: 10 };
      if (minutes === 15) steps.push({ ...drill, minutes: 15 });
      else {
        steps.push(
          w.examCode
            ? { type: 'EXAM_TOPIC', examCode: w.examCode, subject: w.subject, topic: w.topic, label: `Lesson: ${w.topic}`, minutes: minutes - 10 }
            : { type: 'FOCUS', subject: w.subject, topic: w.topic, label: `Study: ${w.topic}`, minutes: minutes - 10 },
          drill,
        );
      }
      const main = steps[0];
      candidates.push({
        kind: 'WEAK_TOPIC',
        title: `Practise ${w.topic}`,
        reason: `Your weakest topic: ${w.topic} (${w.score}%)`,
        minutes,
        action: { ...routeForStep(main, { minutes: main.minutes }), steps },
      });
    }

    // 4) Next planned task (later today, then upcoming days).
    const nextToday = todays.find((t) => !passedToday.includes(t));
    const nt = nextToday || nextTasks[0];
    if (nt) {
      const day = nt.date.toISOString().slice(0, 10);
      const when = day === today ? (hasRealTime(nt) ? `today at ${formatClock(lagosMinutesOf(nt.startTime))}` : 'today') : shortDay(day);
      candidates.push(this.taskSuggestion(nt, minutes, 'NEXT_TASK', `Next on your plan (${when}) — get ahead now`));
    }

    // 5) Always available: a focus block.
    const subjectGuess = readiness.subjects.slice().sort((a, b) => a.readiness - b.readiness)[0];
    candidates.push({
      kind: 'FOCUS',
      title: subjectGuess ? `Focus session: ${subjectGuess.subject}` : `${minutes}-minute focus session`,
      reason: subjectGuess
        ? `${subjectGuess.subject} is your lowest-readiness subject (${subjectGuess.readiness}%)`
        : 'A distraction-free block keeps your streak going',
      minutes,
      action: routeForStep(
        { type: 'FOCUS', subject: subjectGuess?.subject, topic: undefined, label: 'Focus', minutes },
        { minutes },
      ),
    });

    // Distinct kinds, priority order as built.
    const seen = new Set<string>();
    const picks = candidates.filter((c) => (seen.has(c.kind) ? false : (seen.add(c.kind), true)));
    return {
      success: true,
      minutes,
      suggestion: picks[0],
      alternatives: picks.slice(1, 3),
    };
  }

  private taskSuggestion(t: StudyTask, minutes: number, kind: 'OVERDUE_TASK' | 'NEXT_TASK', reason: string): StudyNowSuggestion {
    const meta = metaOf(t);
    const all = stepsOfTask(t);
    // Steps that fit the time the student has (at least the first one).
    const steps: SessionStep[] = [];
    let total = 0;
    for (const s of all) {
      if (steps.length && total + s.minutes > minutes) break;
      const m = Math.min(s.minutes, minutes - total) || s.minutes;
      steps.push({ ...s, minutes: Math.max(5, m) });
      total += Math.max(5, m);
    }
    const main = steps[0] || { type: 'FOCUS' as const, topic: t.topic || undefined, subject: t.courseCode, label: 'Focus', minutes };
    const action = routeForStep(main, { studyTaskId: t.id, minutes: Math.min(minutes, t.durationMinutes || minutes) });
    return {
      kind,
      title: String(meta.sessionTitle || t.topic || t.title),
      reason,
      minutes: Math.min(minutes, Math.max(total, 5)) || minutes,
      action: { ...action, type: action.type, studyTaskId: t.id, steps },
    };
  }
}
