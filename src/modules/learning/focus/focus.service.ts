import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service.js';
import { OpenAiService } from '../../ai/services/openai.service.js';
import { parseAiJson } from '../../games/solo-game-generators.js';
import { MasteryService, ReviewQuestionInput, cleanTopic, lagosDate, subjectKeyOf } from '../mastery.service.js';
import { PremiumStudyService } from '../premium-study.service.js';
import {
  DrillQuestion,
  addDays,
  currentWeekStart,
  lagosMidnight,
  normalizeQuestion,
  questionList,
  splitSubjectKey,
  weekRange,
} from '../drills/drill-utils.js';

type FocusRow = NonNullable<Awaited<ReturnType<PrismaService['focusSession']['findFirst']>>>;
type ReviewRow = Awaited<ReturnType<PrismaService['reviewItem']['findMany']>>[number];

export const FOCUS_MIN_MINUTES = 5;
export const FOCUS_MAX_MINUTES = 90;
export const FOCUS_GOAL_MIN = 10;
export const FOCUS_GOAL_MAX = 600;
/** A session counts as COMPLETED when at least this share of the planned time was focused. */
const COMPLETE_RATIO = 0.6;
const CHECK_SIZE = 5;
const CHECK_MIN = 3;
/** A RUNNING session older than this is offered for resume no longer. */
const RESUME_WINDOW_MS = 12 * 60 * 60 * 1000;

/** Stored on FocusSession.checkJson. Answers stay on the server until submit. */
interface CheckItem {
  itemId: string;
  subjectKey: string;
  subject: string;
  topic: string;
  question: DrillQuestion;
}
interface CheckState {
  createdAt: string;
  creditsSpent: number;
  items: CheckItem[];
  submittedAt?: string;
  answers?: (number | null)[];
}

const shuffle = <T>(arr: T[]): T[] => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

const cleanText = (v: unknown, max: number) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

const gradeable = (q: unknown): q is DrillQuestion => {
  const x = q as DrillQuestion | null;
  return Boolean(
    x &&
      (x.type === 'MCQ' || x.type === 'TRUE_FALSE') &&
      Array.isArray(x.options) &&
      x.options.length >= 2 &&
      typeof x.answerIndex === 'number' &&
      x.answerIndex >= 0 &&
      x.answerIndex < x.options.length,
  );
};

const minutesOf = (seconds: number) => Math.round(seconds / 60);

/**
 * Focus timer: server-tracked study sessions (clamped to wall-clock time), daily goal, weekly
 * chart, focus streak, and a premium 5-question check on what was just studied.
 */
@Injectable()
export class FocusService {
  private readonly logger = new Logger(FocusService.name);
  /** Stops a double tap from preparing (and charging) two checks at once. */
  private readonly preparing = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly mastery: MasteryService,
    private readonly premium: PremiumStudyService,
    private readonly openai: OpenAiService,
  ) {}

  // ───────────────────────────── helpers ─────────────────────────────

  private view(s: FocusRow) {
    const check = s.checkJson as unknown as CheckState | null;
    return {
      id: s.id,
      subject: s.subject,
      subjectKey: s.subjectKey,
      topic: s.topic,
      studyTaskId: s.studyTaskId,
      plannedMinutes: s.plannedMinutes,
      focusedSeconds: s.focusedSeconds,
      focusedMinutes: minutesOf(s.focusedSeconds),
      status: s.status as 'RUNNING' | 'COMPLETED' | 'ABANDONED',
      deepFocus: s.deepFocus,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      checkScore: s.checkScore,
      checkTotal: check?.submittedAt ? check.items.length : null,
      hasCheck: Boolean(check?.items?.length),
      checkSubmitted: Boolean(check?.submittedAt),
    };
  }

  private async own(userId: string, id: string) {
    const s = await this.prisma.focusSession.findFirst({ where: { id, userId } });
    if (!s) throw new NotFoundException('Focus session not found');
    return s;
  }

  /** Match free-text subject to the student's exam-track / course mastery buckets. */
  private async resolveSubjectKey(userId: string, subject: string | null): Promise<string | null> {
    if (!subject) return null;
    const lower = subject.toLowerCase();
    const tracks = await this.prisma.examTrackEnrollment.findMany({ where: { userId }, select: { examCode: true, subjects: true } });
    for (const t of tracks) {
      const hit = t.subjects.find((s) => s.toLowerCase() === lower);
      if (hit) return subjectKeyOf({ examCode: t.examCode, subject: hit });
    }
    // "JAMB Biology" / "WAEC: Physics"
    const examPrefixed = /^([A-Za-z]{3,6})[\s:/-]+(.+)$/.exec(subject);
    if (examPrefixed) {
      const code = examPrefixed[1].toUpperCase();
      const t = tracks.find((x) => x.examCode.toUpperCase() === code);
      const hit = t?.subjects.find((s) => s.toLowerCase() === examPrefixed[2].trim().toLowerCase());
      if (t && hit) return subjectKeyOf({ examCode: t.examCode, subject: hit });
    }
    const m = await this.prisma.topicMastery.findFirst({
      where: { userId, subject: { equals: subject, mode: 'insensitive' } },
      orderBy: { lastPracticedAt: 'desc' },
      select: { subjectKey: true },
    });
    if (m) return m.subjectKey;
    // Course codes like "BIO 101" / "CSC201".
    if (/^[A-Za-z]{2,4}\s?\d{3}[A-Za-z]?$/.test(subject)) return subjectKeyOf({ courseCode: subject.replace(/\s+/g, '') });
    return subjectKeyOf({ subject });
  }

  /** Total focused seconds in [from, to). */
  private async focusedSecondsBetween(userId: string, from: Date, to: Date) {
    const agg = await this.prisma.focusSession.aggregate({
      where: { userId, status: { not: 'RUNNING' }, startedAt: { gte: from, lt: to } },
      _sum: { focusedSeconds: true },
    });
    return agg._sum.focusedSeconds || 0;
  }

  private async todayProgress(userId: string) {
    const today = lagosDate();
    const [seconds, user] = await Promise.all([
      this.focusedSecondsBetween(userId, lagosMidnight(today), lagosMidnight(addDays(today, 1))),
      this.prisma.user.findUnique({ where: { id: userId }, select: { focusDailyGoalMinutes: true } }),
    ]);
    const goal = user?.focusDailyGoalMinutes ?? 60;
    const minutes = minutesOf(seconds);
    return { date: today, minutes, goalMinutes: goal, goalPct: goal ? Math.min(100, Math.round((minutes / goal) * 100)) : 0, goalMet: minutes >= goal };
  }

  // ───────────────────────────── start / finish ─────────────────────────────

  async start(
    userId: string,
    body: { subject?: unknown; topic?: unknown; studyTaskId?: unknown; plannedMinutes?: unknown; deepFocus?: unknown },
  ) {
    const planned = Math.round(Number(body?.plannedMinutes));
    if (!Number.isFinite(planned) || planned < FOCUS_MIN_MINUTES || planned > FOCUS_MAX_MINUTES) {
      throw new BadRequestException(`Choose between ${FOCUS_MIN_MINUTES} and ${FOCUS_MAX_MINUTES} minutes.`);
    }
    let subject = cleanText(body?.subject, 120) || null;
    let topic = cleanText(body?.topic, 120) || null;
    let studyTaskId: string | null = null;
    if (body?.studyTaskId) {
      const task = await this.prisma.studyTask.findFirst({
        where: { id: String(body.studyTaskId), userId },
        select: { id: true, title: true, topic: true, courseCode: true, linkMeta: true },
      });
      if (!task) throw new NotFoundException('Study task not found');
      studyTaskId = task.id;
      const meta = (task.linkMeta || {}) as { subject?: string; topic?: string };
      if (!subject) {
        subject = cleanText(meta.subject || (task.courseCode && task.courseCode.toLowerCase() !== 'general' ? task.courseCode : task.title), 120) || null;
      }
      if (!topic) topic = cleanText(meta.topic || task.topic, 120) || null;
    }
    const subjectKey = await this.resolveSubjectKey(userId, subject);

    // One RUNNING session per user: a new one abandons the old (nothing counted for it).
    await this.prisma.focusSession.updateMany({
      where: { userId, status: 'RUNNING' },
      data: { status: 'ABANDONED', endedAt: new Date() },
    });
    const session = await this.prisma.focusSession.create({
      data: { userId, subject, subjectKey, topic, studyTaskId, plannedMinutes: planned, deepFocus: body?.deepFocus === true, status: 'RUNNING' },
    });
    return { success: true, session: this.view(session) };
  }

  async finish(userId: string, id: string, body: { focusedSeconds?: unknown }) {
    const session = await this.own(userId, id);
    if (session.status !== 'RUNNING') {
      // Retry / double tap: same summary, nothing counted twice.
      return { success: true, alreadyFinished: true, ...(await this.summary(userId, session, false)) };
    }
    const reported = Math.max(0, Math.round(Number(body?.focusedSeconds) || 0));
    const now = new Date();
    const elapsed = Math.floor((now.getTime() - session.startedAt.getTime()) / 1000) + 5; // small network grace
    const focusedSeconds = Math.max(0, Math.min(reported, elapsed, session.plannedMinutes * 60 + 60));
    const status = focusedSeconds >= session.plannedMinutes * 60 * COMPLETE_RATIO ? 'COMPLETED' : 'ABANDONED';

    const claimed = await this.prisma.focusSession.updateMany({
      where: { id: session.id, status: 'RUNNING' },
      data: { status, focusedSeconds, endedAt: now },
    });
    const fresh = await this.prisma.focusSession.findUniqueOrThrow({ where: { id: session.id } });
    if (claimed.count === 0) return { success: true, alreadyFinished: true, ...(await this.summary(userId, fresh, false)) };

    let taskCompleted = false;
    if (status === 'COMPLETED' && fresh.studyTaskId) {
      const res = await this.prisma.studyTask
        .updateMany({ where: { id: fresh.studyTaskId, userId, completed: false }, data: { completed: true, completedAt: now } })
        .catch(() => ({ count: 0 }));
      taskCompleted = res.count > 0;
    }
    return { success: true, alreadyFinished: false, ...(await this.summary(userId, fresh, taskCompleted)) };
  }

  private async summary(userId: string, s: FocusRow, taskCompleted: boolean) {
    const today = await this.todayProgress(userId);
    const minutes = minutesOf(s.focusedSeconds);
    const completed = s.status === 'COMPLETED';
    return {
      session: this.view(s),
      summary: {
        minutes,
        focusedSeconds: s.focusedSeconds,
        plannedMinutes: s.plannedMinutes,
        completed,
        taskCompleted,
        /** Questions can be prepared when the session has a subject or the deck has something due. */
        canCheck: s.status !== 'RUNNING' && s.focusedSeconds >= 60,
        message: completed
          ? today.goalMet
            ? `Great focus! ${minutes} min done and today's goal is reached 🎯`
            : `Nice! ${minutes} min of focused study.`
          : minutes > 0
            ? `${minutes} min counted. Short sessions still add up.`
            : 'Session ended. Try a shorter timer next time.',
      },
      today,
    };
  }

  // ───────────────────────────── check ─────────────────────────────

  private toCheckItem(r: ReviewRow): CheckItem {
    return { itemId: r.id, subjectKey: r.subjectKey, subject: r.subject, topic: r.topic, question: r.question as unknown as DrillQuestion };
  }

  /** Questions without answers or explanations. */
  private publicCheck(session: FocusRow, state: CheckState) {
    return {
      sessionId: session.id,
      subject: session.subject,
      topic: session.topic,
      total: state.items.length,
      submitted: Boolean(state.submittedAt),
      questions: state.items.map((it) => ({
        itemId: it.itemId,
        type: it.question.type,
        prompt: it.question.prompt,
        options: it.question.options || [],
        topic: it.topic,
      })),
    };
  }

  private async poolQuestions(userId: string, subjectKey: string, topic: string | null, exclude: string[], need: number): Promise<ReviewRow[]> {
    const { prefix, subject, isExam } = splitSubjectKey(subjectKey);
    if (!isExam || need <= 0) return [];
    const contents = await this.prisma.topicContent.findMany({
      where: {
        examCode: { equals: prefix, mode: 'insensitive' },
        subject: { equals: subject, mode: 'insensitive' },
        kind: 'QUESTIONS',
        ...(topic ? { topic: { equals: topic, mode: 'insensitive' } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 12,
    });
    const inputs: ReviewQuestionInput[] = [];
    for (const c of shuffle(contents)) {
      for (const raw of shuffle(questionList(c.contentJson)).slice(0, 4)) {
        const q = normalizeQuestion(raw);
        if (!gradeable(q)) continue;
        inputs.push({ sourceType: 'EXAM_TRACK', sourceId: c.id, subjectKey, subject: c.subject, topic: c.topic, question: q as ReviewQuestionInput['question'] });
      }
      if (inputs.length >= need * 3) break;
    }
    return this.deckRows(userId, inputs, exclude, need);
  }

  /** Add to the student's deck and return their rows (not already picked). */
  private async deckRows(userId: string, inputs: ReviewQuestionInput[], exclude: string[], need: number): Promise<ReviewRow[]> {
    if (!inputs.length || need <= 0) return [];
    await this.mastery.addReviewItems(userId, inputs);
    const prints = inputs.map((i) => MasteryService.fingerprint(i.question.prompt));
    const rows = await this.prisma.reviewItem.findMany({
      where: { userId, fingerprint: { in: prints }, id: { notIn: exclude } },
      orderBy: [{ repetitions: 'asc' }, { dueAt: 'asc' }],
      take: need * 3,
    });
    return shuffle(rows.filter((r) => gradeable(r.question))).slice(0, need);
  }

  private async aiQuestions(userId: string, subjectKey: string, subject: string, topic: string | null, count: number, avoid: string[], exclude: string[]) {
    const { prefix, isExam } = splitSubjectKey(subjectKey);
    const level = isExam
      ? `the Nigerian ${prefix} exam (${subject})`
      : prefix === 'COURSE'
        ? `the Nigerian university / polytechnic course ${subject}`
        : `${subject} for Nigerian secondary / tertiary students`;
    const about = topic ? `the topic "${topic}" in ${level}` : `core topics of ${level}`;
    const avoidText = avoid.length
      ? `\nDo NOT repeat these questions the student already has:\n${avoid.slice(0, 10).map((a) => `- ${a.slice(0, 100)}`).join('\n')}`
      : '';
    const raw = await this.openai.chatCompletion({
      taskType: 'QUIZ',
      temperature: 0.6,
      maxTokens: 1200,
      systemPrompt:
        'You are an experienced Nigerian examiner. Write accurate, unambiguous multiple-choice questions at the right level. Reply with JSON only.',
      userPrompt: `A student just finished a focused study session. Write ${count} quick multiple-choice questions to check their understanding of ${about}.
RULES
- Exactly 4 options each, only ONE correct. Options must be distinct and plausible.
- Test understanding (definitions, application, short calculations where relevant), not trivia.
- "answerIndex" is the 0-based index of the correct option.
- "topic": the short syllabus topic the question tests${topic ? ` (use "${topic}")` : ''}.
- "explanation": one or two short sentences saying why the answer is correct.
Reply ONLY with JSON: {"questions":[{"topic":"...","prompt":"...","options":["...","...","...","..."],"answerIndex":0,"explanation":"..."}]}${avoidText}`,
    });
    const inputs: ReviewQuestionInput[] = [];
    const seen = new Set<string>();
    for (const r of questionList(parseAiJson(raw))) {
      const q = normalizeQuestion(r);
      if (!q || q.type !== 'MCQ' || (q.options?.length || 0) < 3 || !gradeable(q)) continue;
      const k = q.prompt.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      inputs.push({
        sourceType: 'DRILL',
        subjectKey,
        subject,
        topic: cleanTopic(topic || (r as any)?.topic),
        question: q as ReviewQuestionInput['question'],
      });
    }
    return this.deckRows(userId, inputs.slice(0, count), exclude, count);
  }

  private async buildCheck(userId: string, s: FocusRow): Promise<CheckItem[]> {
    const picked: ReviewRow[] = [];
    const ids = () => picked.map((p) => p.id);
    const need = () => CHECK_SIZE - picked.length;
    const now = Date.now();
    const rank = (r: ReviewRow) => (r.dueAt.getTime() <= now ? 0 : r.lastResult === false ? 1 : 2);
    const take = (rows: ReviewRow[]) =>
      picked.push(
        ...[...rows]
          .filter((r) => gradeable(r.question) && !ids().includes(r.id))
          .sort((a, b) => rank(a) - rank(b) || a.dueAt.getTime() - b.dueAt.getTime())
          .slice(0, need()),
      );

    const subjectKey = s.subjectKey;
    if (!subjectKey) {
      // No subject: due / weak questions from the whole deck.
      take(await this.prisma.reviewItem.findMany({ where: { userId }, orderBy: { dueAt: 'asc' }, take: 40 }));
      return picked.map((r) => this.toCheckItem(r));
    }

    let subjectRows: ReviewRow[] = [];
    // 1. Deck: this topic first (due → got wrong → rest), then the rest of the subject.
    if (s.topic) {
      take(await this.prisma.reviewItem.findMany({ where: { userId, subjectKey, topic: { equals: s.topic, mode: 'insensitive' } }, orderBy: { dueAt: 'asc' }, take: 30 }));
    }
    if (need() > 0) {
      const weak = await this.prisma.topicMastery.findMany({ where: { userId, subjectKey, attempts: { gt: 0 }, score: { lt: 70 } }, select: { topic: true } });
      const rows = await this.prisma.reviewItem.findMany({ where: { userId, subjectKey, id: { notIn: ids() } }, orderBy: { dueAt: 'asc' }, take: 40 });
      subjectRows = rows;
      // Without a topic: due first, then weak topics, then the rest.
      const weakSet = new Set(weak.map((w) => w.topic.toLowerCase()));
      const due = rows.filter((r) => r.dueAt.getTime() <= now);
      const weakRows = rows.filter((r) => r.dueAt.getTime() > now && weakSet.has(r.topic.toLowerCase()));
      // When a topic was set, only top up from the subject if the topic had nothing due/weak to offer.
      take(s.topic ? [...due, ...weakRows] : [...due, ...weakRows, ...rows]);
    }

    // 2. Shared exam-topic pool (topic first, then the whole subject).
    if (need() > 0) picked.push(...(await this.poolQuestions(userId, subjectKey, s.topic, ids(), need())));
    if (need() > 0 && s.topic) picked.push(...(await this.poolQuestions(userId, subjectKey, null, ids(), need())));

    // 3. One cheap AI call.
    if (need() > 0) {
      try {
        const { subject: keySubject } = splitSubjectKey(subjectKey);
        const avoid = picked.map((p) => String((p.question as any)?.prompt || '')).filter(Boolean);
        picked.push(...(await this.aiQuestions(userId, subjectKey, s.subject || keySubject, s.topic, Math.max(3, need()), avoid, ids())));
      } catch (err: any) {
        this.logger.warn(`focus check AI generation failed: ${err?.message}`);
      }
    }
    // 4. Anything else on this subject in the deck.
    if (need() > 0) take(subjectRows);
    return picked.slice(0, CHECK_SIZE).map((r) => this.toCheckItem(r));
  }

  async check(userId: string, id: string) {
    const session = await this.own(userId, id);
    if (session.status === 'RUNNING') throw new BadRequestException('Finish your focus session first.');
    const existing = session.checkJson as unknown as CheckState | null;
    if (existing?.items?.length) {
      // Already prepared (and paid for): never charged twice.
      return { success: true, reused: true, creditsSpent: 0, check: this.publicCheck(session, existing), ...(existing.submittedAt ? { result: this.result(session, existing) } : {}) };
    }
    if (session.focusedSeconds < 60) throw new BadRequestException('Focus for at least a minute to take the check.');

    const lockKey = `${userId}|${id}`;
    if (this.preparing.has(lockKey)) throw new BadRequestException({ code: 'CHECK_PREPARING', message: 'Your check is already being prepared…' });
    this.preparing.add(lockKey);
    let usageId: string | null = null;
    try {
      const { usageId: uid, creditsSpent } = await this.premium.consume(userId, 'focus_check');
      usageId = uid;
      const items = await this.buildCheck(userId, session);
      if (items.length < CHECK_MIN) {
        await this.premium.rollback(usageId);
        usageId = null;
        throw new ServiceUnavailableException({
          code: 'CHECK_UNAVAILABLE',
          message: session.subject
            ? `We couldn't prepare questions on ${session.subject} right now. You weren't charged. Please try again in a moment.`
            : 'Add a subject to your focus session so we can quiz you on it. You weren\'t charged.',
        });
      }
      const state: CheckState = { createdAt: new Date().toISOString(), creditsSpent, items };
      const claimed = await this.prisma.focusSession.updateMany({
        where: { id: session.id, userId, checkJson: { equals: Prisma.AnyNull } },
        data: { checkJson: state as any },
      });
      if (claimed.count === 0) {
        // Prepared elsewhere meanwhile: refund this one.
        await this.premium.rollback(usageId);
        usageId = null;
        const fresh = await this.own(userId, id);
        const st = fresh.checkJson as unknown as CheckState;
        return { success: true, reused: true, creditsSpent: 0, check: this.publicCheck(fresh, st) };
      }
      usageId = null;
      return { success: true, reused: false, creditsSpent, check: this.publicCheck(session, state) };
    } catch (err) {
      if (usageId) await this.premium.rollback(usageId);
      throw err;
    } finally {
      this.preparing.delete(lockKey);
    }
  }

  private result(session: FocusRow, state: CheckState) {
    const answers = state.answers || [];
    const items = state.items.map((it, i) => {
      const chosen = answers[i] ?? null;
      const correct = chosen !== null && chosen === it.question.answerIndex;
      return {
        itemId: it.itemId,
        prompt: it.question.prompt,
        options: it.question.options || [],
        topic: it.topic,
        chosenIndex: chosen,
        answerIndex: it.question.answerIndex ?? 0,
        correct,
        explanation: it.question.explanation || null,
      };
    });
    const score = items.filter((x) => x.correct).length;
    const pct = items.length ? Math.round((score / items.length) * 100) : 0;
    return {
      score,
      total: items.length,
      percentage: pct,
      items,
      message:
        pct === 100
          ? 'Perfect! That study session really stuck 🔥'
          : pct >= 60
            ? 'Good recall. The ones you missed will come back in your Spark Drill.'
            : 'Worth another look. These questions will come back soon so you can nail them.',
    };
  }

  async submitCheck(userId: string, id: string, body: { answers?: unknown }) {
    const session = await this.own(userId, id);
    const state = session.checkJson as unknown as CheckState | null;
    if (!state?.items?.length) throw new BadRequestException('Start the check first.');
    if (state.submittedAt) return { success: true, alreadySubmitted: true, result: this.result(session, state) };

    // answers: [1, 0, null, ...] in question order, or [{ itemId, answerIndex }], or { [itemId]: index }.
    const raw = body?.answers;
    const byItem = new Map<string, number>();
    if (Array.isArray(raw)) {
      raw.forEach((a, i) => {
        if (a && typeof a === 'object' && 'itemId' in a) {
          const n = Number((a as any).answerIndex);
          if (Number.isInteger(n)) byItem.set(String((a as any).itemId), n);
        } else if (typeof a === 'number' && Number.isInteger(a) && state.items[i]) {
          byItem.set(state.items[i].itemId, a);
        }
      });
    } else if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (Number.isInteger(Number(v))) byItem.set(k, Number(v));
    } else {
      throw new BadRequestException('answers are required.');
    }
    const answers = state.items.map((it) => {
      const n = byItem.get(it.itemId);
      return typeof n === 'number' && n >= 0 && n < (it.question.options?.length || 0) ? n : null;
    });
    const submitted: CheckState = { ...state, answers, submittedAt: new Date().toISOString() };
    const res = this.result(session, submitted);

    const claimed = await this.prisma.focusSession.updateMany({
      where: { id: session.id, userId, checkScore: null },
      data: { checkJson: submitted as any, checkScore: res.score },
    });
    if (claimed.count === 0) {
      const fresh = await this.own(userId, id);
      return { success: true, alreadySubmitted: true, result: this.result(fresh, fresh.checkJson as unknown as CheckState) };
    }

    // Spaced repetition per question, then ONE mastery.record call (it groups by topic, so no
    // read-modify-write races between answers on the same topic).
    for (const [i, it] of state.items.entries()) {
      await this.reschedule(userId, it.itemId, res.items[i].correct).catch((e: any) => this.logger.warn(`focus SM-2 update failed: ${e?.message}`));
    }
    await this.mastery.record(
      userId,
      state.items.map((it, i) => ({ subjectKey: it.subjectKey, subject: it.subject, topic: it.topic, correct: res.items[i].correct })),
    );
    return { success: true, alreadySubmitted: false, result: res };
  }

  /** SM-2 step for one review item (same rules as MasteryService.answerReview, without its own mastery write). */
  private async reschedule(userId: string, itemId: string, correct: boolean) {
    const item = await this.prisma.reviewItem.findFirst({ where: { id: itemId, userId } });
    if (!item) return;
    const q = correct ? 4 : 1;
    let { ease, intervalDays, repetitions, lapses } = item;
    if (q < 3) {
      repetitions = 0;
      intervalDays = 1;
      lapses += 1;
    } else {
      repetitions += 1;
      intervalDays = repetitions === 1 ? 1 : repetitions === 2 ? 3 : Math.round(Math.max(1, intervalDays) * ease);
    }
    ease = Math.max(1.3, ease + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)));
    intervalDays = Math.min(intervalDays, 180);
    await this.prisma.reviewItem.update({
      where: { id: item.id },
      data: { ease: Math.round(ease * 100) / 100, intervalDays, repetitions, lapses, lastResult: correct, dueAt: new Date(Date.now() + intervalDays * 86_400_000) },
    });
  }

  // ───────────────────────────── stats / goal ─────────────────────────────

  async stats(userId: string) {
    const today = lagosDate();
    const weekStart = currentWeekStart();
    const { start: weekFrom, end: weekTo } = weekRange(weekStart);
    const streakFrom = lagosMidnight(addDays(today, -400));

    const [user, weekRows, completedDays, best, running, recent, tracks, ownSubjects, lastSessions] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { focusDailyGoalMinutes: true } }),
      this.prisma.focusSession.findMany({
        where: { userId, status: { not: 'RUNNING' }, startedAt: { gte: weekFrom, lt: weekTo } },
        select: { startedAt: true, focusedSeconds: true, subject: true, status: true },
      }),
      this.prisma.focusSession.findMany({
        where: { userId, status: 'COMPLETED', startedAt: { gte: streakFrom } },
        select: { startedAt: true },
        orderBy: { startedAt: 'desc' },
      }),
      this.prisma.focusSession.findFirst({
        where: { userId, status: { not: 'RUNNING' }, focusedSeconds: { gt: 0 } },
        orderBy: [{ focusedSeconds: 'desc' }, { startedAt: 'desc' }],
      }),
      this.prisma.focusSession.findFirst({ where: { userId, status: 'RUNNING' }, orderBy: { startedAt: 'desc' } }),
      this.prisma.focusSession.findMany({
        where: { userId, subject: { not: null } },
        orderBy: { startedAt: 'desc' },
        take: 40,
        select: { subject: true },
      }),
      this.prisma.examTrackEnrollment.findMany({ where: { userId }, select: { examCode: true, subjects: true } }),
      this.prisma.studySubject.findMany({ where: { userId }, select: { name: true }, take: 30 }).catch(() => [] as { name: string }[]),
      this.prisma.focusSession.findMany({
        where: { userId, status: { not: 'RUNNING' }, focusedSeconds: { gt: 0 } },
        orderBy: { startedAt: 'desc' },
        take: 10,
        select: { id: true, subject: true, topic: true, focusedSeconds: true, plannedMinutes: true, status: true, startedAt: true },
      }),
    ]);

    const goal = user?.focusDailyGoalMinutes ?? 60;
    const days = Array.from({ length: 7 }, (_, i) => ({ date: addDays(weekStart, i), seconds: 0, sessions: 0 }));
    const perSubject = new Map<string, number>();
    let weekSeconds = 0;
    for (const r of weekRows) {
      const d = days.find((x) => x.date === lagosDate(r.startedAt));
      if (d) {
        d.seconds += r.focusedSeconds;
        d.sessions += 1;
      }
      weekSeconds += r.focusedSeconds;
      const name = r.subject || 'Other';
      perSubject.set(name, (perSubject.get(name) || 0) + r.focusedSeconds);
    }
    const todaySeconds = days.find((d) => d.date === today)?.seconds ?? 0;

    // Focus streak: consecutive Lagos days with ≥ 1 completed session, ending today or yesterday.
    const dateSet = new Set(completedDays.map((r) => lagosDate(r.startedAt)));
    let streak = 0;
    let cursor = dateSet.has(today) ? today : addDays(today, -1);
    while (dateSet.has(cursor)) {
      streak += 1;
      cursor = addDays(cursor, -1);
    }

    // Longest run of consecutive study days in the last ~400 days.
    let bestStreak = 0;
    let run = 0;
    let prev: string | null = null;
    for (const d of [...dateSet].sort()) {
      run = prev && addDays(prev, 1) === d ? run + 1 : 1;
      bestStreak = Math.max(bestStreak, run);
      prev = d;
    }

    const suggestions: string[] = [];
    const addSuggestion = (s?: string | null) => {
      const v = cleanText(s, 120);
      if (v && !suggestions.some((x) => x.toLowerCase() === v.toLowerCase())) suggestions.push(v);
    };
    recent.forEach((r) => addSuggestion(r.subject));
    tracks.forEach((t) => t.subjects.forEach(addSuggestion));
    ownSubjects.forEach((s) => addSuggestion(s.name));

    const runningFresh = running && Date.now() - running.startedAt.getTime() < RESUME_WINDOW_MS ? running : null;
    const todayMinutes = minutesOf(todaySeconds);
    return {
      success: true,
      today: { date: today, minutes: todayMinutes, goalMinutes: goal, goalPct: goal ? Math.min(100, Math.round((todayMinutes / goal) * 100)) : 0, goalMet: todayMinutes >= goal },
      dailyGoalMinutes: goal,
      week: {
        weekStart,
        totalMinutes: minutesOf(weekSeconds),
        sessions: weekRows.length,
        completedSessions: weekRows.filter((r) => r.status === 'COMPLETED').length,
        days: days.map((d) => ({ date: d.date, minutes: minutesOf(d.seconds), sessions: d.sessions, goalMet: minutesOf(d.seconds) >= goal })),
        bySubject: [...perSubject.entries()]
          .map(([subject, seconds]) => ({ subject, minutes: minutesOf(seconds) }))
          .filter((s) => s.minutes > 0)
          .sort((a, b) => b.minutes - a.minutes),
      },
      streak,
      bestStreak: Math.max(bestStreak, streak),
      recentSessions: lastSessions.map((r) => ({
        id: r.id,
        subject: r.subject,
        topic: r.topic,
        minutes: minutesOf(r.focusedSeconds),
        plannedMinutes: r.plannedMinutes,
        completed: r.status === 'COMPLETED',
        startedAt: r.startedAt.toISOString(),
      })),
      studiedToday: dateSet.has(today),
      bestSession: best
        ? { id: best.id, minutes: minutesOf(best.focusedSeconds), subject: best.subject, date: lagosDate(best.startedAt) }
        : null,
      running: runningFresh ? this.view(runningFresh) : null,
      subjectSuggestions: suggestions.slice(0, 20),
      limits: { minMinutes: FOCUS_MIN_MINUTES, maxMinutes: FOCUS_MAX_MINUTES, goalMin: FOCUS_GOAL_MIN, goalMax: FOCUS_GOAL_MAX },
    };
  }

  async setGoal(userId: string, body: { dailyGoalMinutes?: unknown }) {
    const n = Math.round(Number(body?.dailyGoalMinutes));
    if (!Number.isFinite(n) || n < FOCUS_GOAL_MIN || n > FOCUS_GOAL_MAX) {
      throw new BadRequestException(`Daily goal must be between ${FOCUS_GOAL_MIN} and ${FOCUS_GOAL_MAX} minutes.`);
    }
    await this.prisma.user.update({ where: { id: userId }, data: { focusDailyGoalMinutes: n } });
    return { success: true, dailyGoalMinutes: n, today: await this.todayProgress(userId) };
  }

  /** Abandon a running session without counting it (e.g. student cancels). */
  async cancel(userId: string, id: string) {
    const session = await this.own(userId, id);
    if (session.status === 'RUNNING') {
      await this.prisma.focusSession.updateMany({ where: { id, status: 'RUNNING' }, data: { status: 'ABANDONED', focusedSeconds: 0, endedAt: new Date() } });
    }
    return { success: true };
  }
}
