import type { PrismaService } from '../../../database/prisma.service.js';

/**
 * Shared helpers for adaptive study plans (Lagos time, task links).
 * Africa/Lagos is UTC+1 all year (no DST), so plain offset arithmetic is safe.
 *
 * Conventions (same as the existing study-plan generator / morning digest cron):
 * - StudyTask.date      = UTC midnight of the Lagos calendar day (YYYY-MM-DDT00:00:00Z)
 * - StudyTask.startTime = the real instant the session starts
 */
export const LAGOS_OFFSET_MIN = 60;
export const DEFAULT_START_MIN = 9 * 60; // 09:00

export type StudyTaskLinkType = 'NOTE' | 'QUIZ' | 'DRILL' | 'EXAM_TOPIC' | 'PAST_QUESTION';
export const STUDY_TASK_LINK_TYPES: StudyTaskLinkType[] = ['NOTE', 'QUIZ', 'DRILL', 'EXAM_TOPIC', 'PAST_QUESTION'];

/** Lagos calendar day YYYY-MM-DD for an instant. */
export function lagosDay(d: Date = new Date()): string {
  return new Date(d.getTime() + LAGOS_OFFSET_MIN * 60_000).toISOString().slice(0, 10);
}

/** The `date` column value for a Lagos calendar day. */
export function dayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

export function addDays(day: string, n: number): string {
  const d = dayStart(day);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Minutes after Lagos midnight for an instant. */
export function lagosMinutesOf(d: Date): number {
  const shifted = new Date(d.getTime() + LAGOS_OFFSET_MIN * 60_000);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

/** Instant for Lagos day + minutes after midnight. */
export function lagosInstant(day: string, minutes: number): Date {
  return new Date(dayStart(day).getTime() + (minutes - LAGOS_OFFSET_MIN) * 60_000);
}

/** "09:00 AM", "9am", "14:30", "2:15 pm" -> minutes after midnight (null if unreadable). */
export function parseClockTime(raw?: string | null): number | null {
  const m = String(raw || '')
    .trim()
    .match(/^(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  const ap = (m[3] || '').toLowerCase().replace(/\./g, '');
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export function formatClock(minutes: number): string {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  const ap = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ap}`;
}

/**
 * Exam date as typed by students: "DD/MM/YYYY", "YYYY-MM-DD", "D-M-YYYY", ISO.
 * Returns the Lagos calendar day or null.
 */
export function parseExamDay(raw?: string | null): string | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${m[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : lagosDay(new Date(t));
}

export function daysBetween(fromDay: string, toDay: string): number {
  return Math.round((dayStart(toDay).getTime() - dayStart(fromDay).getTime()) / 86_400_000);
}

const norm = (v: unknown) =>
  String(v || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const compact = (v: unknown) => norm(v).replace(/ /g, '');

export interface TaskLink {
  linkType: StudyTaskLinkType | null;
  linkId: string | null;
  linkMeta: Record<string, unknown>;
}

/** Deep link (expo-router path) for a linked task; falls back to the study plan screen. */
export function deepLinkForTask(task: {
  linkType?: string | null;
  linkId?: string | null;
  linkMeta?: unknown;
  topic?: string | null;
  courseCode?: string | null;
}): string {
  const meta = (task.linkMeta && typeof task.linkMeta === 'object' ? task.linkMeta : {}) as Record<string, any>;
  const q = (params: Record<string, unknown>) =>
    Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join('&');
  switch (task.linkType) {
    case 'NOTE':
      return task.linkId ? `/notesDetails?${q({ id: task.linkId })}` : '/(main)/notesQuizes';
    case 'QUIZ':
      return task.linkId ? `/quizDetails?${q({ quizId: task.linkId })}` : '/(main)/notesQuizes';
    case 'DRILL':
      return `/drill?${q({ topic: meta.topic || task.topic, subjectKey: meta.subjectKey })}`.replace(/\?$/, '');
    case 'EXAM_TOPIC':
      return `/exam-tracks?${q({ examCode: meta.examCode, subject: meta.subject, topic: meta.topic || task.topic })}`.replace(/\?$/, '');
    case 'PAST_QUESTION':
      return task.linkId ? `/pqStudy?${q({ pastQuestionId: task.linkId })}` : '/pqStudy';
    default:
      return '/(main)/studyPlan';
  }
}

export interface LinkableTask {
  /** planJson task id */
  planTaskId?: string | null;
  subject?: string | null;
  topic?: string | null;
  learningMethod?: string | null;
}

/**
 * Best-effort links for generated plan tasks:
 * - drill / flashcard / spaced-repetition methods -> DRILL
 * - practice / quiz / test methods with an existing quiz for the matched note -> QUIZ
 * - task subject/topic matching one of the student's notes -> NOTE
 * - task subject matching an exam-track subject -> EXAM_TOPIC {examCode, subject, topic}
 * Always keeps `planTaskId` in linkMeta so planJson and StudyTask rows stay in sync.
 */
export async function buildTaskLinks(
  prisma: PrismaService,
  userId: string,
  tasks: LinkableTask[],
): Promise<TaskLink[]> {
  const [notes, enrollments] = await Promise.all([
    prisma.note
      .findMany({
        where: { userId },
        select: { id: true, title: true, courseCode: true, listsOfTopic: true },
        orderBy: { createdAt: 'desc' },
        take: 200,
      })
      .catch(() => [] as Array<{ id: string; title: string; courseCode: string; listsOfTopic: unknown }>),
    prisma.examTrackEnrollment
      .findMany({ where: { userId }, select: { examCode: true, subjects: true } })
      .catch(() => [] as Array<{ examCode: string; subjects: string[] }>),
  ]);

  const noteIndex = notes.map((n) => {
    const topics = (Array.isArray(n.listsOfTopic) ? n.listsOfTopic : [])
      .map((t: unknown) => {
        if (typeof t === 'string') return t;
        if (t && typeof t === 'object') {
          const o = t as Record<string, unknown>;
          return String(o.topic || o.title || o.name || '');
        }
        return '';
      })
      .map(norm)
      .filter(Boolean);
    return { id: n.id, title: n.title, titleN: norm(n.title), codeC: compact(n.courseCode), topics };
  });

  const noteIds = noteIndex.map((n) => n.id);
  const quizzes = noteIds.length
    ? await prisma.quiz
        .findMany({
          where: { userId, noteId: { in: noteIds } },
          select: { id: true, noteId: true },
          orderBy: { createdAt: 'desc' },
        })
        .catch(() => [] as Array<{ id: string; noteId: string | null }>)
    : [];
  const quizByNote = new Map<string, string>();
  for (const qz of quizzes) if (qz.noteId && !quizByNote.has(qz.noteId)) quizByNote.set(qz.noteId, qz.id);

  const findNote = (subject: string, topic: string) => {
    const sC = compact(subject);
    const sN = norm(subject);
    const tN = norm(topic);
    let best: (typeof noteIndex)[number] | null = null;
    let bestScore = 0;
    for (const n of noteIndex) {
      let score = 0;
      if (sC && n.codeC && n.codeC !== 'general' && (sC === n.codeC || sC.includes(n.codeC))) score += 3;
      if (sN && n.titleN && (sN === n.titleN || n.titleN.includes(sN) || sN.includes(n.titleN))) score += 2;
      if (tN && n.topics.some((t) => t === tN || t.includes(tN) || tN.includes(t))) score += 2;
      if (score > bestScore) {
        best = n;
        bestScore = score;
      }
    }
    return bestScore >= 2 ? best : null;
  };

  const findExamSubject = (subject: string) => {
    const sN = norm(subject);
    if (!sN) return null;
    for (const e of enrollments) {
      for (const s of e.subjects || []) {
        const n = norm(s);
        if (n && (n === sN || sN.includes(n) || n.includes(sN))) return { examCode: e.examCode, subject: s };
      }
    }
    return null;
  };

  return tasks.map((t) => {
    const subject = String(t.subject || '');
    const topic = String(t.topic || '');
    const method = norm(t.learningMethod);
    const base: Record<string, unknown> = {};
    if (t.planTaskId) base.planTaskId = t.planTaskId;

    const note = findNote(subject, topic);
    const exam = findExamSubject(subject);

    if (/drill|flashcard|spaced|review deck/.test(method)) {
      return {
        linkType: 'DRILL',
        linkId: null,
        linkMeta: { ...base, topic: topic || subject, ...(exam ? { examCode: exam.examCode, subject: exam.subject } : { subject }) },
      };
    }
    if (note && /quiz|test|practice|self assess|past question/.test(method) && quizByNote.has(note.id)) {
      return { linkType: 'QUIZ', linkId: quizByNote.get(note.id)!, linkMeta: { ...base, noteId: note.id, noteTitle: note.title } };
    }
    if (note) return { linkType: 'NOTE', linkId: note.id, linkMeta: { ...base, noteTitle: note.title } };
    if (exam) {
      return {
        linkType: 'EXAM_TOPIC',
        linkId: null,
        linkMeta: { ...base, examCode: exam.examCode, subject: exam.subject, topic: topic || exam.subject },
      };
    }
    return { linkType: null, linkId: null, linkMeta: base };
  });
}
