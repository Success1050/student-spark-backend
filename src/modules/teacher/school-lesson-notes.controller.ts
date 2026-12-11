import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { TeacherService } from './teacher.service.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { TenantGuard } from '../../common/guards/tenant.guard.js';
import { RequireAdminPermission } from '../../common/decorators/admin-permission.decorator.js';
import { AdminPermissionGuard } from '../../common/guards/admin-permission.guard.js';

/**
 * Read-only lesson notes history for school admins. Every query is scoped to note.schoolId =
 * :schoolId, and TenantGuard makes sure :schoolId is the caller's own school (SUPER_ADMIN excepted).
 * Students, parents and teachers can't use it.
 */
@Controller(['schools', 'api/schools'])
@UseGuards(TenantGuard, RolesGuard, AdminPermissionGuard)
export class SchoolLessonNotesController {
  constructor(private readonly teacherService: TeacherService) {}

  /** GET /schools/:schoolId/lesson-notes?classId&subjectId&teacherId&termId&sessionId&search&take&skip */
  @Get(':schoolId/lesson-notes')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  listLessonNotes(
    @Param('schoolId') schoolId: string,
    @Query('classId') classId?: string,
    @Query('subjectId') subjectId?: string,
    @Query('teacherId') teacherId?: string,
    @Query('termId') termId?: string,
    @Query('sessionId') sessionId?: string,
    @Query('search') search?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.teacherService.listSchoolLessonNotes(schoolId, {
      classId,
      subjectId,
      teacherId,
      termId,
      sessionId,
      search,
      take: take ? Number(take) : undefined,
      skip: skip ? Number(skip) : undefined,
    });
  }

  /** GET /schools/:schoolId/lesson-notes/:noteId — full content of one note */
  @Get(':schoolId/lesson-notes/:noteId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  getLessonNote(@Param('schoolId') schoolId: string, @Param('noteId') noteId: string) {
    return this.teacherService.getSchoolLessonNote(schoolId, noteId);
  }
}
