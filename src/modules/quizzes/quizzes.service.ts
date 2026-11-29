import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { NoteQuizService, QuizSubmitBody } from '../learning/note-study/note-quiz.service.js';
import { NoteViewer } from '../learning/note-study/note-access.js';

/**
 * Replaces Supabase 'quizzes' table queries (getAllQuizzes, getspecificQuiz, getUserQuizData)
 */
@Injectable()
export class QuizzesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly noteQuiz: NoteQuizService,
  ) {}

  private formatQuiz(quiz: {
    id: string;
    userId: string;
    noteId: string | null;
    title: string;
    courseCode: string;
    color: string;
    questions: unknown;
    score: number;
    percentage: number;
    totalMarks: number;
    totalPossibleMarks: number;
    correctCount: number;
    completed: boolean;
    timeLimit: number;
    createdAt: Date;
  }) {
    return {
      ...quiz,
      user_id: quiz.userId,
      note_id: quiz.noteId,
      course_code: quiz.courseCode,
      quiz_data: quiz.questions,
      time_limit: quiz.timeLimit,
      created_at: quiz.createdAt.toISOString(),
    };
  }

  async findAllByUser(userId: string) {
    if (!userId) return [];
    const quizzes = await this.prisma.quiz.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    return quizzes.map((q) => this.formatQuiz(q));
  }

  async findOneById(quizId: string) {
    const quiz = await this.prisma.quiz.findUnique({
      where: { id: String(quizId) },
    });
    if (!quiz) {
      throw new NotFoundException('Quiz not found');
    }
    return this.formatQuiz(quiz);
  }

  /**
   * Save a quiz result. Same response shape as before; when the app also sends `answers` the
   * server grades them, keeps the attempt (Retry my mistakes) and updates topic mastery.
   */
  async updateQuizScore(quizId: string, payload: QuizSubmitBody, viewer: NoteViewer = { id: '' }) {
    return this.noteQuiz.submit(String(quizId), viewer, payload);
  }
}
