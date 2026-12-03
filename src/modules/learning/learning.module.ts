import { Body, Controller, Get, Global, Module, Put, UseGuards } from '@nestjs/common';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard.js';
import { MasteryService } from './mastery.service.js';
import {
  PREMIUM_STUDY_FEATURES,
  PREMIUM_STUDY_LABELS,
  PremiumStudyService,
} from './premium-study.service.js';
import { ExamTracksModule } from './exam-tracks/exam-tracks.module.js';
import { DrillsModule } from './drills/drills.module.js';
import { NoteStudyModule } from './note-study/note-study.module.js';
import { PqPlanModule } from './pq-plan/pq-plan.module.js';
import { FocusModule } from './focus/focus.module.js';
import { StudyHubModule } from './study-hub/study-hub.module.js';

/** Premium study access for the app (lock badges, "uses N credits", plan prompts). */
@Controller('learning')
export class LearningController {
  constructor(
    private readonly premium: PremiumStudyService,
    private readonly mastery: MasteryService,
  ) {}

  @Get('access')
  access(@UserId() userId: string) {
    return this.premium.getAccess(userId);
  }

  /** Exam Readiness per subject + weakest topics + how many review questions are due. */
  @Get('readiness')
  readiness(@UserId() userId: string) {
    return this.mastery.readiness(userId);
  }
}

/** Super admin: daily allowances per tier for each premium study feature. */
@Controller(['super-admin/premium-study', 'api/super-admin/premium-study'])
@UseGuards(SuperAdminGuard)
export class SuperAdminPremiumStudyController {
  constructor(private readonly premium: PremiumStudyService) {}

  @Get('rules')
  async rules() {
    return {
      success: true,
      rules: await this.premium.getRules(),
      features: PREMIUM_STUDY_FEATURES.map((key) => ({ key, label: PREMIUM_STUDY_LABELS[key] })),
      note: 'Daily uses per tier (-1 = unlimited). Free = anyone without a personal paid plan, including school students. School plans never include these.',
    };
  }

  @Put('rules')
  async save(@Body() dto: { rules?: unknown }) {
    await this.premium.saveRules(dto?.rules ?? {});
    return this.rules();
  }
}

@Global()
@Module({
  imports: [ExamTracksModule, DrillsModule, NoteStudyModule, PqPlanModule, FocusModule, StudyHubModule],
  controllers: [LearningController, SuperAdminPremiumStudyController],
  providers: [PremiumStudyService, MasteryService],
  exports: [PremiumStudyService, MasteryService],
})
export class LearningModule {}
