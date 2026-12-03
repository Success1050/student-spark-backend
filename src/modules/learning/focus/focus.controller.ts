import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, UnauthorizedException } from '@nestjs/common';
import { UserId } from '../../../common/decorators/user-id.decorator.js';
import { FocusService } from './focus.service.js';

const need = (userId: string) => {
  if (!userId) throw new UnauthorizedException('Please sign in.');
  return userId;
};

/** Focus timer: tracked study sessions, daily goal, weekly chart and the post-session check. */
@Controller('learning/focus')
export class FocusController {
  constructor(private readonly focus: FocusService) {}

  @Get('stats')
  stats(@UserId() userId: string) {
    return this.focus.stats(need(userId));
  }

  @Patch('goal')
  goal(@UserId() userId: string, @Body() body: { dailyGoalMinutes?: number }) {
    return this.focus.setGoal(need(userId), body ?? {});
  }

  @Post('start')
  start(
    @UserId() userId: string,
    @Body() body: { subject?: string; topic?: string; studyTaskId?: string; plannedMinutes?: number; deepFocus?: boolean },
  ) {
    return this.focus.start(need(userId), body ?? {});
  }

  @Post(':id/finish')
  finish(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string, @Body() body: { focusedSeconds?: number }) {
    return this.focus.finish(need(userId), id, body ?? {});
  }

  @Post(':id/cancel')
  cancel(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.focus.cancel(need(userId), id);
  }

  @Post(':id/check')
  check(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.focus.check(need(userId), id);
  }

  @Post(':id/check/submit')
  submit(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string, @Body() body: { answers?: unknown }) {
    return this.focus.submitCheck(need(userId), id, body ?? {});
  }
}
