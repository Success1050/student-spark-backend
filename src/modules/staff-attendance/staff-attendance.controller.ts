import { Body, Controller, Get, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { AuditAction } from '../../common/decorators/audit-action.decorator.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { StaffAttendanceService, type ProofInput } from './staff-attendance.service.js';

/**
 * Daily staff sign-in. School comes from the token (activeTenantId / schoolId).
 * Admin endpoints check SCHOOL_ADMIN membership + the STAFF area (restricted admins) inside the
 * service, with a short in-memory cache so the Sign-in Board's polling doesn't hit the database.
 */
@Controller(['staff-attendance', 'api/staff-attendance'])
@UseGuards(RolesGuard)
export class StaffAttendanceController {
  constructor(private readonly service: StaffAttendanceService) {}

  // ---- Staff ---------------------------------------------------------------

  @Post('sign-in')
  @Roles('TEACHER', 'SCHOOL_FINANCE', 'SCHOOL_ADMIN')
  signIn(@CurrentUser() user: any, @Body() body: ProofInput) {
    return this.service.signIn(String(user.id), user.schoolId, body || {});
  }

  @Post('sign-out')
  @Roles('TEACHER', 'SCHOOL_FINANCE', 'SCHOOL_ADMIN')
  signOut(@CurrentUser() user: any, @Body() body: ProofInput) {
    return this.service.signOut(String(user.id), user.schoolId, body || {});
  }

  @Get('me/today')
  @Roles('TEACHER', 'SCHOOL_FINANCE', 'SCHOOL_ADMIN')
  myToday(@CurrentUser() user: any) {
    return this.service.getMyToday(String(user.id), user.schoolId);
  }

  // ---- School admin --------------------------------------------------------

  @Get('board')
  @Roles('SCHOOL_ADMIN')
  board(@CurrentUser() user: any) {
    return this.service.getBoard(user);
  }

  @Get('day')
  @Roles('SCHOOL_ADMIN')
  day(@CurrentUser() user: any, @Query('date') date?: string) {
    return this.service.getDay(user, date);
  }

  @Get('range')
  @Roles('SCHOOL_ADMIN')
  range(@CurrentUser() user: any, @Query('from') from?: string, @Query('to') to?: string) {
    return this.service.getRange(user, from, to);
  }

  @Post('mark')
  @Roles('SCHOOL_ADMIN')
  @AuditAction('STAFF_ATTENDANCE_MARKED', 'StaffAttendance')
  mark(
    @CurrentUser() user: any,
    @Body() body: { userId?: string; date?: string; signedInAt?: string; note?: string },
  ) {
    return this.service.markPresent(user, body || {});
  }

  @Get('settings')
  @Roles('SCHOOL_ADMIN')
  getSettings(@CurrentUser() user: any) {
    return this.service.getSettingsForAdmin(user);
  }

  @Patch('settings')
  @Roles('SCHOOL_ADMIN')
  @AuditAction('STAFF_ATTENDANCE_SETTINGS_UPDATED', 'StaffAttendanceSettings')
  updateSettings(@CurrentUser() user: any, @Body() body: Record<string, any>) {
    return this.service.updateSettings(user, body || {});
  }
}
