import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ExamPapersService } from './exam-papers.service.js';
import type { GenerateExamPaperInput, UpdateExamPaperInput } from './exam-papers.service.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { AuditAction } from '../../common/decorators/audit-action.decorator.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { TeacherClassScopeGuard } from '../../common/guards/teacher-class-scope.guard.js';
import { RequireSchoolModule } from '../../common/decorators/school-module.decorator.js';
import { SchoolModuleGuard } from '../../common/guards/school-module.guard.js';
import { TenantGuard } from '../../common/guards/tenant.guard.js';
import { RequireAdminPermission } from '../../common/decorators/admin-permission.decorator.js';
import { AdminPermissionGuard } from '../../common/guards/admin-permission.guard.js';

/**
 * Teacher side of the exam paper generator. Every query is limited to the caller's own papers,
 * and new papers only for subjects the teacher is assigned to (checked in the service as well as
 * by TeacherClassScopeGuard). Writing questions is a paid school module; reading old papers is not,
 * so records stay available after a downgrade.
 */
@Controller(['teacher/exam-papers', 'api/teacher/exam-papers'])
@UseGuards(RolesGuard, TeacherClassScopeGuard, SchoolModuleGuard)
@Roles('TEACHER')
export class TeacherExamPapersController {
  constructor(private readonly papers: ExamPapersService) {}

  @Get('options')
  options(@UserId() userId: string) {
    return this.papers.getTeacherOptions(userId);
  }

  @Get()
  list(
    @UserId() userId: string,
    @Query('status') status?: string,
    @Query('subjectId') subjectId?: string,
    @Query('classId') classId?: string,
  ) {
    return this.papers.listTeacherPapers(userId, { status, subjectId, classId });
  }

  @Post('generate')
  @RequireSchoolModule('EXAM_PAPER_GENERATOR')
  @AuditAction('EXAM_PAPER_GENERATED', 'ExamPaper')
  generate(@UserId() userId: string, @Body() body: GenerateExamPaperInput) {
    return this.papers.generate(userId, body);
  }

  @Get(':id')
  get(@UserId() userId: string, @Param('id') id: string) {
    return this.papers.getTeacherPaper(userId, id);
  }

  @Patch(':id')
  @RequireSchoolModule('EXAM_PAPER_GENERATOR')
  @AuditAction('EXAM_PAPER_UPDATED', 'ExamPaper')
  update(@UserId() userId: string, @Param('id') id: string, @Body() body: UpdateExamPaperInput) {
    return this.papers.updateTeacherPaper(userId, id, body);
  }

  @Post(':id/submit')
  @RequireSchoolModule('EXAM_PAPER_GENERATOR')
  @AuditAction('EXAM_PAPER_SUBMITTED', 'ExamPaper')
  submit(@UserId() userId: string, @Param('id') id: string) {
    return this.papers.submit(userId, id);
  }

  @Post(':id/withdraw')
  withdraw(@UserId() userId: string, @Param('id') id: string) {
    return this.papers.withdraw(userId, id);
  }

  @Post(':id/duplicate')
  @RequireSchoolModule('EXAM_PAPER_GENERATOR')
  duplicate(@UserId() userId: string, @Param('id') id: string) {
    return this.papers.duplicate(userId, id);
  }

  @Delete(':id')
  @AuditAction('EXAM_PAPER_DELETED', 'ExamPaper')
  remove(@UserId() userId: string, @Param('id') id: string) {
    return this.papers.deleteTeacherPaper(userId, id);
  }
}

/**
 * School admin review of exam papers. TenantGuard pins :schoolId to the caller's own school;
 * restricted sub-admins need the Results permission. Teachers' unsent drafts are never shown.
 */
@Controller(['schools', 'api/schools'])
@UseGuards(TenantGuard, RolesGuard, AdminPermissionGuard, SchoolModuleGuard)
export class SchoolExamPapersController {
  constructor(private readonly papers: ExamPapersService) {}

  @Get(':schoolId/exam-papers')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  list(
    @Param('schoolId') schoolId: string,
    @Query('status') status?: string,
    @Query('classId') classId?: string,
    @Query('subjectId') subjectId?: string,
    @Query('teacherId') teacherId?: string,
    @Query('sessionId') sessionId?: string,
    @Query('termId') termId?: string,
    @Query('search') search?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.papers.listSchoolPapers(schoolId, {
      status,
      classId,
      subjectId,
      teacherId,
      sessionId,
      termId,
      search,
      take: take ? Number(take) : undefined,
      skip: skip ? Number(skip) : undefined,
    });
  }

  @Get(':schoolId/exam-papers/:id')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  get(@Param('schoolId') schoolId: string, @Param('id') id: string) {
    return this.papers.getSchoolPaper(schoolId, id);
  }

  @Patch(':schoolId/exam-papers/:id')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  @AuditAction('EXAM_PAPER_EDITED_BY_ADMIN', 'ExamPaper')
  update(
    @Param('schoolId') schoolId: string,
    @Param('id') id: string,
    @Body() body: UpdateExamPaperInput,
  ) {
    return this.papers.updateSchoolPaper(schoolId, id, body);
  }

  @Post(':schoolId/exam-papers/:id/approve')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  @RequireSchoolModule('EXAM_PAPER_GENERATOR')
  @AuditAction('EXAM_PAPER_APPROVED', 'ExamPaper')
  approve(
    @Param('schoolId') schoolId: string,
    @Param('id') id: string,
    @UserId() userId: string,
    @Body() body: { note?: string },
  ) {
    return this.papers.approve(schoolId, id, userId, body?.note);
  }

  @Post(':schoolId/exam-papers/:id/request-changes')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  @AuditAction('EXAM_PAPER_CHANGES_REQUESTED', 'ExamPaper')
  requestChanges(
    @Param('schoolId') schoolId: string,
    @Param('id') id: string,
    @UserId() userId: string,
    @Body() body: { note: string },
  ) {
    return this.papers.requestChanges(schoolId, id, userId, body?.note);
  }
}
