import { Module } from '@nestjs/common';
import { AiModule } from '../../ai/ai.module.js';
import { PqStudyController } from './pq-study.controller.js';
import { PqStudyService } from './pq-study.service.js';
import { AdaptivePlanController } from './adaptive-plan.controller.js';
import { AdaptivePlanService } from './adaptive-plan.service.js';
import { SmartPlanService } from './smart-plan.service.js';

/** Past questions upgrade (scan, frequency, model answers) + adaptive study plan (reschedule, reminders). */
@Module({
  imports: [AiModule],
  controllers: [PqStudyController, AdaptivePlanController],
  providers: [PqStudyService, AdaptivePlanService, SmartPlanService],
  exports: [AdaptivePlanService, SmartPlanService],
})
export class PqPlanModule {}
