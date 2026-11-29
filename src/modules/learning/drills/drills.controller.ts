import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UnauthorizedException } from '@nestjs/common';
import { UserId } from '../../../common/decorators/user-id.decorator.js';
import { DrillsService } from './drills.service.js';
import { WeeklyReportService } from './weekly-report.service.js';

const need = (userId: string) => {
  if (!userId) throw new UnauthorizedException('Please sign in.');
  return userId;
};

/** Daily Spark Drill, "Fix it" drills, progress and the weekly study report. */
@Controller('learning')
export class DrillsController {
  constructor(
    private readonly drills: DrillsService,
    private readonly reports: WeeklyReportService,
  ) {}

  @Get('drills/today')
  today(@UserId() userId: string) {
    return this.drills.today(need(userId));
  }

  @Post('drills/today/start')
  startToday(@UserId() userId: string) {
    return this.drills.startToday(need(userId));
  }

  @Post('drills/fix')
  fix(@UserId() userId: string, @Body() body: { subjectKey?: string; topic?: string }) {
    return this.drills.startFix(need(userId), body?.subjectKey, body?.topic);
  }

  @Get('drills/:sessionId')
  session(@UserId() userId: string, @Param('sessionId', ParseUUIDPipe) sessionId: string) {
    return this.drills.getSession(need(userId), sessionId);
  }

  @Post('drills/:sessionId/answer')
  answer(
    @UserId() userId: string,
    @Param('sessionId', ParseUUIDPipe) sessionId: string,
    @Body() body: { itemId?: string; correct?: boolean; quality?: number },
  ) {
    return this.drills.answer(need(userId), sessionId, body);
  }

  @Get('progress')
  progress(@UserId() userId: string) {
    return this.drills.progress(need(userId));
  }

  @Get('reports/weekly')
  weekly(@UserId() userId: string, @Query('week') week?: string) {
    return this.reports.getReport(need(userId), week);
  }

  @Post('reports/parent-email')
  parentEmail(@UserId() userId: string, @Body() body: { email?: string | null }) {
    return this.reports.setParentEmail(need(userId), body?.email ?? null);
  }
}
