import { Controller, Param, Post, UseGuards } from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { AuditAction } from '../../common/decorators/audit-action.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { SchoolsService } from './schools.service.js';

/** Teacher actions on student accounts in the classes they run. */
@Controller(['teacher', 'api/teacher'])
@UseGuards(RolesGuard)
export class TeacherStudentAccessController {
  constructor(private readonly schoolsService: SchoolsService) {}

  /**
   * New temporary password + printable slip for a student in one of the teacher's classes
   * (form teacher or assigned class). `studentId` = student user id or student profile id.
   */
  @Post('students/:studentId/reset-password')
  @Roles('TEACHER')
  @AuditAction('TEACHER_RESET_STUDENT_PASSWORD', 'User')
  resetStudentPassword(@Param('studentId') studentId: string, @CurrentUser() user: any) {
    return this.schoolsService.teacherResetStudentPassword(
      String(user?.schoolId || user?.activeTenantId || ''),
      String(user?.id || user?.sub || ''),
      studentId,
    );
  }
}
