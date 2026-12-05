import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { AuditAction } from '../../common/decorators/audit-action.decorator.js';
import { TenantGuard } from '../../common/guards/tenant.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import {
  SchoolAdminsService,
  type AdminActor,
  type CreateSchoolAdminDto,
  type UpdateSchoolAdminDto,
} from './school-admins.service.js';

/** "Admins & Access": the main school admin adds and manages other admins. */
@Controller(['schools', 'api/schools'])
@Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
@UseGuards(TenantGuard, RolesGuard)
export class SchoolAdminsController {
  constructor(private readonly admins: SchoolAdminsService) {}

  private actor(user: any): AdminActor {
    return { userId: String(user?.id || user?.sub || ''), role: user?.role, membershipId: user?.membershipId };
  }

  @Get(':schoolId/admins')
  list(@Param('schoolId') schoolId: string, @CurrentUser() user: any) {
    return this.admins.listAdmins(schoolId, this.actor(user));
  }

  @Post(':schoolId/admins')
  @AuditAction('CREATE_SCHOOL_ADMIN', 'Membership')
  create(@Param('schoolId') schoolId: string, @CurrentUser() user: any, @Body() dto: CreateSchoolAdminDto) {
    return this.admins.createAdmin(schoolId, this.actor(user), dto);
  }

  @Patch(':schoolId/admins/:membershipId')
  @AuditAction('UPDATE_SCHOOL_ADMIN_ACCESS', 'Membership')
  update(
    @Param('schoolId') schoolId: string,
    @Param('membershipId') membershipId: string,
    @CurrentUser() user: any,
    @Body() dto: UpdateSchoolAdminDto,
  ) {
    return this.admins.updateAdmin(schoolId, membershipId, this.actor(user), dto);
  }

  @Post(':schoolId/admins/:membershipId/reset-password')
  @AuditAction('RESET_SCHOOL_ADMIN_PASSWORD', 'Membership')
  resetPassword(
    @Param('schoolId') schoolId: string,
    @Param('membershipId') membershipId: string,
    @CurrentUser() user: any,
    @Body() dto: { password?: string },
  ) {
    return this.admins.resetAdminPassword(schoolId, membershipId, this.actor(user), dto);
  }

  @Post(':schoolId/admins/:membershipId/suspend')
  @AuditAction('SUSPEND_SCHOOL_ADMIN', 'Membership')
  suspend(@Param('schoolId') schoolId: string, @Param('membershipId') membershipId: string, @CurrentUser() user: any) {
    return this.admins.setAdminStatus(schoolId, membershipId, this.actor(user), true);
  }

  @Post(':schoolId/admins/:membershipId/reactivate')
  @AuditAction('REACTIVATE_SCHOOL_ADMIN', 'Membership')
  reactivate(@Param('schoolId') schoolId: string, @Param('membershipId') membershipId: string, @CurrentUser() user: any) {
    return this.admins.setAdminStatus(schoolId, membershipId, this.actor(user), false);
  }

  @Delete(':schoolId/admins/:membershipId')
  @AuditAction('REMOVE_SCHOOL_ADMIN', 'Membership')
  remove(@Param('schoolId') schoolId: string, @Param('membershipId') membershipId: string, @CurrentUser() user: any) {
    return this.admins.removeAdmin(schoolId, membershipId, this.actor(user));
  }
}
