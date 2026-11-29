import { Body, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { UserId } from '../../../common/decorators/user-id.decorator.js';
import { ExamSessionsService } from './exam-sessions.service.js';
import { ExamTracksService } from './exam-tracks.service.js';
import type { EnrollDto } from './exam-tracks.service.js';

/**
 * Exam Tracks: prepare for JAMB, WAEC, NECO, Post-UTME or a university course without uploading notes.
 * Lessons are free; practice sessions use `exam_practice` and mock exams use `timed_exam`.
 */
@Controller('exam-tracks')
export class ExamTracksController {
  constructor(
    private readonly tracks: ExamTracksService,
    private readonly sessions: ExamSessionsService,
  ) {}

  @Get('catalog')
  catalog() {
    return this.tracks.catalog();
  }

  @Get('mine')
  mine(@UserId() userId: string) {
    return this.tracks.myTracks(userId);
  }

  @Post('enroll')
  enroll(@UserId() userId: string, @Body() dto: EnrollDto) {
    return this.tracks.enroll(userId, dto || {});
  }

  @Post('courses')
  addCourse(@UserId() userId: string, @Body() dto: { course?: string; examCode?: string }) {
    return this.tracks.addCourse(userId, dto || {});
  }

  @Post('remove-subject')
  removeSubject(@UserId() userId: string, @Body() dto: { examCode?: string; subject?: string }) {
    return this.tracks.removeSubject(userId, String(dto?.examCode || ''), String(dto?.subject || ''));
  }

  @Get('topics')
  topics(@UserId() userId: string, @Query('examCode') examCode: string, @Query('subject') subject: string) {
    return this.tracks.topics(userId, examCode, subject);
  }

  @Get('lesson')
  lesson(
    @UserId() userId: string,
    @Query('examCode') examCode: string,
    @Query('subject') subject: string,
    @Query('topic') topic: string,
  ) {
    return this.tracks.lesson(userId, examCode, subject, topic);
  }

  @Post('practice/start')
  startPractice(
    @UserId() userId: string,
    @Body() dto: { examCode?: string; subject?: string; topic?: string; difficulty?: string },
  ) {
    return this.sessions.startPractice(userId, dto || {});
  }

  @Post('practice/check')
  checkPractice(@UserId() userId: string, @Body() dto: { sessionToken?: string; index?: number; answerIndex?: number }) {
    return this.sessions.checkPractice(userId, dto || {});
  }

  @Post('practice/submit')
  submitPractice(
    @UserId() userId: string,
    @Body() dto: { sessionToken?: string; answers?: unknown; timeSpentSeconds?: number },
  ) {
    return this.sessions.submitPractice(userId, dto || {});
  }

  @Post('mock/start')
  startMock(
    @UserId() userId: string,
    @Body() dto: { examCode?: string; subjects?: string[]; questionsPerSubject?: number; minutes?: number },
  ) {
    return this.sessions.startMock(userId, dto || {});
  }

  @Post('mock/submit')
  submitMock(
    @UserId() userId: string,
    @Body() dto: { sessionToken?: string; answers?: unknown; flagged?: number[]; timeSpentSeconds?: number },
  ) {
    return this.sessions.submitMock(userId, dto || {});
  }

  @Get('history')
  history(@UserId() userId: string, @Query('examCode') examCode?: string, @Query('limit') limit?: string) {
    return this.sessions.history(userId, examCode, Number(limit) || 20);
  }

  /** Leave a track entirely. */
  @Delete(':examCode')
  leave(@UserId() userId: string, @Param('examCode') examCode: string) {
    return this.tracks.leave(userId, examCode);
  }
}
