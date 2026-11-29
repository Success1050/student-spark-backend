import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { UserId } from '../../../common/decorators/user-id.decorator.js';
import { AdaptivePlanService } from './adaptive-plan.service.js';

/** Adaptive study plan: countdown overview, missed-task rescheduling, task links. */
@Controller(['study-plan-adaptive', 'api/study-plan-adaptive'])
export class AdaptivePlanController {
  constructor(private readonly adaptive: AdaptivePlanService) {}

  @Get('overview')
  overview(@UserId() userId: string) {
    return this.adaptive.overview(userId);
  }

  /** Move missed tasks to the next free slots. Free for personal-plan users; else 'smart_reschedule'. */
  @Post('reschedule')
  reschedule(@UserId() userId: string) {
    return this.adaptive.manualReschedule(userId);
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
