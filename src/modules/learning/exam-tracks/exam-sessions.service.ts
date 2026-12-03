import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { PrismaService } from '../../../database/prisma.service.js';
import { MasteryService, subjectKeyOf } from '../mastery.service.js';
import { PremiumStudyService } from '../premium-study.service.js';
import { DIFFICULTIES, Difficulty, ExamContentService, POOL_CAP, PoolQuestion, PoolRow } from './exam-content.service.js';
import { ExamTracksService, ResolvedSubject } from './exam-tracks.service.js';
import { ExamMeta } from './syllabus.data.js';

const PRACTICE_SIZE = 10;
const MIN_PRACTICE = 5;
const MIN_MOCK_PER_SUBJECT = 5;
const MAX_MOCK_QUESTIONS = 180;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Signed session token. Questions live in the shared pool; the token only references them
 * (row id + index), so answers never leave the server before submission and no session table is needed.
 */
interface SessionPayload {
  v: 1;
  /** nonce: one submission per session */
  n: string;
  u: string;
  m: 'P' | 'M';
  e: string;
  /** practice: subject, topic, difficulty */
  s?: string;
  tp?: string;
  d?: string;
  /** distinct pool row ids */
  r: string[];
  /** items: [rowIndex, questionIndex] */
  it: [number, number][];
  /** started at (ms) */
  t: number;
  /** duration (s), mock only */
  dur?: number;
}

interface SessionItem {
  rowId: string;
  subject: string;
  topic: string;
  difficulty: string;
  q: PoolQuestion;
}

interface PickRef {
  row: PoolRow;
  idx: number;
}

const shuffle = <T>(arr: T[]): T[] => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/** WAEC/NECO grade from a percentage. */
export function waecGrade(pct: number): string {
  if (pct >= 75) return 'A1';
  if (pct >= 70) return 'B2';
  if (pct >= 65) return 'B3';
  if (pct >= 60) return 'C4';
  if (pct >= 55) return 'C5';
  if (pct >= 50) return 'C6';
  if (pct >= 45) return 'D7';
  if (pct >= 40) return 'E8';
  return 'F9';
}

@Injectable()
export class ExamSessionsService {
  private readonly logger = new Logger(ExamSessionsService.name);
  private readonly secret = process.env.JWT_SECRET || process.env.JWT_ACCESS_SECRET || 'studentspark-exam-tracks';

  constructor(
    private readonly prisma: PrismaService,
    private readonly premium: PremiumStudyService,
    private readonly mastery: MasteryService,
    private readonly content: ExamContentService,
    private readonly tracks: ExamTracksService,
  ) {}

  // ---------------------------------------------------------------- tokens

  private sign(p: SessionPayload): string {
    const body = Buffer.from(JSON.stringify(p)).toString('base64url');
    const mac = createHmac('sha256', this.secret).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  private verify(token: unknown, userId: string, mode: 'P' | 'M'): SessionPayload {
    const [body, mac] = String(token || '').split('.');
    const bad = () => new BadRequestException({ code: 'SESSION_INVALID', message: 'This session is not valid. Start a new one.' });
    if (!body || !mac) throw bad();
    const expected = createHmac('sha256', this.secret).update(body).digest();
    let given: Buffer;
    try {
      given = Buffer.from(mac, 'base64url');
    } catch {
      throw bad();
    }
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw bad();
    let p: SessionPayload;
    try {
      p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      throw bad();
    }
    if (p.v !== 1 || p.m !== mode) throw bad();
    if (p.u !== userId) throw new ForbiddenException('This session belongs to another account.');
    if (Date.now() - p.t > SESSION_TTL_MS) throw new GoneException({ code: 'SESSION_EXPIRED', message: 'This session has expired. Start a new one.' });
    return p;
  }

  private encodeItems(picks: PickRef[]) {
    const r: string[] = [];
    const it: [number, number][] = [];
    for (const p of picks) {
      let ri = r.indexOf(p.row.id);
      if (ri < 0) ri = r.push(p.row.id) - 1;
      it.push([ri, p.idx]);
    }
    return { r, it };
  }

  private async loadItems(p: SessionPayload): Promise<SessionItem[]> {
    const rows = await this.prisma.topicContent.findMany({
      where: { id: { in: p.r } },
      select: { id: true, subject: true, topic: true, difficulty: true, contentJson: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return p.it.map(([ri, qi]) => {
      const row = byId.get(p.r[ri]);
      const q = (row?.contentJson as any)?.questions?.[qi] as PoolQuestion | undefined;
      if (!row || !q) throw new GoneException({ code: 'SESSION_INVALID', message: 'Some questions are no longer available. Start a new session.' });
      return { rowId: row.id, subject: row.subject, topic: row.topic, difficulty: row.difficulty, q };
    });
  }

  private async seenPrints(userId: string, subjectKeys: string[]) {
    const items = await this.prisma.reviewItem.findMany({
      where: { userId, subjectKey: { in: subjectKeys }, sourceType: 'EXAM_TRACK' },
      select: { fingerprint: true },
    });
    return new Set(items.map((i) => i.fingerprint));
  }

  private publicQuestion(item: SessionItem, index: number, withTopic: boolean) {
    return {
      index,
      subject: item.subject,
      ...(withTopic ? { topic: item.topic } : {}),
      prompt: item.q.prompt,
      options: item.q.options,
    };
  }

  /** A previous submission of the same session (network retry): returns it instead of double counting. */
  private async findSubmitted(userId: string, nonce: string) {
    return this.prisma.quiz.findFirst({
      where: { userId, questions: { path: ['sessionId'], equals: nonce } },
    });
  }

  // ---------------------------------------------------------------- practice

  private autoDifficulty(score: number, attempts: number): Difficulty {
    if (!attempts || score < 40) return 'EASY';
    if (score < 75) return 'MEDIUM';
    return 'HARD';
  }

  async startPractice(userId: string, dto: { examCode?: string; subject?: string; topic?: string; difficulty?: string }) {
    const r = await this.tracks.resolveSubject(dto.examCode, dto.subject);
    const topic = this.tracks.resolveTopic(r, dto.topic);
    const m = await this.prisma.topicMastery.findUnique({
      where: { userId_subjectKey_topic: { userId, subjectKey: r.subjectKey, topic } },
      select: { score: true, attempts: true },
    });
    const wanted = String(dto.difficulty || '').toUpperCase();
    const difficulty: Difficulty = (DIFFICULTIES as string[]).includes(wanted)
      ? (wanted as Difficulty)
      : this.autoDifficulty(m?.score ?? 0, m?.attempts ?? 0);

    const use = await this.premium.consume(userId, 'exam_practice');
    try {
      const seen = await this.seenPrints(userId, [r.subjectKey]);
      let rows = await this.content.poolRows(r.contentExam, r.subject, [topic]);
      const count = (rs: PoolRow[], onlyUnseen: boolean) =>
        rs
          .filter((x) => x.difficulty === difficulty)
          .reduce((n, x) => n + x.questions.filter((q) => !onlyUnseen || !seen.has(MasteryService.fingerprint(q.prompt))).length, 0);
      if (count(rows, true) < PRACTICE_SIZE && count(rows, false) < POOL_CAP) {
        try {
          await this.content.generateTopicBatch(r.contentExam, r.subject, topic, difficulty);
          rows = await this.content.poolRows(r.contentExam, r.subject, [topic]);
        } catch (err: any) {
          this.logger.warn(`practice generation failed (${r.subject} / ${topic}): ${err?.message}`);
        }
      }
      // Unseen questions at the chosen level first, then other levels, then ones seen before.
      const refs = rows.flatMap((row) => row.questions.map((q, idx) => ({ row, idx, q })));
      const rank = (x: (typeof refs)[number]) =>
        (seen.has(MasteryService.fingerprint(x.q.prompt)) ? 2 : 0) + (x.row.difficulty === difficulty ? 0 : 1);
      const picks = shuffle(refs)
        .sort((a, b) => rank(a) - rank(b))
        .slice(0, PRACTICE_SIZE);
      if (picks.length < MIN_PRACTICE) {
        throw new ServiceUnavailableException("Couldn't prepare questions for this topic right now. Please try again.");
      }
      const payload: SessionPayload = {
        v: 1,
        n: randomUUID(),
        u: userId,
        m: 'P',
        e: r.examCode,
        s: r.subject,
        tp: topic,
        d: difficulty,
        ...this.encodeItems(picks),
        t: Date.now(),
      };
      return {
        success: true,
        sessionToken: this.sign(payload),
        mode: 'PRACTICE',
        examCode: r.examCode,
        subject: r.subject,
        subjectKey: r.subjectKey,
        topic,
        difficulty,
        creditsSpent: use.creditsSpent,
        questions: picks.map((p, i) =>
          this.publicQuestion({ rowId: p.row.id, subject: p.row.subject, topic: p.row.topic, difficulty: p.row.difficulty, q: p.q }, i, false),
        ),
      };
    } catch (err) {
      await this.premium.rollback(use.usageId);
      throw err;
    }
  }

  /** Instant feedback for ONE answered practice question (practice only, never mock exams). */
  async checkPractice(userId: string, dto: { sessionToken?: string; index?: number; answerIndex?: number }) {
    const p = this.verify(dto.sessionToken, userId, 'P');
    const index = Number(dto.index);
    if (!Number.isInteger(index) || index < 0 || index >= p.it.length) throw new BadRequestException('Unknown question.');
    const [ri, qi] = p.it[index];
    const row = await this.prisma.topicContent.findUnique({ where: { id: p.r[ri] }, select: { contentJson: true } });
    const q = (row?.contentJson as any)?.questions?.[qi] as PoolQuestion | undefined;
    if (!q) throw new GoneException('Question no longer available.');
    const chosen = Number(dto.answerIndex);
    return {
      success: true,
      index,
      correct: chosen === q.answerIndex,
      answerIndex: q.answerIndex,
      explanation: q.explanation,
    };
  }

  private normalizeAnswers(raw: unknown, n: number): (number | null)[] {
    const arr = Array.isArray(raw) ? raw : [];
    return Array.from({ length: n }, (_, i) => {
      const v = arr[i];
      if (v === null || v === undefined || v === '') return null;
      const num = Number(v);
      return Number.isInteger(num) && num >= 0 && num <= 3 ? num : null;
    });
  }

  private grade(items: SessionItem[], answers: (number | null)[]) {
    return items.map((it, i) => ({
      index: i,
      subject: it.subject,
      topic: it.topic,
      prompt: it.q.prompt,
      options: it.q.options,
      answerIndex: it.q.answerIndex,
      chosen: answers[i],
      correct: answers[i] === it.q.answerIndex,
      explanation: it.q.explanation,
    }));
  }

  private topicBreakdown(results: ReturnType<ExamSessionsService['grade']>) {
    const map = new Map<string, { subject: string; topic: string; correct: number; total: number }>();
    for (const r of results) {
      const k = `${r.subject}|${r.topic}`;
      const g = map.get(k) || { subject: r.subject, topic: r.topic, correct: 0, total: 0 };
      g.total += 1;
      if (r.correct) g.correct += 1;
      map.set(k, g);
    }
    return [...map.values()]
      .map((g) => ({ ...g, percentage: Math.round((g.correct / g.total) * 100) }))
      .sort((a, b) => a.percentage - b.percentage || b.total - a.total);
  }

  /** Mastery + spaced repetition for every graded question. */
  private async recordLearning(userId: string, examCode: string, quizId: string, results: ReturnType<ExamSessionsService['grade']>) {
    const keyOf = (subject: string) => subjectKeyOf({ examCode, subject });
    await this.mastery.record(
      userId,
      results
        .filter((r) => r.chosen !== null)
        .map((r) => ({ subjectKey: keyOf(r.subject), subject: r.subject, topic: r.topic, correct: r.correct })),
    );
    const review = results.map((r) => ({
      sourceType: 'EXAM_TRACK' as const,
      sourceId: quizId,
      subjectKey: keyOf(r.subject),
      subject: r.subject,
      topic: r.topic,
      question: { type: 'MCQ' as const, prompt: r.prompt, options: r.options, answerIndex: r.answerIndex, explanation: r.explanation },
      wrong: !r.correct,
    }));
    for (let i = 0; i < review.length; i += 100) {
      await this.mastery.addReviewItems(userId, review.slice(i, i + 100)).catch(() => 0);
    }
  }

  /** Legacy-compatible Quiz.questions JSON (so the existing quiz screens can open it too). */
  private quizJson(
    title: string,
    courseCode: string,
    timeLimit: number,
    difficulty: string,
    results: ReturnType<ExamSessionsService['grade']>,
    extra: Record<string, unknown>,
  ) {
    return {
      quiz_metadata: {
        difficulty: difficulty.charAt(0) + difficulty.slice(1).toLowerCase(),
        note_title: title,
        time_limit: timeLimit,
        course_code: courseCode,
        topics_covered: [...new Set(results.map((r) => r.topic))],
        total_questions: results.length,
      },
      questions: results.map((r) => ({
        question_number: r.index + 1,
        question: r.prompt,
        options: r.options,
        correct_answer: r.options[r.answerIndex],
        explanation: r.explanation,
        topic: r.topic,
        subject: r.subject,
        difficulty: difficulty.toLowerCase(),
        marks: 1,
        answer_index: r.answerIndex,
        chosen_index: r.chosen,
        user_answer: r.chosen === null ? null : r.options[r.chosen],
      })),
      study_tips: [],
      ...extra,
    };
  }

  /** Rebuild graded results from a stored quiz (for idempotent re-submits). */
  private resultsFromQuiz(json: any): ReturnType<ExamSessionsService['grade']> {
    return (Array.isArray(json?.questions) ? json.questions : []).map((q: any, i: number) => ({
      index: i,
      subject: q.subject,
      topic: q.topic,
      prompt: q.question,
      options: q.options,
      answerIndex: q.answer_index,
      chosen: q.chosen_index ?? null,
      correct: q.chosen_index === q.answer_index,
      explanation: q.explanation,
    }));
  }

  async submitPractice(userId: string, dto: { sessionToken?: string; answers?: unknown; timeSpentSeconds?: number }) {
    const p = this.verify(dto.sessionToken, userId, 'P');
    const previous = await this.findSubmitted(userId, p.n);
    if (previous) {
      const json = previous.questions as any;
      return { ...(json?.examTrack?.response || {}), results: this.resultsFromQuiz(json), quizId: previous.id, alreadySubmitted: true };
    }
    const items = await this.loadItems(p);
    const answers = this.normalizeAnswers(dto.answers, items.length);
    const results = this.grade(items, answers);
    const correct = results.filter((r) => r.correct).length;
    const total = results.length;
    const percentage = Math.round((correct / total) * 100);
    const subject = p.s || items[0].subject;
    const topic = p.tp || items[0].topic;
    const subjectKey = subjectKeyOf({ examCode: p.e, subject });
    const elapsed = Math.round((Date.now() - p.t) / 1000);
    const timeSpent = Math.max(0, Math.min(Number(dto.timeSpentSeconds) || elapsed, elapsed + 5, 6 * 3600));
    const title = `${subject}: ${topic}`;

    const response = {
      success: true,
      mode: 'EXAM_TRACK',
      examCode: p.e,
      subject,
      subjectKey,
      topic,
      difficulty: p.d || 'MEDIUM',
      correct,
      total,
      percentage,
      timeSpentSeconds: timeSpent,
    };
    const quiz = await this.prisma.quiz.create({
      data: {
        userId,
        title: title.slice(0, 180),
        courseCode: subject.slice(0, 60),
        questions: this.quizJson(title, subject, PRACTICE_SIZE * 60, p.d || 'MEDIUM', results, {
          sessionId: p.n,
          examTrack: { examCode: p.e, mode: 'EXAM_TRACK', subjects: [subject], topic, response },
        }) as any,
        score: percentage,
        percentage,
        totalMarks: correct,
        totalPossibleMarks: total,
        correctCount: correct,
        completed: true,
        timeLimit: PRACTICE_SIZE * 60,
        mode: 'EXAM_TRACK',
        subjectKey,
        timeSpentSeconds: timeSpent,
        completedAt: new Date(),
      },
    });
    await this.recordLearning(userId, p.e, quiz.id, results);

    const [after, weak] = await Promise.all([
      this.prisma.topicMastery.findUnique({
        where: { userId_subjectKey_topic: { userId, subjectKey, topic } },
        select: { score: true, attempts: true },
      }),
      this.prisma.topicMastery.findMany({
        where: { userId, subjectKey, attempts: { gt: 0 }, score: { lt: 60 } },
        orderBy: { score: 'asc' },
        take: 3,
        select: { topic: true, score: true },
      }),
    ]);
    return {
      ...response,
      quizId: quiz.id,
      results,
      topicMastery: { topic, score: Math.round(after?.score ?? 0), attempts: after?.attempts ?? 0 },
      weakTopics: weak.map((w) => ({ topic: w.topic, score: Math.round(w.score) })),
    };
  }

  // ---------------------------------------------------------------- timed mock exams

  /** Weighted topic quotas: important topics get more questions, max ~3 per topic for small sets. */
  private quotas(syllabus: ResolvedSubject['syllabus'], n: number): Map<string, number> {
    const q = new Map<string, number>();
    const cap = Math.max(2, Math.ceil((n / Math.max(1, syllabus.length)) * 2.5));
    const totalW = syllabus.reduce((s, t) => s + t.weight, 0) || 1;
    let left = n;
    let guard = 0;
    while (left > 0 && guard++ < n * 20) {
      let x = Math.random() * totalW;
      const t = syllabus.find((s) => (x -= s.weight) <= 0) || syllabus[syllabus.length - 1];
      if ((q.get(t.topic) || 0) >= cap) continue;
      q.set(t.topic, (q.get(t.topic) || 0) + 1);
      left -= 1;
    }
    return q;
  }

  private async buildMockSubject(r: ResolvedSubject, n: number, seen: Set<string>): Promise<PickRef[]> {
    const quotas = this.quotas(r.syllabus, n);
    const fp = (q: PoolQuestion) => MasteryService.fingerprint(q.prompt);
    const unseenByTopic = (rows: PoolRow[]) => {
      const m = new Map<string, PickRef[]>();
      for (const row of rows) {
        row.questions.forEach((q, idx) => {
          if (seen.has(fp(q))) return;
          const arr = m.get(row.topic) || [];
          arr.push({ row, idx });
          m.set(row.topic, arr);
        });
      }
      return m;
    };
    let rows = await this.content.poolRows(r.contentExam, r.subject);
    let unseen = unseenByTopic(rows);

    // Topics that can't fill their quota with fresh questions: one or two AI calls fill several at once.
    const wants = [...quotas.entries()]
      .map(([topic, need]) => ({ topic, count: Math.min(5, Math.max(2, need - (unseen.get(topic)?.length || 0))), short: need - (unseen.get(topic)?.length || 0) }))
      .filter((w) => w.short > 0)
      .map(({ topic, count }) => ({ topic, count }));
    if (wants.length) {
      const batches: { topic: string; count: number }[][] = [];
      let cur: { topic: string; count: number }[] = [];
      let size = 0;
      for (const w of wants) {
        if (size + w.count > 20 && cur.length) {
          batches.push(cur);
          cur = [];
          size = 0;
        }
        cur.push(w);
        size += w.count;
      }
      if (cur.length) batches.push(cur);
      const results = await Promise.allSettled(
        batches.slice(0, 3).map((b) => this.content.generateMixedBatch(r.contentExam, r.subject, b)),
      );
      results.forEach((res) => {
        if (res.status === 'rejected') this.logger.warn(`mock generation failed (${r.subject}): ${res.reason?.message}`);
      });
      rows = await this.content.poolRows(r.contentExam, r.subject);
      unseen = unseenByTopic(rows);
    }

    const used = new Set<string>();
    const key = (p: PickRef) => `${p.row.id}:${p.idx}`;
    const picks: PickRef[] = [];
    const take = (list: PickRef[], k: number) => {
      for (const p of shuffle(list)) {
        if (k <= 0 || picks.length >= n) break;
        if (used.has(key(p))) continue;
        used.add(key(p));
        picks.push(p);
        k -= 1;
      }
      return k;
    };
    const all = rows.flatMap((row) => row.questions.map((_, idx) => ({ row, idx })));
    for (const [topic, need] of quotas) {
      const left = take(unseen.get(topic) || [], need);
      if (left > 0) take(all.filter((p) => p.row.topic === topic), left); // seen before is fine in a mock
    }
    // Still short: any other fresh question in the subject, then anything.
    if (picks.length < n) take([...unseen.values()].flat(), n - picks.length);
    if (picks.length < n) take(all, n - picks.length);
    return shuffle(picks);
  }

  async startMock(
    userId: string,
    dto: { examCode?: string; subjects?: string[]; questionsPerSubject?: number; minutes?: number },
  ) {
    const meta: ExamMeta = this.tracks.requireExam(dto.examCode);
    let subjects = Array.isArray(dto.subjects) ? dto.subjects.filter(Boolean) : [];
    if (!subjects.length) {
      const track = await this.prisma.examTrackEnrollment.findUnique({
        where: { userId_examCode: { userId, examCode: meta.code } },
        select: { subjects: true },
      });
      subjects = track?.subjects || [];
    }
    if (!subjects.length) throw new BadRequestException('Pick at least one subject for the mock exam.');
    if (subjects.length > Math.max(4, meta.maxSubjects)) throw new BadRequestException('Too many subjects for one mock exam.');
    const resolved: ResolvedSubject[] = [];
    for (const s of subjects) {
      const r = await this.tracks.resolveSubject(meta.code, s);
      if (!resolved.some((x) => x.subject === r.subject)) resolved.push(r);
    }
    const qps = Math.max(
      5,
      Math.min(60, Math.round(Number(dto.questionsPerSubject) || meta.mockQuestionsPerSubject), Math.floor(MAX_MOCK_QUESTIONS / resolved.length)),
    );
    const defaultMinutes = Math.max(5, Math.round((meta.mockMinutesPerSubject * qps * resolved.length) / meta.mockQuestionsPerSubject));
    const minutes = Math.max(5, Math.min(240, Math.round(Number(dto.minutes) || defaultMinutes)));

    const use = await this.premium.consume(userId, 'timed_exam');
    try {
      const seen = await this.seenPrints(userId, resolved.map((r) => r.subjectKey));
      const sets = await Promise.all(resolved.map((r) => this.buildMockSubject(r, qps, seen)));
      const thin = resolved.filter((_, i) => sets[i].length < MIN_MOCK_PER_SUBJECT).map((r) => r.subject);
      if (thin.length) {
        throw new ServiceUnavailableException(`Couldn't prepare enough ${thin.join(', ')} questions right now. Please try again.`);
      }
      const picks = sets.flat();
      const payload: SessionPayload = {
        v: 1,
        n: randomUUID(),
        u: userId,
        m: 'M',
        e: meta.code,
        ...this.encodeItems(picks),
        t: Date.now(),
        dur: minutes * 60,
      };
      let offset = 0;
      return {
        success: true,
        sessionToken: this.sign(payload),
        mode: 'TIMED_EXAM',
        examCode: meta.code,
        examName: meta.name,
        scoring: meta.scoring,
        durationSeconds: minutes * 60,
        startedAt: new Date(payload.t).toISOString(),
        endsAt: new Date(payload.t + minutes * 60_000).toISOString(),
        creditsSpent: use.creditsSpent,
        subjects: resolved.map((r, i) => {
          const s = { subject: r.subject, subjectKey: r.subjectKey, from: offset, count: sets[i].length };
          offset += sets[i].length;
          return s;
        }),
        questions: picks.map((p, i) =>
          this.publicQuestion(
            { rowId: p.row.id, subject: p.row.subject, topic: p.row.topic, difficulty: p.row.difficulty, q: p.row.questions[p.idx] },
            i,
            false,
          ),
        ),
      };
    } catch (err) {
      await this.premium.rollback(use.usageId);
      throw err;
    }
  }

  private mockScoring(meta: ExamMeta | undefined, results: ReturnType<ExamSessionsService['grade']>, order: string[]) {
    const subjects = order.map((subject) => {
      const rs = results.filter((r) => r.subject === subject);
      const correct = rs.filter((r) => r.correct).length;
      const pct = rs.length ? Math.round((correct / rs.length) * 100) : 0;
      return {
        subject,
        correct,
        total: rs.length,
        answered: rs.filter((r) => r.chosen !== null).length,
        percentage: pct,
        // JAMB: each subject is scaled to 100 (aggregate out of 400 for 4 subjects).
        score: pct,
        ...(meta?.scoring === 'WAEC' ? { grade: waecGrade(pct) } : {}),
      };
    });
    const correct = results.filter((r) => r.correct).length;
    const percentage = results.length ? Math.round((correct / results.length) * 100) : 0;
    const scoring =
      meta?.scoring === 'JAMB'
        ? { type: 'JAMB', total: subjects.reduce((s, x) => s + x.score, 0), max: subjects.length * 100 }
        : meta?.scoring === 'WAEC'
          ? { type: 'WAEC', total: percentage, max: 100 }
          : { type: 'PERCENT', total: percentage, max: 100 };
    return { subjects, correct, percentage, scoring: { ...scoring, label: `${scoring.total}/${scoring.max}` } };
  }

  async submitMock(userId: string, dto: { sessionToken?: string; answers?: unknown; flagged?: number[]; timeSpentSeconds?: number }) {
    const p = this.verify(dto.sessionToken, userId, 'M');
    const meta = this.tracks.requireExam(p.e);
    const previous = await this.findSubmitted(userId, p.n);
    if (previous) {
      const json = previous.questions as any;
      return { ...(json?.examTrack?.response || {}), results: this.resultsFromQuiz(json), quizId: previous.id, alreadySubmitted: true };
    }
    const items = await this.loadItems(p);
    const answers = this.normalizeAnswers(dto.answers, items.length);
    const results = this.grade(items, answers);
    const order = [...new Set(items.map((i) => i.subject))];
    const scored = this.mockScoring(meta, results, order);
    const duration = p.dur || 1800;
    const elapsed = Math.round((Date.now() - p.t) / 1000);
    const timeSpent = Math.max(0, Math.min(Number(dto.timeSpentSeconds) || elapsed, elapsed + 5, duration));
    // Allow a little slack for slow networks; later than that is marked late (still graded).
    const late = elapsed > duration + 180;
    const subjectKey = order.length === 1 ? subjectKeyOf({ examCode: p.e, subject: order[0] }) : null;
    const title = `${meta.name} mock exam${order.length === 1 ? `: ${order[0]}` : ''}`;
    const response = {
      success: true,
      mode: 'TIMED_EXAM',
      examCode: p.e,
      examName: meta.name,
      scoring: scored.scoring,
      correct: scored.correct,
      total: results.length,
      percentage: scored.percentage,
      subjects: scored.subjects.map((s) => ({ ...s, subjectKey: subjectKeyOf({ examCode: p.e, subject: s.subject }) })),
      topics: this.topicBreakdown(results),
      timeSpentSeconds: timeSpent,
      durationSeconds: duration,
      late,
    };
    const quiz = await this.prisma.quiz.create({
      data: {
        userId,
        title: title.slice(0, 180),
        courseCode: (order.length === 1 ? order[0] : meta.name).slice(0, 60),
        questions: this.quizJson(title, meta.name, duration, 'MEDIUM', results, {
          sessionId: p.n,
          examTrack: { examCode: p.e, mode: 'TIMED_EXAM', subjects: order, flagged: (dto.flagged || []).slice(0, 200), response },
        }) as any,
        score: scored.percentage,
        percentage: scored.percentage,
        totalMarks: scored.correct,
        totalPossibleMarks: results.length,
        correctCount: scored.correct,
        completed: true,
        timeLimit: duration,
        mode: 'TIMED_EXAM',
        subjectKey,
        timeSpentSeconds: timeSpent,
        completedAt: new Date(),
      },
    });
    await this.recordLearning(userId, p.e, quiz.id, results);
    return { ...response, quizId: quiz.id, results };
  }

  // ---------------------------------------------------------------- history

  async history(userId: string, examCode?: string, limit = 20) {
    const rows = await this.prisma.quiz.findMany({
      where: {
        userId,
        mode: { in: ['EXAM_TRACK', 'TIMED_EXAM'] },
        ...(examCode ? { questions: { path: ['examTrack', 'examCode'], equals: String(examCode).toUpperCase() } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(50, Math.max(1, Number(limit) || 20)),
      select: {
        id: true,
        title: true,
        mode: true,
        subjectKey: true,
        percentage: true,
        correctCount: true,
        totalPossibleMarks: true,
        timeSpentSeconds: true,
        completedAt: true,
        createdAt: true,
        questions: true,
      },
    });
    return {
      success: true,
      items: rows.map(({ questions, ...q }) => {
        const et = (questions as any)?.examTrack || {};
        return {
          ...q,
          examCode: et.examCode || null,
          subjects: et.subjects || [],
          topic: et.topic || null,
          scoring: et.response?.scoring || null,
        };
      }),
    };
  }
}
