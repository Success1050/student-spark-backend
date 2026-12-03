import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { UserId } from '../../../common/decorators/user-id.decorator.js';
import { AdaptivePlanService } from './adaptive-plan.service.js';
import { SmartPlanService } from './smart-plan.service.js';
import type { SmartRebuildDto } from './smart-plan.service.js';

/** Adaptive study plan: countdown overview, missed-task rescheduling, task links. */
@Controller(['study-plan-adaptive', 'api/study-plan-adaptive'])
export class AdaptivePlanController {
  constructor(
    private readonly adaptive: AdaptivePlanService,
    private readonly smart: SmartPlanService,
  ) {}

  @Get('overview')
  overview(@UserId() userId: string) {
    return this.adaptive.overview(userId);
  }

  /** Move missed tasks to the next free slots. Free for personal-plan users; else 'smart_reschedule'. */
  @Post('reschedule')
  reschedule(@UserId() userId: string) {
    return this.adaptive.manualReschedule(userId);
  }

  /** Rebuild the plan around weak topics, due reviews and exam dates ('smart_plan'). */
  @Post('smart-rebuild')
  smartRebuild(@UserId() userId: string, @Body() dto: SmartRebuildDto) {
    return this.smart.smartRebuild(userId, dto || {});
  }

  /** Compress all missed tasks into the days left before the exam. Free for personal-plan users; else 'smart_reschedule'. */
  @Post('catch-up')
  catchUp(@UserId() userId: string) {
    return this.smart.catchUp(userId);
  }

  /** The single best thing to study right now for 15 / 30 / 60 minutes (free). */
  @Get('study-now')
  studyNow(@UserId() userId: string, @Query('minutes') minutes?: string) {
    return this.smart.studyNow(userId, minutes);
  }

  @Patch('tasks/:id/link')
  setLink(
    @UserId() userId: string,
    @Param('id') id: string,
    @Body() dto: { linkType?: string | null; linkId?: string | null; linkMeta?: Record<string, unknown> | null },
  ) {
    return this.adaptive.setLink(userId, id, dto);
  }

  @Patch('tasks/:id/complete')
  complete(@UserId() userId: string, @Param('id') id: string, @Body() dto: { completed?: boolean }) {
    return this.adaptive.setCompleted(userId, id, dto?.completed !== false);
  }
}
