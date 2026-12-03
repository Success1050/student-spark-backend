import { lagosDate } from '../mastery.service.js';

/** A question the drill player can show (same shape as ReviewItem.question). */
export interface DrillQuestion {
  type: 'MCQ' | 'TRUE_FALSE' | 'FLASHCARD' | 'FILL';
  prompt: string;
  options?: string[];
  answerIndex?: number;
  answer?: string;
  explanation?: string;
}

export const DRILL_SIZE = 5;
/** A drill needs at least this many questions before we charge for it. */
export const DRILL_MIN = 3;

const DAY_MS = 86_400_000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

const clean = (v: unknown, max = 600) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** "2026-11-30" + n days. */
export function addDays(ymd: string, n: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Monday (Lagos calendar) of the week containing `ymd`. */
export function mondayOf(ymd: string): string {
  const day = new Date(`${ymd}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(ymd, -((day + 6) % 7));
}

/** UTC instant of Lagos midnight at the start of `ymd`. */
export function lagosMidnight(ymd: string): Date {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) - LAGOS_OFFSET_MS);
}

/** [start, end) instants of the Lagos week starting on Monday `weekStart`. */
export function weekRange(weekStart: string): { start: Date; end: Date } {
  return { start: lagosMidnight(weekStart), end: lagosMidnight(addDays(weekStart, 7)) };
}

export function currentWeekStart(now = new Date()): string {
  return mondayOf(lagosDate(now));
}

export function lastCompletedWeekStart(now = new Date()): string {
  return addDays(currentWeekStart(now), -7);
}

export function isYmd(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}

/** Streak as the student sees it now: it only survives if the last drill was today or yesterday. */
export function liveStreak(
  user: { drillStreak: number; lastDrillDate: string | null; streakFreezeWeek?: string | null } | null,
  today = lagosDate(),
  canFreeze = false,
): number {
  if (!user?.lastDrillDate) return 0;
  if (user.lastDrillDate === today || user.lastDrillDate === addDays(today, -1)) return user.drillStreak;
  // Paid plans: one missed day a week is forgiven, so the streak is still "alive" until today's drill.
  if (canFreeze && user.lastDrillDate === addDays(today, -2) && user.streakFreezeWeek !== mondayOf(today)) return user.drillStreak;
  return 0;
}

/** Subject key "JAMB:Biology" -> { examCode: 'JAMB', subject: 'Biology', isExam: true }. */
export function splitSubjectKey(subjectKey: string): { prefix: string; subject: string; isExam: boolean } {
  const idx = subjectKey.indexOf(':');
  const prefix = idx > 0 ? subjectKey.slice(0, idx) : 'SUBJECT';
  const subject = idx > 0 ? subjectKey.slice(idx + 1) : subjectKey;
  return { prefix, subject, isExam: !['COURSE', 'SUBJECT'].includes(prefix) };
}

/**
 * Turn one question from any of our stores (TopicContent pools, Quiz.questions, AI output) into a
 * DrillQuestion. Returns null when it can't be graded reliably.
 */
export function normalizeQuestion(raw: any): DrillQuestion | null {
  if (!raw || typeof raw !== 'object') return null;
  const prompt = clean(raw.prompt ?? raw.question ?? raw.questionText ?? raw.q ?? raw.text);
  if (prompt.length < 5) return null;
  const explanation = clean(raw.explanation ?? raw.rationale ?? raw.solution, 800) || undefined;
  const type = String(raw.type || '').toUpperCase();

  const rawOptions = raw.options ?? raw.choices ?? raw.answers;
  let options: string[] = [];
  if (Array.isArray(rawOptions)) {
    options = rawOptions.map((o: any) => clean(typeof o === 'object' && o ? (o.text ?? o.label ?? o.value) : o, 200));
  } else if (rawOptions && typeof rawOptions === 'object') {
    // { A: "...", B: "..." }
    options = Object.keys(rawOptions)
      .sort()
      .map((k) => clean(rawOptions[k], 200));
  }
  // Strip "A. " / "(b) " prefixes so the player can add its own letters.
  options = options.map((o) => o.replace(/^\(?[A-Ea-e][).:]\s+/, '').trim());

  if (type === 'TRUE_FALSE' || (typeof raw.answer === 'boolean' && options.length === 0)) {
    const ans =
      typeof raw.answer === 'boolean'
        ? raw.answer
        : typeof raw.isTrue === 'boolean'
          ? raw.isTrue
          : typeof raw.answerIndex === 'number'
            ? raw.answerIndex === 0
            : /^t(rue)?$/i.test(String(raw.answer ?? raw.correctAnswer ?? raw.correct_answer ?? ''));
    return { type: 'TRUE_FALSE', prompt, options: ['True', 'False'], answerIndex: ans ? 0 : 1, explanation };
  }

  if (options.length >= 2 && options.every((o) => o.length > 0) && new Set(options.map((o) => o.toLowerCase())).size === options.length) {
    let idx: number | null = null;
    for (const key of ['answerIndex', 'correctIndex', 'correct_index', 'correctOption']) {
      const n = raw[key];
      if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < options.length) {
        idx = n;
        break;
      }
    }
    if (idx === null) {
      const ansText = clean(raw.correct_answer ?? raw.correctAnswer ?? raw.answer ?? raw.correct, 200);
      if (typeof raw.answer === 'number' && raw.answer >= 0 && raw.answer < options.length) idx = raw.answer;
      else if (ansText) {
        const letter = /^\(?([A-Ea-e])\)?[).:]?$/.exec(ansText);
        if (letter) idx = letter[1].toUpperCase().charCodeAt(0) - 65;
        else {
          const stripped = ansText.replace(/^\(?[A-Ea-e][).:]\s+/, '').toLowerCase();
          const found = options.findIndex((o) => o.toLowerCase() === stripped);
          if (found >= 0) idx = found;
        }
      }
    }
    if (idx === null || idx < 0 || idx >= options.length) return null;
    return { type: 'MCQ', prompt, options: options.slice(0, 6), answerIndex: idx, explanation };
  }

  const answer = clean(raw.answer ?? raw.back ?? raw.correctAnswer ?? raw.correct_answer, 300);
  if (!answer) return null;
  if (type === 'FILL') return { type: 'FILL', prompt, answer, explanation };
  return { type: 'FLASHCARD', prompt: clean(raw.front ?? prompt), answer, explanation };
}

/** Question lists live in several shapes: [...], {questions:[...]}, {items:[...]}. */
export function questionList(json: unknown): any[] {
  if (Array.isArray(json)) return json;
  if (json && typeof json === 'object') {
    const o = json as Record<string, unknown>;
    for (const k of ['questions', 'items', 'cards']) if (Array.isArray(o[k])) return o[k] as any[];
  }
  return [];
}

/** Validate AI MCQs for a fix-it drill. */
export function validateAiMcqs(parsed: unknown): DrillQuestion[] {
  const out: DrillQuestion[] = [];
  const seen = new Set<string>();
  for (const raw of questionList(parsed)) {
    const q = normalizeQuestion(raw);
    if (!q || q.type !== 'MCQ' || (q.options?.length || 0) < 3) continue;
    const key = q.prompt.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(q);
  }
  return out;
}

/** "3h 20m" / "45m". */
export function formatMinutes(min: number): string {
  const m = Math.max(0, Math.round(min));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h}h ${r}m` : `${h}h`;
}

export function isEmail(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
}
