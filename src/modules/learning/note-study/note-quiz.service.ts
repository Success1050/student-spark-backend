import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { PremiumStudyService } from '../premium-study.service.js';
import { MasteryService, subjectKeyOf } from '../mastery.service.js';
import { NoteViewer, isSuperAdmin, noteTopics } from './note-access.js';
import {
  NoteQuizPayload,
  NoteQuizQuestion,
  formatQuizRow,
  gradeQuiz,
  questionType,
} from './quiz-grading.js';

export interface QuizSubmitBody {
  percentage?: number;
  totalMarks?: number;
  totalPossibleMarks?: number;
  correctCount?: number;
  /** Newer apps: the student's answer per question index (option text, "True"/"False" or typed text). */
  answers?: (string | null)[];
  timeSpentSeconds?: number;
}

/** Extra seconds allowed on timed exams for network lag. */
const TIMED_GRACE_SECONDS = 45;

type QuizRow = NonNullable<Awaited<ReturnType<PrismaService['quiz']['findUnique']>>>;

@Injectable()
export class NoteQuizService {
  private readonly logger = new Logger(NoteQuizService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly premium: PremiumStudyService,
    private readonly mastery: MasteryService,
  ) {}

  /** Note quizzes only: exam-track practice / mocks (mode EXAM_TRACK, or TIMED_EXAM with no note/source) are not ours. */
  static isNoteQuiz(q: { mode: string | null; noteId: string | null; sourceQuizId: string | null }) {
    if (q.mode === 'EXAM_TRACK') return false;
    if (q.mode === 'TIMED_EXAM' && !q.noteId && !q.sourceQuizId) return false;
    return true;
  }

  private async ownQuiz(quizId: string, viewer: NoteViewer) {
    const quiz = await this.prisma.quiz.findUnique({ where: { id: String(quizId || '') } });
    if (!quiz || (quiz.userId !== viewer.id && !isSuperAdmin(viewer))) throw new NotFoundException('Quiz not found');
    if (!NoteQuizService.isNoteQuiz(quiz)) throw new BadRequestException('This is an exam-track session. Open it from Exam tracks.');
    return quiz;
  }

  private payloadOf(quiz: { questions: unknown }): NoteQuizPayload {
    const p = quiz.questions;
    return p && typeof p === 'object' && !Array.isArray(p) ? (p as NoteQuizPayload) : { questions: [] };
  }

  private baseTitle(title: string) {
    return String(title || 'Quiz').replace(/\s+·\s+(Mistakes|Timed exam)$/i, '');
  }

  private async subjectOf(quiz: Pick<QuizRow, 'courseCode' | 'noteId' | 'title'>) {
    let subject = quiz.courseCode && quiz.courseCode !== 'General' ? quiz.courseCode : '';
    let firstTopic = '';
    if (quiz.noteId) {
      const note = await this.prisma.note
        .findUnique({ where: { id: quiz.noteId }, select: { title: true, listsOfTopic: true } })
        .catch(() => null);
      if (note) {
        if (!subject) subject = note.title;
        firstTopic = noteTopics(note.listsOfTopic)[0]?.topic || '';
      }
    }
    if (!subject) subject = this.baseTitle(quiz.title).replace(/\s+Quiz$/i, '') || 'General';
    return { subject, subjectKey: subjectKeyOf({ courseCode: quiz.courseCode, subject }), firstTopic };
  }

  /**
   * Score submission (PATCH /quizzes/:id/score). Old apps send only the totals; newer apps also
   * send `answers` so the server grades, stores the attempt (for Retry my mistakes), and feeds
   * topic mastery + the review deck.
   */
  async submit(quizId: string, viewer: NoteViewer, body: QuizSubmitBody) {
    const quiz = await this.prisma.quiz.findUnique({ where: { id: String(quizId) } });
    if (!quiz) throw new NotFoundException('Quiz not found');
    if (!viewer.id || (quiz.userId !== viewer.id && !isSuperAdmin(viewer))) {
      throw new ForbiddenException('You can only submit your own quiz');
    }

    const payload = this.payloadOf(quiz);
    const questions = (Array.isArray(payload.questions) ? payload.questions : []) as NoteQuizQuestion[];
    const now = new Date();
    const hasAnswers = Array.isArray(body?.answers) && questions.length > 0;

    // Timed exams: one submission, and the clock is checked on the server.
    let timeSpent = Number.isFinite(Number(body?.timeSpentSeconds)) ? Math.max(0, Math.round(Number(body.timeSpentSeconds))) : null;
    let late = false;
    if (quiz.mode === 'TIMED_EXAM') {
      if (quiz.completed) return { ...formatQuizRow(quiz), alreadySubmitted: true };
      const startedAt = payload.attempt?.startedAt ? new Date(payload.attempt.startedAt) : quiz.createdAt;
      const elapsed = Math.max(0, Math.round((now.getTime() - startedAt.getTime()) / 1000));
      timeSpent = timeSpent === null ? elapsed : Math.min(timeSpent, elapsed + 5);
      late = elapsed > quiz.timeLimit + TIMED_GRACE_SECONDS;
    }

    let totals = {
      percentage: Number(body?.percentage) || 0,
      totalMarks: Number(body?.totalMarks) || 0,
      totalPossibleMarks: Number(body?.totalPossibleMarks) || 10,
      correctCount: Number(body?.correctCount) || 0,
    };
    let nextPayload: NoteQuizPayload | null = null;
    let results: boolean[] | null = null;
    if (hasAnswers) {
      const answers = questions.map((_, i) => {
        const a = body.answers![i];
        return a === null || a === undefined ? null : String(a).slice(0, 500);
      });
      const graded = gradeQuiz(questions, answers);
      results = graded.results;
      totals = {
        percentage: graded.percentage,
        totalMarks: graded.totalMarks,
        totalPossibleMarks: graded.totalPossibleMarks,
        correctCount: graded.correctCount,
      };
      nextPayload = {
        ...payload,
        attempt: {
          ...(payload.attempt?.startedAt ? { startedAt: payload.attempt.startedAt } : {}),
          answers,
          results,
          submittedAt: now.toISOString(),
          timeSpentSeconds: timeSpent,
          ...(late ? { late: true } : {}),
        },
      };
    }

    const { subject, subjectKey, firstTopic } = await this.subjectOf(quiz);
    const updated = await this.prisma.quiz.update({
      where: { id: quiz.id },
      data: {
        percentage: totals.percentage,
        score: totals.percentage,
        totalMarks: totals.totalMarks,
        totalPossibleMarks: totals.totalPossibleMarks,
        correctCount: totals.correctCount,
        completed: true,
        completedAt: now,
        subjectKey,
        ...(timeSpent !== null ? { timeSpentSeconds: timeSpent } : {}),
        ...(nextPayload ? { questions: nextPayload as any } : {}),
      },
    });

    if (results) {
      void this.recordMastery(quiz.userId, quiz.id, questions, results, { subject, subjectKey, firstTopic, title: quiz.title }).catch(
        (err) => this.logger.warn(`mastery hook failed: ${err?.message}`),
      );
    }

    return {
      ...formatQuizRow(updated),
      ...(results ? { results } : {}),
      ...(quiz.mode === 'TIMED_EXAM' ? { timedCheck: { allowedSeconds: quiz.timeLimit, timeSpentSeconds: timeSpent, late } } : {}),
    };
  }

  private async recordMastery(
    userId: string,
    quizId: string,
    questions: NoteQuizQuestion[],
    results: boolean[],
    ctx: { subject: string; subjectKey: string; firstTopic: string; title: string },
  ) {
    const topicOf = (q: NoteQuizQuestion) => String(q.topic || '').trim() || ctx.firstTopic || this.baseTitle(ctx.title);
    await this.mastery.record(
      userId,
      questions.map((q, i) => ({ subjectKey: ctx.subjectKey, subject: ctx.subject, topic: topicOf(q), correct: Boolean(results[i]) })),
    );
    await this.mastery.addReviewItems(
      userId,
      questions
        .filter((q) => q?.question)
        .map((q) => {
          const i = questions.indexOf(q);
          const type = questionType(q);
          const answerIndex = type === 'FILL' ? undefined : (q.options || []).indexOf(q.correct_answer);
          return {
            sourceType: 'NOTE_QUIZ' as const,
            sourceId: quizId,
            subjectKey: ctx.subjectKey,
            subject: ctx.subject,
            topic: topicOf(q),
            question: {
              type,
              prompt: q.question,
              ...(type === 'FILL' ? {} : { options: q.options }),
              ...(answerIndex !== undefined && answerIndex >= 0 ? { answerIndex } : {}),
              answer: q.correct_answer,
              explanation: q.explanation,
            },
            wrong: !results[i],
          };
        }),
    );
  }

  /** New quiz built from another one (retry / timed copy). */
  private async createDerived(
    source: QuizRow,
    opts: { mode: 'RETRY_MISTAKES' | 'TIMED_EXAM'; questions: NoteQuizQuestion[]; timeLimit: number; titleSuffix: string; startedAt?: string },
  ) {
    const payload = this.payloadOf(source);
    const questions = opts.questions.map((q, i) => ({ ...q, question_number: i + 1 }));
    const { attempt: _attempt, ...rest } = payload;
    const nextPayload: NoteQuizPayload = {
      ...rest,
      quiz_metadata: {
        ...(payload.quiz_metadata || {}),
        time_limit: opts.timeLimit,
        total_questions: questions.length,
        topics_covered: Array.from(new Set(questions.map((q) => q.topic).filter(Boolean))).slice(0, 8),
        mode: opts.mode,
      },
      questions,
      study_tips: Array.isArray(payload.study_tips) ? payload.study_tips : [],
      ...(opts.startedAt ? { attempt: { startedAt: opts.startedAt } } : {}),
    };
    const created = await this.prisma.quiz.create({
      data: {
        userId: source.userId,
        noteId: source.noteId,
        schoolId: source.schoolId,
        classId: source.classId,
        subjectId: source.subjectId,
        title: `${this.baseTitle(source.title)} · ${opts.titleSuffix}`,
        courseCode: source.courseCode,
        color: source.color,
        questions: nextPayload as any,
        totalPossibleMarks: questions.reduce((a, q) => a + (Number(q.marks) || 1), 0),
        timeLimit: opts.timeLimit,
        mode: opts.mode,
        sourceQuizId: source.id,
        subjectKey: source.subjectKey,
      },
    });
    return formatQuizRow(created);
  }

  /** Free: a new quiz with only the questions the student got wrong (or skipped) last time. */
  async retryMistakes(quizId: string, viewer: NoteViewer) {
    const quiz = await this.ownQuiz(quizId, viewer);
    const payload = this.payloadOf(quiz);
    const questions = (Array.isArray(payload.questions) ? payload.questions : []) as NoteQuizQuestion[];
    const results = payload.attempt?.results;
    if (!quiz.completed || !Array.isArray(results) || results.length === 0) {
      throw new BadRequestException('Finish this quiz first (on the latest app) to retry your mistakes.');
    }
    const wrong = questions.filter((_, i) => !results[i]);
    if (!wrong.length) throw new BadRequestException('No mistakes to retry. You got everything right!');
    const timeLimit = Math.max(60, Math.min(quiz.timeLimit || 600, wrong.length * 75));
    const created = await this.createDerived(quiz, { mode: 'RETRY_MISTAKES', questions: wrong, timeLimit, titleSuffix: 'Mistakes' });
    return { success: true, quiz: created };
  }

  /** Premium (`timed_exam`): a fresh copy of the quiz as a timed exam; the server keeps the clock. */
  async startTimed(quizId: string, viewer: NoteViewer, body: { timeLimitSeconds?: number }) {
    const quiz = await this.ownQuiz(quizId, viewer);
    const payload = this.payloadOf(quiz);
    const questions = (Array.isArray(payload.questions) ? payload.questions : []) as NoteQuizQuestion[];
    if (!questions.length) throw new BadRequestException('This quiz has no questions.');
    const requested = Math.round(Number(body?.timeLimitSeconds));
    const timeLimit = Number.isFinite(requested) && requested > 0
      ? Math.max(60, Math.min(3 * 3600, requested))
      : Math.max(60, Math.min(3 * 3600, quiz.timeLimit || questions.length * 60));

    const usage = await this.premium.consume(viewer.id, 'timed_exam');
    try {
      const created = await this.createDerived(quiz, {
        mode: 'TIMED_EXAM',
        questions,
        timeLimit,
        titleSuffix: 'Timed exam',
        startedAt: new Date().toISOString(),
      });
      return { success: true, quiz: created, timeLimit, graceSeconds: TIMED_GRACE_SECONDS };
    } catch (err) {
      await this.premium.rollback(usage.usageId);
      throw err;
    }
  }

  /** Free: completed quizzes over time for charts. */
  async history(userId: string, courseCode?: string) {
    const code = String(courseCode || '').trim();
    const rows = await this.prisma.quiz.findMany({
      where: {
        userId,
        completed: true,
        isClassCbt: false,
        // Exam-track practice / mocks have their own history.
        NOT: [{ mode: 'EXAM_TRACK' }, { mode: 'TIMED_EXAM', noteId: null, sourceQuizId: null }],
        ...(code ? { courseCode: { equals: code, mode: 'insensitive' as const } } : {}),
      },
      orderBy: { updatedAt: 'desc' },
      take: 60,
      select: {
        id: true,
        title: true,
        courseCode: true,
        percentage: true,
        mode: true,
        noteId: true,
        completedAt: true,
        updatedAt: true,
        timeSpentSeconds: true,
      },
    });
    const points = rows
      .map((r) => ({
        quizId: r.id,
        title: r.title,
        courseCode: r.courseCode,
        noteId: r.noteId,
        percentage: Math.round(r.percentage || 0),
        mode: r.mode || 'PRACTICE',
        timeSpentSeconds: r.timeSpentSeconds ?? null,
        date: (r.completedAt || r.updatedAt).toISOString(),
      }))
      .sort((a, b) => a.date.localeCompare(b.date));
    const courses = Array.from(new Set(points.map((p) => p.courseCode).filter(Boolean)));
    const avg = points.length ? Math.round(points.reduce((a, p) => a + p.percentage, 0) / points.length) : null;
    return { success: true, courseCode: code || null, courses, average: avg, points };
  }
}
