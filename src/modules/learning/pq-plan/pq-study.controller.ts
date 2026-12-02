import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { UserId } from '../../../common/decorators/user-id.decorator.js';
import { PqStudyService } from './pq-study.service.js';

/** Past questions upgrade: scan, topic frequency, model answers, self-marking. */
@Controller(['pq-study', 'api/pq-study'])
export class PqStudyController {
  constructor(private readonly pqStudy: PqStudyService) {}

  /** Scan a paper from 1-6 photos (base64 JPEG). Uses 'pq_scan'. */
  @Post('scan')
  scan(
    @UserId() userId: string,
    @Body() dto: { images?: string[]; title?: string; subject?: string; year?: string },
  ) {
    return this.pqStudy.scanPaper(userId, dto);
  }

  /** Find a past paper online by exam, subject and year. Uses 'pq_find' (free when already cached). */
  @Post('find')
  find(
    @UserId() userId: string,
    @Body() dto: { examBody?: string; subject?: string; year?: string; paperType?: string; courseOrSchool?: string },
  ) {
    return this.pqStudy.findPaperOnline(userId, dto);
  }

  /** Free: topics x years heat map across the student's (and their school's) papers. */
  @Get('frequency')
  frequency(@UserId() userId: string, @Query('subject') subject?: string) {
    return this.pqStudy.frequency(userId, subject);
  }

  @Get('papers')
  papers(@UserId() userId: string) {
    return this.pqStudy.listPapers(userId);
  }

  @Get(':pastQuestionId')
  paper(@UserId() userId: string, @Param('pastQuestionId') id: string) {
    return this.pqStudy.getPaper(userId, id);
  }

  /** Cached model answer (free) or { answer: null }. */
  @Get(':pastQuestionId/answers/:questionKey')
  getAnswer(
    @UserId() userId: string,
    @Param('pastQuestionId') id: string,
    @Param('questionKey') questionKey: string,
  ) {
    return this.pqStudy.getModelAnswer(userId, id, questionKey);
  }

  /** Generate (once, shared). Uses 'model_answer' unless already cached. */
  @Post(':pastQuestionId/answers/:questionKey')
  generateAnswer(
    @UserId() userId: string,
    @Param('pastQuestionId') id: string,
    @Param('questionKey') questionKey: string,
  ) {
    return this.pqStudy.generateModelAnswer(userId, id, questionKey);
  }

  @Post(':pastQuestionId/self-mark')
  selfMark(
    @UserId() userId: string,
    @Param('pastQuestionId') id: string,
    @Body() dto: { questionKey?: string; correct?: boolean },
  ) {
    return this.pqStudy.selfMark(userId, id, dto);
  }
}
