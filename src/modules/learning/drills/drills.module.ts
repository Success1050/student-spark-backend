import { Module } from '@nestjs/common';
import { AiModule } from '../../ai/ai.module.js';
import { DrillsController } from './drills.controller.js';
import { DrillsService } from './drills.service.js';
import { WeeklyReportService } from './weekly-report.service.js';
import { DrillReminderService } from './drill-reminder.service.js';

/** Daily Spark Drill, "Fix it" drills, progress, weekly study report (+ reminder / report crons). */
@Module({
  imports: [AiModule],
  controllers: [DrillsController],
  providers: [DrillsService, WeeklyReportService, DrillReminderService],
  exports: [DrillsService, WeeklyReportService],
})
export class DrillsModule {}
