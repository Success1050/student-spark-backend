import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { OpenAiService } from '../../ai/services/openai.service.js';
import { parseAiJson } from '../../games/solo-game-generators.js';
import { MasteryService, ReviewQuestionInput, cleanTopic, lagosDate, subjectKeyOf } from '../mastery.service.js';
import { PremiumStudyService } from '../premium-study.service.js';
import {
  DRILL_MIN,
  DRILL_SIZE,
  DrillQuestion,
  addDays,
  currentWeekStart,
  liveStreak,
  mondayOf,
  normalizeQuestion,
  questionList,
  splitSubjectKey,
  validateAiMcqs,
  weekRange,
} from './drill-utils.js';

type ReviewRow = Awaited<ReturnType<PrismaService['reviewItem']['findMany']>>[number];
type SessionRow = NonNullable<Awaited<ReturnType<PrismaService['drillSession']['findFirst']>>>;

const XP_PER_CORRECT = 10;
const XP_COMPLETE_BONUS = 10;

const shuffle = <T>(arr: T[]): T[] => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

/**
 * Daily Spark Drill (5 spaced-repetition questions a day, streaks) and "Fix it" weak-topic drills.
 * Both are premium study features: the daily allowance is free, then Spark Credits / personal plan.
 */
@Injectable()
export class DrillsService {
  private readonly logger = new Logger(DrillsService.name);
  /** Stops a double-tap from starting (and charging) two drills at once. */
  private readonly starting = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly mastery: MasteryService,
    private readonly premium: PremiumStudyService,
    private readonly openai: OpenAiService,
  ) {}

  /** Paid plans (or free-launch unlimited) get one forgiven missed day a week. */
  private async canFreeze(userId: string): Promise<boolean> {
    const t = await this.premium.tierOf(userId).catch(() => null);
    return Boolean(t && (t.unlimited || t.tier !== 'free'));
  }

  // ───────────────────────────── views ─────────────────────────────

  private async sessionView(session: SessionRow) {
    const rows = await this.prisma.reviewItem.findMany({
      where: { id: { in: session.itemIds }, userId: session.userId },
      select: { id: true, subjectKey: true, subject: true, topic: true, question: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const items = session.itemIds
      .map((id) => byId.get(id))
      .filter((r): r is NonNullable<typeof r> => Boolean(r))
      .map((r) => ({ id: r.id, subjectKey: r.subjectKey, subject: r.subject, topic: r.topic, question: r.question as unknown as DrillQuestion }));
    return {
      id: session.id,
      kind: session.kind as 'DAILY' | 'FIX_TOPIC',
      date: session.date,
      subjectKey: session.subjectKey,
      topic: session.topic,
      total: session.itemIds.length,
      answered: session.answered,
      correct: session.correct,
      completedAt: session.completedAt,
      items,
    };
  }

  private async featureAccess(userId: string, key: 'spark_drill' | 'topic_fix') {
    const access = await this.premium.getAccess(userId).catch(() => null);
    const f = access?.features.find((x) => x.key === key);
    return f
      ? {
          tier: access!.tier,
          unlimited: access!.unlimited,
          leftToday: f.leftToday,
          creditCost: f.creditCost,
          payWithCredits: f.payWithCredits,
          canUse: f.canUse,
          /** Starting is free (within the allowance or unlimited). */
          free: f.leftToday === null || f.leftToday > 0,
        }
      : null;
  }

  /** Today's drill if started, otherwise a preview (due count, streak, cost). */
  async today(userId: string) {
    const date = lagosDate();
    const [session, user, dueCount, access] = await Promise.all([
      this.prisma.drillSession.findFirst({ where: { userId, date, kind: 'DAILY' }, orderBy: { createdAt: 'desc' } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { drillStreak: true, longestDrillStreak: true, lastDrillDate: true, streakFreezeWeek: true } }),
      this.prisma.reviewItem.count({ where: { userId, dueAt: { lte: new Date() } } }),
      this.featureAccess(userId, 'spark_drill'),
    ]);
    return {
      success: true,
      date,
      session: session ? await this.sessionView(session) : null,
      doneToday: Boolean(session?.completedAt),
      dueCount,
      streak: liveStreak(user, date, await this.canFreeze(userId)),
      longestStreak: user?.longestDrillStreak ?? 0,
      access,
    };
  }

  async getSession(userId: string, sessionId: string) {
    const session = await this.prisma.drillSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) throw new NotFoundException('Drill not found');
    return { success: true, session: await this.sessionView(session) };
  }

  // ───────────────────────────── building ─────────────────────────────

  /** Add questions to the deck and return the deck rows for them (not already picked). */
  private async deckRowsFor(userId: string, inputs: ReviewQuestionInput[], exclude: string[], need: number): Promise<ReviewRow[]> {
    if (!inputs.length || need <= 0) return [];
    await this.mastery.addReviewItems(userId, inputs);
    const prints = inputs.map((i) => MasteryService.fingerprint(i.question.prompt));
    const rows = await this.prisma.reviewItem.findMany({
      where: { userId, fingerprint: { in: prints }, id: { notIn: exclude } },
      orderBy: [{ repetitions: 'asc' }, { dueAt: 'asc' }],
      take: need * 3,
    });
    // Fresh questions first, but keep a little variety.
    const fresh = shuffle(rows.filter((r) => r.repetitions === 0));
    const seen = shuffle(rows.filter((r) => r.repetitions > 0));
    return [...fresh, ...seen].slice(0, need);
  }

  /** Questions from the shared exam-topic pools (TopicContent kind QUESTIONS). */
  private async poolInputs(examCode: string, subject: string, topics: string[], perTopic = 4): Promise<ReviewQuestionInput[]> {
    if (!topics.length) return [];
    const contents = await this.prisma.topicContent.findMany({
      where: {
        examCode: { equals: examCode, mode: 'insensitive' },
        subject: { equals: subject, mode: 'insensitive' },
        topic: { in: topics, mode: 'insensitive' },
        kind: 'QUESTIONS',
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const out: ReviewQuestionInput[] = [];
    const perTopicCount = new Map<string, number>();
    for (const c of shuffle(contents)) {
      const t = c.topic.toLowerCase();
      for (const raw of shuffle(questionList(c.contentJson))) {
        if ((perTopicCount.get(t) || 0) >= perTopic) break;
        const q = normalizeQuestion(raw);
        if (!q) continue;
        perTopicCount.set(t, (perTopicCount.get(t) || 0) + 1);
        out.push({
          sourceType: 'EXAM_TRACK',
          sourceId: c.id,
          subjectKey: subjectKeyOf({ examCode: c.examCode, subject: c.subject }),
          subject: c.subject,
          topic: c.topic,
          question: q,
        });
      }
    }
    return out;
  }

  /** Weak or unpractised syllabus topics for the student's exam tracks, as pool questions. */
  private async examTrackInputs(userId: string, need: number): Promise<ReviewQuestionInput[]> {
    const tracks = await this.prisma.examTrackEnrollment.findMany({ where: { userId } });
    if (!tracks.length) return [];
    const mastery = await this.prisma.topicMastery.findMany({ where: { userId }, select: { subjectKey: true, topic: true, score: true, attempts: true } });
    const scoreOf = new Map(mastery.map((m) => [`${m.subjectKey}|${m.topic.toLowerCase()}`, m]));
    const out: ReviewQuestionInput[] = [];
    for (const t of tracks) {
      for (const subject of shuffle(t.subjects)) {
        if (out.length >= need * 2) return out;
        const key = subjectKeyOf({ examCode: t.examCode, subject });
        const syllabus = await this.prisma.syllabusTopic.findMany({
          where: { examCode: t.examCode, subject },
          orderBy: { orderIndex: 'asc' },
          select: { topic: true, weight: true },
        });
        const ranked = syllabus
          .map((s) => {
            const m = scoreOf.get(`${key}|${s.topic.toLowerCase()}`);
            return { topic: s.topic, score: m?.attempts ? m.score : -1, weight: s.weight };
          })
          .filter((s) => s.score < 60)
          // Weak practised topics first (lowest score), then unpractised by syllabus weight.
          .sort((a, b) => (a.score >= 0) === (b.score >= 0) ? (a.score >= 0 ? a.score - b.score : b.weight - a.weight) : a.score >= 0 ? -1 : 1);
        const topics = ranked.slice(0, 3).map((r) => r.topic);
        out.push(...(await this.poolInputs(t.examCode, subject, topics, 2)));
      }
    }
    return out;
  }

  /** Questions from the student's recent quizzes. */
  private async quizInputs(userId: string): Promise<ReviewQuestionInput[]> {
    const quizzes = await this.prisma.quiz.findMany({
      where: { userId, completed: true },
      orderBy: { completedAt: 'desc' },
      take: 5,
      select: { id: true, title: true, courseCode: true, subjectKey: true, questions: true },
    });
    const out: ReviewQuestionInput[] = [];
    for (const quiz of quizzes) {
      const course = String(quiz.courseCode || '').trim();
      const subjectKey = quiz.subjectKey || subjectKeyOf({ courseCode: course, subject: 'General' });
      const subject = quiz.subjectKey ? splitSubjectKey(quiz.subjectKey).subject : course && course.toLowerCase() !== 'general' ? course.toUpperCase() : 'General';
      for (const raw of shuffle(questionList(quiz.questions)).slice(0, 4)) {
        const q = normalizeQuestion(raw);
        if (!q) continue;
        out.push({
          sourceType: 'NOTE_QUIZ',
          sourceId: quiz.id,
          subjectKey,
          subject,
          topic: cleanTopic(raw?.topic || quiz.title),
          question: q,
        });
      }
    }
    return out;
  }

  private async buildDailyItems(userId: string): Promise<ReviewRow[]> {
    const picked: ReviewRow[] = [];
    const ids = () => picked.map((p) => p.id);
    const need = () => DRILL_SIZE - picked.length;
    // Top-ups skip questions answered in the last 12 hours.
    const rested = new Date(Date.now() - 12 * 60 * 60 * 1000);

    // 1. Due review items.
    picked.push(...(await this.mastery.dueItems(userId, { limit: DRILL_SIZE })));

    // 2. More from the weakest topics.
    if (need() > 0) {
      const weak = await this.prisma.topicMastery.findMany({
        where: { userId, attempts: { gt: 0 }, score: { lt: 70 } },
        orderBy: { score: 'asc' },
        take: 4,
        select: { subjectKey: true, topic: true },
      });
      if (weak.length) {
        const rows = await this.prisma.reviewItem.findMany({
          where: { userId, id: { notIn: ids() }, updatedAt: { lt: rested }, OR: weak.map((w) => ({ subjectKey: w.subjectKey, topic: w.topic })) },
          orderBy: { dueAt: 'asc' },
          take: need(),
        });
        picked.push(...rows);
      }
    }

    // 3. Exam-track pools for weak / unpractised syllabus topics.
    if (need() > 0) {
      const inputs = await this.examTrackInputs(userId, need());
      picked.push(...(await this.deckRowsFor(userId, inputs, ids(), need())));
    }

    // 4. Recent quiz questions.
    if (need() > 0) {
      const inputs = await this.quizInputs(userId);
      picked.push(...(await this.deckRowsFor(userId, inputs, ids(), need())));
    }

    // 5. Anything else in the deck (soonest due), so a student with a deck always gets 5.
    if (need() > 0) {
      const rows = await this.prisma.reviewItem.findMany({
        where: { userId, id: { notIn: ids() }, updatedAt: { lt: rested } },
        orderBy: { dueAt: 'asc' },
        take: need(),
      });
      picked.push(...rows);
    }
    return picked.slice(0, DRILL_SIZE);
  }

  /** Start today's drill (or return the one already started today: never charged twice). */
  async startToday(userId: string) {
    const date = lagosDate();
    const existing = await this.prisma.drillSession.findFirst({ where: { userId, date, kind: 'DAILY' }, orderBy: { createdAt: 'desc' } });
    if (existing) return { success: true, reused: true, creditsSpent: 0, session: await this.sessionView(existing) };

    const lockKey = `${userId}|daily`;
    if (this.starting.has(lockKey)) throw new BadRequestException({ code: 'DRILL_STARTING', message: 'Your drill is already being prepared…' });
    this.starting.add(lockKey);
    let usageId: string | null = null;
    try {
      const { usageId: uid, creditsSpent } = await this.premium.consume(userId, 'spark_drill');
      usageId = uid;
      const items = await this.buildDailyItems(userId);
      if (items.length < DRILL_MIN) {
        await this.premium.rollback(usageId);
        usageId = null;
        return {
          success: false,
          empty: true,
          creditsSpent: 0,
          session: null,
          message:
            'Your Spark Drill needs a few questions to work with. Take a quiz on one of your notes, practise an exam topic, or try a past question, then come back for your 5-minute drill.',
        };
      }
      const session = await this.prisma.drillSession.create({
        data: { userId, date, kind: 'DAILY', itemIds: Array.from(new Set(items.map((i) => i.id))) },
      });
      usageId = null;
      return { success: true, reused: false, creditsSpent, session: await this.sessionView(session) };
    } catch (err) {
      if (usageId) await this.premium.rollback(usageId);
      throw err;
    } finally {
      this.starting.delete(lockKey);
    }
  }

  // ───────────────────────────── Fix it ─────────────────────────────

  private async generateTopicMcqs(subjectKey: string, subject: string, topic: string, count: number, avoid: string[]): Promise<DrillQuestion[]> {
    const { prefix, isExam } = splitSubjectKey(subjectKey);
    const level = isExam
      ? `the Nigerian ${prefix} exam (${subject})`
      : prefix === 'COURSE'
        ? `the Nigerian university / polytechnic course ${subject}`
        : `${subject} for Nigerian secondary / tertiary students`;
    const avoidText = avoid.length
      ? `\nDo NOT repeat these questions the student already has:\n${avoid.slice(0, 12).map((a) => `- ${a.slice(0, 100)}`).join('\n')}`
      : '';
    const raw = await this.openai.chatCompletion({
      taskType: 'QUIZ',
      temperature: 0.6,
      maxTokens: 1400,
      systemPrompt:
        'You are an experienced Nigerian examiner. Write accurate, unambiguous multiple-choice questions at the right level. Reply with JSON only.',
      userPrompt: `Write ${count} multiple-choice practice questions on the topic "${topic}" for ${level}.
RULES
- Exactly 4 options each, only ONE correct. Options must be distinct and plausible.
- Test understanding of the topic (definitions, application, calculations where relevant), not trivia.
- "answerIndex" is the 0-based index of the correct option.
- "explanation": one or two short sentences saying why the answer is correct.
Reply ONLY with JSON: {"questions":[{"prompt":"...","options":["...","...","...","..."],"answerIndex":0,"explanation":"..."}]}${avoidText}`,
    });
    return validateAiMcqs(parseAiJson(raw)).slice(0, count);
  }

  /** "Fix it": 5 questions on one weak topic (deck → shared pool → AI top-up). */
  async startFix(userId: string, subjectKeyRaw: unknown, topicRaw: unknown) {
    const subjectKey = String(subjectKeyRaw || '').trim().slice(0, 160);
    const topic = cleanTopic(String(topicRaw || ''));
    if (!subjectKey || !topicRaw) throw new BadRequestException('Choose a subject and topic to fix.');
    const lockKey = `${userId}|fix`;
    if (this.starting.has(lockKey)) throw new BadRequestException({ code: 'DRILL_STARTING', message: 'Your drill is already being prepared…' });
    this.starting.add(lockKey);

    let usageId: string | null = null;
    try {
      const { usageId: uid, creditsSpent } = await this.premium.consume(userId, 'topic_fix');
      usageId = uid;
      const { prefix, subject: keySubject, isExam } = splitSubjectKey(subjectKey);
      const masteryRow = await this.prisma.topicMastery.findFirst({
        where: { userId, subjectKey, topic: { equals: topic, mode: 'insensitive' } },
        select: { subject: true, topic: true },
      });
      const subject = masteryRow?.subject || keySubject;
      const topicName = masteryRow?.topic || topic;

      const picked: ReviewRow[] = [];
      const ids = () => picked.map((p) => p.id);
      const need = () => DRILL_SIZE - picked.length;

      // 1. The student's own deck: due first, then ones they got wrong, then the rest.
      const deck = await this.prisma.reviewItem.findMany({
        where: { userId, subjectKey, topic: { equals: topicName, mode: 'insensitive' } },
        orderBy: [{ dueAt: 'asc' }],
        take: 30,
      });
      const now = Date.now();
      const rank = (r: ReviewRow) => (r.dueAt.getTime() <= now ? 0 : r.lastResult === false ? 1 : 2);
      picked.push(...[...deck].sort((a, b) => rank(a) - rank(b)).slice(0, DRILL_SIZE));

      // 2. Shared exam-topic pool.
      if (need() > 0 && isExam) {
        const inputs = await this.poolInputs(prefix, keySubject, [topicName], 8);
        picked.push(...(await this.deckRowsFor(userId, inputs, ids(), need())));
      }

      // 3. AI top-up.
      if (need() > 0) {
        try {
          const count = Math.max(3, need());
          const avoid = deck.map((d) => String((d.question as any)?.prompt || '')).filter(Boolean);
          const generated = await this.generateTopicMcqs(subjectKey, subject, topicName, count, avoid);
          if (generated.length) {
            if (isExam) {
              await this.prisma.topicContent
                .create({
                  data: {
                    examCode: prefix,
                    subject: keySubject,
                    topic: topicName,
                    kind: 'QUESTIONS',
                    difficulty: 'MEDIUM',
                    contentJson: {
                      source: 'AI_FIX_DRILL',
                      questions: generated.map((q) => ({
                        type: 'MCQ',
                        question: q.prompt,
                        prompt: q.prompt,
                        options: q.options,
                        answerIndex: q.answerIndex,
                        correctAnswer: q.options?.[q.answerIndex ?? 0],
                        explanation: q.explanation,
                      })),
                    } as any,
                  },
                })
                .catch((e: any) => this.logger.warn(`topic pool save failed: ${e?.message}`));
            }
            const inputs: ReviewQuestionInput[] = generated.map((q) => ({
              sourceType: 'DRILL',
              subjectKey,
              subject,
              topic: topicName,
              question: q as ReviewQuestionInput['question'],
            }));
            picked.push(...(await this.deckRowsFor(userId, inputs, ids(), need())));
          }
        } catch (err: any) {
          this.logger.warn(`fix-it AI generation failed: ${err?.message}`);
        }
      }

      if (picked.length < DRILL_MIN) {
        await this.premium.rollback(usageId);
        usageId = null;
        throw new ServiceUnavailableException({
          code: 'DRILL_UNAVAILABLE',
          message: `We couldn't prepare questions on "${topicName}" right now. You weren't charged. Please try again in a moment.`,
        });
      }
      const session = await this.prisma.drillSession.create({
        data: { userId, date: lagosDate(), kind: 'FIX_TOPIC', subjectKey, topic: topicName, itemIds: Array.from(new Set(picked.slice(0, DRILL_SIZE).map((p) => p.id))) },
      });
      usageId = null;
      return { success: true, creditsSpent, session: await this.sessionView(session) };
    } catch (err) {
      if (usageId) await this.premium.rollback(usageId);
      throw err;
    } finally {
      this.starting.delete(lockKey);
    }
  }

  // ───────────────────────────── answering ─────────────────────────────

  async answer(userId: string, sessionId: string, body: { itemId?: unknown; correct?: unknown; quality?: unknown }) {
    const itemId = String(body?.itemId || '');
    if (!itemId || typeof body?.correct !== 'boolean') throw new BadRequestException('itemId and correct (true/false) are required.');
    const correct = body.correct;
    const quality = typeof body.quality === 'number' && Number.isFinite(body.quality) ? body.quality : undefined;

    const session = await this.prisma.drillSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) throw new NotFoundException('Drill not found');
    const idx = session.itemIds.indexOf(itemId);
    if (idx < 0) throw new BadRequestException('That question is not part of this drill.');
    const total = session.itemIds.length;

    const state = (s: SessionRow, extra: Record<string, unknown> = {}) => ({
      success: true,
      sessionId: s.id,
      answered: s.answered,
      correct: s.correct,
      total,
      completed: Boolean(s.completedAt),
      ...extra,
    });

    // Already answered (retry / double tap): no double counting.
    if (idx < session.answered || session.completedAt) return state(session, { alreadyAnswered: true });
    if (idx !== session.answered) throw new BadRequestException('Please answer the questions in order.');

    // Claim this answer atomically before touching SM-2.
    const claimed = await this.prisma.drillSession.updateMany({
      where: { id: session.id, answered: idx },
      data: { answered: { increment: 1 }, ...(correct ? { correct: { increment: 1 } } : {}) },
    });
    const fresh = await this.prisma.drillSession.findUniqueOrThrow({ where: { id: session.id } });
    if (claimed.count === 0) return state(fresh, { alreadyAnswered: true });

    await this.mastery.answerReview(userId, itemId, correct, quality).catch((e: any) => this.logger.warn(`answerReview failed: ${e?.message}`));

    if (fresh.answered < total) return state(fresh);
    return { ...state(fresh), ...(await this.complete(userId, fresh)) };
  }

  /** All questions answered: mark complete, award XP, update the daily streak. */
  private async complete(userId: string, session: SessionRow) {
    const done = await this.prisma.drillSession.updateMany({
      where: { id: session.id, completedAt: null },
      data: { completedAt: new Date() },
    });
    const total = session.itemIds.length;
    const xp = session.correct * XP_PER_CORRECT + XP_COMPLETE_BONUS;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { drillStreak: true, longestDrillStreak: true, lastDrillDate: true, streakFreezeWeek: true },
    });
    let streak = liveStreak(user ?? null);
    let longest = user?.longestDrillStreak ?? 0;
    let streakExtended = false;
    let isNewBest = false;
    let freezeUsed = false;

    if (done.count > 0) {
      const data: Record<string, unknown> = { xpPoints: { increment: xp } };
      if (session.kind === 'DAILY' && user) {
        const last = user.lastDrillDate;
        if (!last || last < session.date) {
          if (last === addDays(session.date, -1)) {
            streak = user.drillStreak + 1;
          } else {
            streak = 1;
            // Streak protection (personal paid plans): exactly one missed Lagos day, one freeze a week.
            const freezeWeek = mondayOf(session.date);
            if (last === addDays(session.date, -2) && user.drillStreak > 0 && user.streakFreezeWeek !== freezeWeek) {
              const tier = await this.premium.tierOf(userId).catch(() => null);
              if (tier && (tier.tier !== 'free' || tier.unlimited)) {
                streak = user.drillStreak + 1;
                freezeUsed = true;
                data.streakFreezeWeek = freezeWeek;
              }
            }
          }
          streakExtended = true;
          if (streak > longest) {
            longest = streak;
            isNewBest = streak > 1;
          }
          Object.assign(data, { drillStreak: streak, longestDrillStreak: longest, lastDrillDate: session.date });
        }
      }
      await this.prisma.user.update({ where: { id: userId }, data }).catch((e: any) => this.logger.warn(`streak update failed: ${e?.message}`));
    }

    const accuracy = total ? Math.round((session.correct / total) * 100) : 0;
    return {
      completed: true,
      summary: {
        kind: session.kind,
        correct: session.correct,
        total,
        accuracy,
        xp,
        streak,
        longestStreak: longest,
        streakExtended,
        isNewBest,
        freezeUsed,
        topic: session.topic,
        message: freezeUsed
          ? `Streak saved! 🧊 Your plan's weekly streak freeze covered the day you missed. ${streak}-day streak.`
          : accuracy === 100
            ? 'Perfect drill! 🔥'
            : accuracy >= 60
              ? 'Nice work, keep the streak alive!'
              : "Good effort. These questions will come back soon so you can nail them.",
      },
    };
  }

  // ───────────────────────────── progress ─────────────────────────────

  /** Readiness + streak + last 8 weeks of accuracy + this week's study minutes + topic lists. */
  async progress(userId: string) {
    const thisWeek = currentWeekStart();
    const weeks = Array.from({ length: 8 }, (_, i) => addDays(thisWeek, -7 * (7 - i)));
    const from = weekRange(weeks[0]).start;
    const { start: weekStartAt } = weekRange(thisWeek);

    const [readiness, user, quizzes, drills, tasks, mastery] = await Promise.all([
      this.mastery.readiness(userId),
      this.prisma.user.findUnique({ where: { id: userId }, select: { drillStreak: true, longestDrillStreak: true, lastDrillDate: true, streakFreezeWeek: true } }),
      this.prisma.quiz.findMany({
        where: { userId, completed: true, completedAt: { gte: from } },
        select: { completedAt: true, percentage: true, timeSpentSeconds: true },
      }),
      this.prisma.drillSession.findMany({
        where: { userId, createdAt: { gte: from }, answered: { gt: 0 } },
        select: { createdAt: true, answered: true, correct: true, completedAt: true },
      }),
      this.prisma.studyTask.findMany({
        where: { userId, completed: true, completedAt: { gte: weekStartAt } },
        select: { durationMinutes: true },
      }),
      this.prisma.topicMastery.findMany({
        where: { userId },
        orderBy: { score: 'asc' },
        select: { subjectKey: true, subject: true, topic: true, score: true, attempts: true, lastPracticedAt: true },
      }),
    ]);

    const weekOf = (d: Date) => weeks.findIndex((w, i) => d >= weekRange(w).start && (i === weeks.length - 1 || d < weekRange(weeks[i + 1]).start));
    const trend = weeks.map((w) => ({ weekStart: w, quizzes: 0, quizAvg: null as number | null, drills: 0, drillAccuracy: null as number | null, accuracy: null as number | null }));
    const quizSum = new Array(8).fill(0);
    const drillAns = new Array(8).fill(0);
    const drillCor = new Array(8).fill(0);
    for (const q of quizzes) {
      const i = q.completedAt ? weekOf(q.completedAt) : -1;
      if (i < 0) continue;
      trend[i].quizzes += 1;
      quizSum[i] += q.percentage || 0;
    }
    for (const d of drills) {
      const i = weekOf(d.createdAt);
      if (i < 0) continue;
      if (d.completedAt) trend[i].drills += 1;
      drillAns[i] += d.answered;
      drillCor[i] += d.correct;
    }
    trend.forEach((t, i) => {
      t.quizAvg = t.quizzes ? Math.round(quizSum[i] / t.quizzes) : null;
      t.drillAccuracy = drillAns[i] ? Math.round((drillCor[i] / drillAns[i]) * 100) : null;
      const parts = [t.quizAvg, t.drillAccuracy].filter((v): v is number => v !== null);
      t.accuracy = parts.length ? Math.round(parts.reduce((s, v) => s + v, 0) / parts.length) : null;
    });

    const quizMin = quizzes.filter((q) => q.completedAt && q.completedAt >= weekStartAt).reduce((s, q) => s + (q.timeSpentSeconds || 0) / 60, 0);
    const drillMin = drills.filter((d) => d.createdAt >= weekStartAt).reduce((s, d) => s + d.answered, 0); // ~1 min a question
    const taskMin = tasks.reduce((s, t) => s + (t.durationMinutes || 0), 0);

    // Topic lists per subject (exam subjects also list unpractised syllabus topics).
    const topics: Record<string, { topic: string; score: number; attempts: number; practised: boolean; lastPracticedAt: Date | null }[]> = {};
    for (const m of mastery) {
      (topics[m.subjectKey] ||= []).push({ topic: m.topic, score: Math.round(m.score), attempts: m.attempts, practised: m.attempts > 0, lastPracticedAt: m.lastPracticedAt });
    }
    for (const s of readiness.subjects) {
      if (!s.examCode) continue;
      const syllabus = await this.prisma.syllabusTopic.findMany({
        where: { examCode: s.examCode, subject: splitSubjectKey(s.subjectKey).subject },
        orderBy: { orderIndex: 'asc' },
        select: { topic: true },
        take: 80,
      });
      const list = (topics[s.subjectKey] ||= []);
      const have = new Set(list.map((t) => t.topic.toLowerCase()));
      for (const t of syllabus) if (!have.has(t.topic.toLowerCase())) list.push({ topic: t.topic, score: 0, attempts: 0, practised: false, lastPracticedAt: null });
    }

    // Focus-timer minutes this Lagos week count as study time too.
    const focusAgg = await this.prisma.focusSession
      .aggregate({ where: { userId, startedAt: { gte: new Date(`${thisWeek}T00:00:00+01:00`) }, status: { not: 'RUNNING' } }, _sum: { focusedSeconds: true } })
      .catch(() => null);
    const focusMin = (focusAgg?._sum.focusedSeconds || 0) / 60;
    return {
      success: true,
      subjects: readiness.subjects,
      dueReviewCount: readiness.dueReviewCount,
      topics,
      streak: liveStreak(user, lagosDate(), await this.canFreeze(userId)),
      longestStreak: user?.longestDrillStreak ?? 0,
      lastDrillDate: user?.lastDrillDate ?? null,
      doneToday: user?.lastDrillDate === lagosDate(),
      trend,
      thisWeek: {
        weekStart: thisWeek,
        studyMinutes: Math.round(taskMin + quizMin + drillMin + focusMin),
        breakdown: { tasks: Math.round(taskMin), quizzes: Math.round(quizMin), drills: Math.round(drillMin), focus: Math.round(focusMin) },
      },
    };
  }
}
