import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, UnauthorizedException } from '@nestjs/common';
import { UserId } from '../../../common/decorators/user-id.decorator.js';
import { SubjectsService } from './subjects.service.js';
import { PartnersService } from './partners.service.js';
import { ParentFocusService } from './parent-focus.service.js';

const need = (userId: string) => {
  if (!userId) throw new UnauthorizedException('Please sign in.');
  return userId;
};

/** My Subjects hub, study partners and the parent focus view. */
@Controller('learning')
export class StudyHubController {
  constructor(
    private readonly subjects: SubjectsService,
    private readonly partners: PartnersService,
    private readonly parentFocus: ParentFocusService,
  ) {}

  // ── Subjects ──
  @Get('subjects')
  listSubjects(@UserId() userId: string) {
    return this.subjects.list(need(userId));
  }

  @Post('subjects')
  saveSubject(
    @UserId() userId: string,
    @Body() body: { id?: string; name?: string; examDate?: string | null; weeklyGoalMinutes?: number | null; color?: string | null },
  ) {
    return this.subjects.save(need(userId), body);
  }

  @Delete('subjects/:id')
  deleteSubject(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.subjects.remove(need(userId), id);
  }

  @Get('subjects/:subjectKey')
  subjectDetail(@UserId() userId: string, @Param('subjectKey') subjectKey: string) {
    return this.subjects.detail(need(userId), subjectKey);
  }

  // ── Study partners ──
  @Get('partners')
  listPartners(@UserId() userId: string) {
    return this.partners.list(need(userId));
  }

  @Post('partners/invite')
  invite(@UserId() userId: string, @Body() body: { email?: string; loginId?: string; username?: string; identifier?: string }) {
    return this.partners.invite(need(userId), body);
  }

  @Post('partners/:id/accept')
  accept(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.partners.accept(need(userId), id);
  }

  @Delete('partners/:id')
  removePartner(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.partners.remove(need(userId), id);
  }

  // ── Parent ──
  @Get('parent/children-focus')
  childrenFocus(@UserId() userId: string) {
    return this.parentFocus.childrenFocus(need(userId));
  }
}
