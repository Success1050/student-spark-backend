import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { UserId } from '../../../common/decorators/user-id.decorator.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { QuizGeneratorAiService } from '../../ai/services/quiz-generator-ai.service.js';
import { NoteStudyService } from './note-study.service.js';
import { NoteQuizService } from './note-quiz.service.js';
import { loadReadableNote, viewerFromReq } from './note-access.js';

/** Note study pack, "Ask this note", and note-quiz upgrades (retry mistakes, timed exam, history). */
@Controller('note-study')
export class NoteStudyController {
  constructor(
    private readonly study: NoteStudyService,
    private readonly quizzes: NoteQuizService,
    private readonly quizGenerator: QuizGeneratorAiService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('history')
  history(@UserId() userId: string, @Query('courseCode') courseCode?: string) {
    return this.quizzes.history(userId, courseCode);
  }

  /** Generate a quiz from a note. `mixed` (default true here) adds true/false and fill-in-the-blank. */
  @Post('quizzes/generate')
  async generate(@UserId() userId: string, @Req() req: any, @Body() body: { noteId?: string; mixed?: boolean }) {
    const note = await loadReadableNote(this.prisma, String(body?.noteId || ''), viewerFromReq(userId, req));
    return this.quizGenerator.generateQuizFromNote(note.id, userId, { mixed: body?.mixed !== false });
  }

  @Post('quizzes/:quizId/retry')
  retry(@UserId() userId: string, @Req() req: any, @Param('quizId') quizId: string) {
    return this.quizzes.retryMistakes(quizId, viewerFromReq(userId, req));
  }

  @Post('quizzes/:quizId/timed')
  timed(
    @UserId() userId: string,
    @Req() req: any,
    @Param('quizId') quizId: string,
    @Body() body: { timeLimitSeconds?: number },
  ) {
    return this.quizzes.startTimed(quizId, viewerFromReq(userId, req), body || {});
  }

  @Get(':noteId/pack')
  getPack(@UserId() userId: string, @Req() req: any, @Param('noteId') noteId: string) {
    return this.study.getPack(noteId, viewerFromReq(userId, req));
  }

  @Post(':noteId/pack')
  createPack(
    @UserId() userId: string,
    @Req() req: any,
    @Param('noteId') noteId: string,
    @Body() body: { regenerate?: boolean },
  ) {
    return this.study.createPack(noteId, viewerFromReq(userId, req), { regenerate: Boolean(body?.regenerate) });
  }

  @Post(':noteId/ask')
  ask(
    @UserId() userId: string,
    @Req() req: any,
    @Param('noteId') noteId: string,
    @Body() body: { question?: string; history?: { role?: string; content?: string }[] },
  ) {
    return this.study.ask(noteId, viewerFromReq(userId, req), body || {});
  }
}
