import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';

/** Lagos (UTC+1) calendar day YYYY-MM-DD. */
export function lagosDate(d = new Date()): string {
  return new Date(d.getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Mastery bucket for a subject. Exam tracks: "JAMB:Biology". Notes / courses: "COURSE:BIO101".
 * Otherwise "SUBJECT:Chemistry".
 */
export function subjectKeyOf(input: { examCode?: string | null; subject?: string | null; courseCode?: string | null }): string {
  const clean = (v?: string | null) => String(v || '').trim().replace(/\s+/g, ' ');
  const exam = clean(input.examCode).toUpperCase();
  const subject = clean(input.subject);
  const course = clean(input.courseCode).toUpperCase();
  if (exam && subject) return `${exam}:${subject}`;
  if (course && course !== 'GENERAL') return `COURSE:${course}`;
  return `SUBJECT:${subject || 'General'}`;
}

export function cleanTopic(topic?: string | null): string {
  const t = String(topic || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  return t || 'General';
}

export interface MasteryAttempt {
  subjectKey: string;
  subject: string;
  topic: string;
  correct: boolean;
}

export interface ReviewQuestionInput {
  sourceType: 'NOTE_QUIZ' | 'EXAM_TRACK' | 'PAST_QUESTION' | 'FLASHCARD' | 'DRILL';
  sourceId?: string | null;
  subjectKey: string;
  subject: string;
  topic: string;
  /** { type: 'MCQ'|'TRUE_FALSE'|'FLASHCARD'|'FILL', prompt, options?, answerIndex?, answer?, explanation? } */
  question: {
    type: 'MCQ' | 'TRUE_FALSE' | 'FLASHCARD' | 'FILL';
    prompt: string;
    options?: string[];
    answerIndex?: number;
    answer?: string;
    explanation?: string;
  };
  /** Answered wrong just now: due sooner. */
  wrong?: boolean;
}

/** New score after one attempt: recent answers matter most (exponential moving average). */
const nextScore = (prev: number, attempts: number, correct: boolean) => {
  const target = correct ? 100 : 0;
  const alpha = attempts === 0 ? 1 : attempts < 3 ? 0.5 : 0.3;
  return Math.round((prev * (1 - alpha) + target * alpha) * 10) / 10;
};

/**
 * Shared learning engine:
 * - TopicMastery: how well a student knows each topic (feeds the Exam Readiness score & weak topics)
 * - ReviewItem: spaced repetition (SM-2) used by the daily Spark Drill
 */
@Injectable()
export class MasteryService {
  private readonly logger = new Logger(MasteryService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Record answers from quizzes, drills, exam practice, past questions. Safe to call fire-and-forget. */
  async record(userId: string, attempts: MasteryAttempt[]) {
    if (!userId || !attempts?.length) return;
    // Group by subjectKey + topic so several answers on one topic are one update.
    const groups = new Map<string, { a: MasteryAttempt; results: boolean[] }>();
    for (const a of attempts.slice(0, 200)) {
      const topic = cleanTopic(a.topic);
      const k = `${a.subjectKey}|${topic}`;
      const g = groups.get(k) || { a: { ...a, topic }, results: [] };
      g.results.push(Boolean(a.correct));
      groups.set(k, g);
    }
    for (const { a, results } of groups.values()) {
      try {
        const existing = await this.prisma.topicMastery.findUnique({
          where: { userId_subjectKey_topic: { userId, subjectKey: a.subjectKey, topic: a.topic } },
        });
        let score = existing?.score ?? 0;
        let n = existing?.attempts ?? 0;
        for (const r of results) {
          score = nextScore(score, n, r);
          n += 1;
        }
        const correctAdd = results.filter(Boolean).length;
        await this.prisma.topicMastery.upsert({
          where: { userId_subjectKey_topic: { userId, subjectKey: a.subjectKey, topic: a.topic } },
          update: { attempts: n, correct: { increment: correctAdd }, score, lastPracticedAt: new Date(), subject: a.subject.slice(0, 120) },
          create: {
            userId,
            subjectKey: a.subjectKey,
            subject: a.subject.slice(0, 120),
            topic: a.topic,
            attempts: n,
            correct: correctAdd,
            score,
          },
        });
      } catch (err: any) {
        this.logger.warn(`mastery update failed: ${err?.message}`);
      }
    }
  }

  static fingerprint(prompt: string) {
    return createHash('sha1').update(String(prompt || '').toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex');
  }

  /** Add questions to the student's spaced-repetition deck (duplicates are ignored). */
  async addReviewItems(userId: string, items: ReviewQuestionInput[]) {
    if (!userId || !items?.length) return 0;
    const now = Date.now();
    const data = items
      .filter((i) => i?.question?.prompt)
      .slice(0, 100)
      .map((i) => ({
        userId,
        sourceType: i.sourceType,
        sourceId: i.sourceId || null,
        subjectKey: i.subjectKey,
        subject: String(i.subject || 'General').slice(0, 120),
        topic: cleanTopic(i.topic),
        fingerprint: MasteryService.fingerprint(i.question.prompt),
        question: i.question as any,
        // Wrong answers come back tomorrow; new ones in 2 days.
        dueAt: new Date(now + (i.wrong ? 1 : 2) * 86_400_000),
      }));
    if (!data.length) return 0;
    const res = await this.prisma.reviewItem.createMany({ data, skipDuplicates: true }).catch(() => ({ count: 0 }));
    // A question answered wrong again should come back soon even if it already existed.
    const wrongPrints = data.filter((_, idx) => items[idx]?.wrong).map((d) => d.fingerprint);
    if (wrongPrints.length) {
      await this.prisma.reviewItem
        .updateMany({
          where: { userId, fingerprint: { in: wrongPrints } },
          data: { dueAt: new Date(now + 86_400_000), intervalDays: 1, repetitions: 0 },
        })
        .catch(() => undefined);
    }
    return res.count;
  }

  /** SM-2 update after the student answers a review item. Also updates topic mastery. */
  async answerReview(userId: string, itemId: string, correct: boolean, quality?: number) {
    const item = await this.prisma.reviewItem.findFirst({ where: { id: itemId, userId } });
    if (!item) return null;
    const q = typeof quality === 'number' ? Math.max(0, Math.min(5, Math.round(quality))) : correct ? 4 : 1;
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
    const updated = await this.prisma.reviewItem.update({
      where: { id: item.id },
      data: {
        ease: Math.round(ease * 100) / 100,
        intervalDays,
        repetitions,
        lapses,
        lastResult: correct,
        dueAt: new Date(Date.now() + intervalDays * 86_400_000),
      },
    });
    await this.record(userId, [{ subjectKey: item.subjectKey, subject: item.subject, topic: item.topic, correct }]);
    return updated;
  }

  /** Review items due now (oldest first), optionally for one topic. */
  async dueItems(userId: string, opts: { limit?: number; subjectKey?: string; topic?: string } = {}) {
    return this.prisma.reviewItem.findMany({
      where: {
        userId,
        dueAt: { lte: new Date() },
        ...(opts.subjectKey ? { subjectKey: opts.subjectKey } : {}),
        ...(opts.topic ? { topic: opts.topic } : {}),
      },
      orderBy: [{ dueAt: 'asc' }],
      take: Math.min(50, opts.limit || 5),
    });
  }

  /**
   * Exam Readiness per subject. For exam tracks, unpractised syllabus topics count as 0 (weighted by
   * syllabus weight), so the score means "how much of the exam you're ready for", not just practised topics.
   */
  async readiness(userId: string) {
    const [mastery, tracks] = await Promise.all([
      this.prisma.topicMastery.findMany({ where: { userId }, orderBy: { score: 'asc' } }),
      this.prisma.examTrackEnrollment.findMany({ where: { userId } }),
    ]);
    const bySubject = new Map<string, typeof mastery>();
    for (const m of mastery) {
      const list = bySubject.get(m.subjectKey) || [];
      list.push(m);
      bySubject.set(m.subjectKey, list);
    }
    // Make sure enrolled exam subjects show up even before any practice.
    for (const t of tracks) {
      for (const subj of t.subjects) {
        const key = subjectKeyOf({ examCode: t.examCode, subject: subj });
        if (!bySubject.has(key)) bySubject.set(key, []);
      }
    }
    const subjects = [];
    for (const [subjectKey, list] of bySubject.entries()) {
      const [examCode, subjectName] = subjectKey.includes(':') ? subjectKey.split(/:(.+)/) : ['SUBJECT', subjectKey];
      const isExam = !['COURSE', 'SUBJECT'].includes(examCode);
      let readinessPct: number;
      let syllabusTopics = 0;
      if (isExam) {
        const syllabus = await this.prisma.syllabusTopic.findMany({
          where: { examCode, subject: subjectName },
          select: { topic: true, weight: true },
        });
        syllabusTopics = syllabus.length;
        if (syllabus.length) {
          const scoreOf = new Map(list.map((m) => [m.topic.toLowerCase(), m.score]));
          const totalW = syllabus.reduce((s, t) => s + t.weight, 0) || 1;
          readinessPct = syllabus.reduce((s, t) => s + (scoreOf.get(t.topic.toLowerCase()) || 0) * t.weight, 0) / totalW;
        } else {
          readinessPct = list.length ? list.reduce((s, m) => s + m.score, 0) / list.length : 0;
        }
      } else {
        readinessPct = list.length ? list.reduce((s, m) => s + m.score, 0) / list.length : 0;
      }
      const practised = list.filter((m) => m.attempts > 0);
      subjects.push({
        subjectKey,
        examCode: isExam ? examCode : null,
        subject: list[0]?.subject || subjectName,
        readiness: Math.round(readinessPct),
        topicsPractised: practised.length,
        syllabusTopics,
        weakest: practised
          .filter((m) => m.score < 70)
          .slice(0, 3)
          .map((m) => ({ topic: m.topic, score: Math.round(m.score), attempts: m.attempts })),
        strongest: [...practised]
          .sort((a, b) => b.score - a.score)
          .slice(0, 3)
          .map((m) => ({ topic: m.topic, score: Math.round(m.score) })),
        lastPracticedAt: practised.reduce<Date | null>((d, m) => (!d || m.lastPracticedAt > d ? m.lastPracticedAt : d), null),
      });
    }
    subjects.sort((a, b) => (b.lastPracticedAt?.getTime() || 0) - (a.lastPracticedAt?.getTime() || 0));
    const dueCount = await this.prisma.reviewItem.count({ where: { userId, dueAt: { lte: new Date() } } });
    return { success: true, subjects, dueReviewCount: dueCount };
  }
}
