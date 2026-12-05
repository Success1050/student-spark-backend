import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AssessmentsGradingService } from './assessments-grading.service.js';
import type {
  SaveGradeEntryInput,
  UpsertConfigInput,
} from './assessments-grading.service.js';
import { LiveRankingsService } from './live-rankings.service.js';
import type { LiveRankingScope } from './live-rankings.service.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { AuditAction } from '../../common/decorators/audit-action.decorator.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { TeacherClassScopeGuard } from '../../common/guards/teacher-class-scope.guard.js';
import { RequireSchoolModule } from '../../common/decorators/school-module.decorator.js';
import { SchoolModuleGuard } from '../../common/guards/school-module.guard.js';
import { RequireAdminPermission } from '../../common/decorators/admin-permission.decorator.js';
import { AdminPermissionGuard } from '../../common/guards/admin-permission.guard.js';

@Controller(['assessments-grading', 'api/assessments-grading'])
@UseGuards(RolesGuard, TeacherClassScopeGuard, SchoolModuleGuard, AdminPermissionGuard)
export class AssessmentsGradingController {
  constructor(
    private readonly gradingService: AssessmentsGradingService,
    private readonly liveRankingsService: LiveRankingsService,
  ) {}

  @Get('schools/:schoolId/live-rankings')
  @Roles('STUDENT', 'PARENT', 'TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getLiveRankings(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Query('scope') scope?: LiveRankingScope,
    @Query('termId') termId?: string,
    @Query('sessionId') sessionId?: string,
    @Query('classId') classId?: string,
    @Query('combinedKey') combinedKey?: string,
    @Query('subjectId') subjectId?: string,
    @Query('departmentId') departmentId?: string,
    @Query('unitId') unitId?: string,
    @Query('metricMode') metricMode?: 'SEMESTER_GPA' | 'CUMULATIVE_CGPA',
    @Query('levelCode') levelCode?: string,
  ) {
    return this.liveRankingsService.getLiveRankings(userId, schoolId, {
      scope,
      termId,
      sessionId,
      classId,
      combinedKey,
      subjectId,
      departmentId,
      unitId,
      metricMode,
      levelCode,
    });
  }

  @Get('schools/:schoolId/terms')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN', 'STUDENT', 'PARENT')
  getSchoolTerms(@Param('schoolId') schoolId: string) {
    return this.gradingService.ensureDefaultTerms(schoolId);
  }

  @Get('schools/:schoolId/analytics')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN', 'TEACHER')
  @RequireAdminPermission('RESULTS')
  getSessionTermAnalytics(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Query('sessionId') sessionId?: string,
    @Query('termId') termId?: string,
  ) {
    return this.gradingService.getSessionTermAnalytics(userId, schoolId, {
      sessionId,
      termId,
    });
  }

  @Post('schools/:schoolId/sessions')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('ACADEMIC_SESSION_CREATED', 'AcademicSession')
  @RequireAdminPermission('CLASSES')
  createSchoolSession(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Body() body: { name: string; makeCurrent?: boolean; customTerms?: string[] },
  ) {
    return this.gradingService.createSchoolSession(userId, schoolId, body);
  }

  @Post('schools/:schoolId/sessions/:sessionId/terms')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('ACADEMIC_TERM_CREATED', 'AcademicTerm')
  @RequireAdminPermission('CLASSES')
  createSchoolTerm(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Param('sessionId') sessionId: string,
    @Body() body: { name: string; makeCurrent?: boolean },
  ) {
    return this.gradingService.createSchoolTerm(
      userId,
      schoolId,
      sessionId,
      body,
    );
  }

  @Patch('schools/:schoolId/terms/:termId/activate')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('ACADEMIC_TERM_ACTIVATED', 'AcademicTerm')
  @RequireAdminPermission('CLASSES')
  activateSchoolTerm(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Param('termId') termId: string,
    @Body() body?: { closePreviousCurrent?: boolean },
  ) {
    return this.gradingService.setActiveTerm(
      userId,
      schoolId,
      termId,
      Boolean(body?.closePreviousCurrent),
    );
  }

  @Patch('schools/:schoolId/terms/:termId/status')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('ACADEMIC_TERM_STATUS_UPDATED', 'AcademicTerm')
  @RequireAdminPermission('CLASSES')
  updateSchoolTermStatus(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Param('termId') termId: string,
    @Body() body: { isEnabled?: boolean; isClosed?: boolean },
  ) {
    return this.gradingService.updateTermStatus(userId, schoolId, termId, body);
  }

  @Get('schools/:schoolId/calendar')
  @Roles('STUDENT', 'PARENT', 'TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getSchoolAcademicCalendar(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Query('termId') termId?: string,
  ) {
    return this.gradingService.getSchoolAcademicCalendar(
      userId,
      schoolId,
      termId,
    );
  }

  @Patch('schools/:schoolId/terms/:termId/dates')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('ACADEMIC_TERM_DATES_UPDATED', 'AcademicTerm')
  @RequireAdminPermission('CLASSES')
  updateTermCalendarDates(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Param('termId') termId: string,
    @Body()
    body: {
      startDate?: string | null;
      endDate?: string | null;
      nextTermResumesDate?: string | null;
    },
  ) {
    return this.gradingService.updateTermCalendarDates(
      userId,
      schoolId,
      termId,
      body,
    );
  }

  @Post('schools/:schoolId/terms/:termId/calendar-events')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('CALENDAR_EVENT_CREATED', 'SchoolCalendarEvent')
  @RequireAdminPermission('CLASSES')
  createCalendarEvent(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Param('termId') termId: string,
    @Body()
    body: {
      title: string;
      type?: 'HOLIDAY' | 'MID_TERM' | 'OTHER';
      startDate: string;
      endDate?: string;
      description?: string;
    },
  ) {
    return this.gradingService.createCalendarEvent(
      userId,
      schoolId,
      termId,
      body,
    );
  }

  @Patch('schools/:schoolId/calendar-events/:eventId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('CALENDAR_EVENT_UPDATED', 'SchoolCalendarEvent')
  @RequireAdminPermission('CLASSES')
  updateCalendarEvent(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Param('eventId') eventId: string,
    @Body()
    body: {
      title?: string;
      type?: 'HOLIDAY' | 'MID_TERM' | 'OTHER';
      startDate?: string;
      endDate?: string;
      description?: string | null;
    },
  ) {
    return this.gradingService.updateCalendarEvent(
      userId,
      schoolId,
      eventId,
      body,
    );
  }

  @Delete('schools/:schoolId/calendar-events/:eventId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('CALENDAR_EVENT_DELETED', 'SchoolCalendarEvent')
  @RequireAdminPermission('CLASSES')
  deleteCalendarEvent(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Param('eventId') eventId: string,
  ) {
    return this.gradingService.deleteCalendarEvent(userId, schoolId, eventId);
  }

  @Get('schools/:schoolId/config')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  getSchoolConfig(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
  ) {
    return this.gradingService.getSchoolAssessmentConfig(userId, schoolId);
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Patch('schools/:schoolId/config')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('SCHOOL_ASSESSMENT_CONFIG_UPDATED', 'AssessmentConfig')
  @RequireAdminPermission('RESULTS')
  updateSchoolConfig(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Body() body: UpsertConfigInput,
  ) {
    return this.gradingService.upsertSchoolAssessmentConfig(
      userId,
      schoolId,
      body,
    );
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Get('subjects/:subjectId/gradebook')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  getSubjectGradebook(
    @UserId() userId: string,
    @Param('subjectId') subjectId: string,
    @Query('termId') termId?: string,
  ) {
    return this.gradingService.getSubjectGradebook(userId, subjectId, termId);
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Patch('subjects/:subjectId/config')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('ASSESSMENT_CONFIG_UPDATED', 'AssessmentConfig')
  @RequireAdminPermission('RESULTS')
  updateConfig(
    @UserId() userId: string,
    @Param('subjectId') subjectId: string,
    @Body() body: UpsertConfigInput,
  ) {
    return this.gradingService.upsertAssessmentConfig(userId, subjectId, body);
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Post('subjects/:subjectId/grades')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('SUBJECT_GRADES_RECORDED', 'StudentSubjectGrade')
  @RequireAdminPermission('RESULTS')
  saveSubjectGrades(
    @UserId() userId: string,
    @Param('subjectId') subjectId: string,
    @Body() body: { termId?: string; entries: SaveGradeEntryInput[] },
  ) {
    return this.gradingService.saveSubjectGrades(userId, subjectId, body);
  }

  @RequireSchoolModule('CBT_ASSESSMENTS')
  @Post('subjects/:subjectId/import-cbt')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('CBT_SCORES_IMPORTED_TO_GRADEBOOK', 'StudentSubjectGrade')
  @RequireAdminPermission('RESULTS')
  importCbtScores(
    @UserId() userId: string,
    @Param('subjectId') subjectId: string,
    @Body()
    body: { quizId: string; targetComponentKey?: string; termId?: string },
  ) {
    return this.gradingService.importCbtScoresToGradebook(
      userId,
      subjectId,
      body,
    );
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Get('classes/:classId/broadsheet')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  getBroadsheet(
    @UserId() userId: string,
    @Param('classId') classId: string,
    @Query('termId') termId?: string,
  ) {
    return this.gradingService.computeClassBroadsheetAndPositions(
      classId,
      termId,
      userId,
    );
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Post('classes/:classId/publish')
  @Roles('SCHOOL_ADMIN', 'TEACHER', 'SUPER_ADMIN')
  @AuditAction('CLASS_RESULTS_PUBLISHED', 'TerminalReportCard')
  @RequireAdminPermission('RESULTS')
  publishResults(
    @UserId() userId: string,
    @Param('classId') classId: string,
    @Body() body: { termId?: string; published: boolean },
  ) {
    return this.gradingService.publishClassResults(userId, classId, body);
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Post('classes/:classId/students/:studentId/draft-remarks')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  draftStudentRemarks(
    @UserId() userId: string,
    @Param('classId') classId: string,
    @Param('studentId') studentId: string,
    @Body()
    body: {
      termId?: string;
      tone?: 'ENCOURAGING' | 'FORMAL' | 'CONSTRUCTIVE';
      saveImmediately?: boolean;
    },
  ) {
    return this.gradingService.draftStudentReportCardRemarks(
      userId,
      classId,
      studentId,
      body || {},
    );
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Patch('classes/:classId/students/:studentId/remarks')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('REPORT_CARD_REMARKS_UPDATED', 'TerminalReportCard')
  @RequireAdminPermission('RESULTS')
  updateStudentRemarks(
    @UserId() userId: string,
    @Param('classId') classId: string,
    @Param('studentId') studentId: string,
    @Body()
    body: {
      termId?: string;
      teacherRemark?: string | null;
      principalRemark?: string | null;
    },
  ) {
    return this.gradingService.updateStudentReportCardRemarks(
      userId,
      classId,
      studentId,
      body,
    );
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Post('classes/:classId/draft-all-remarks')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('BULK_AI_REMARKS_DRAFTED', 'TerminalReportCard')
  @RequireAdminPermission('RESULTS')
  draftAllClassRemarks(
    @UserId() userId: string,
    @Param('classId') classId: string,
    @Body()
    body: {
      termId?: string;
      overwriteExisting?: boolean;
      tone?: 'ENCOURAGING' | 'FORMAL' | 'CONSTRUCTIVE';
    },
  ) {
    return this.gradingService.draftAllMissingClassRemarks(
      userId,
      classId,
      body || {},
    );
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Get('classes/:classId/traits')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  getClassTraits(
    @UserId() userId: string,
    @Param('classId') classId: string,
    @Query('termId') termId?: string,
  ) {
    return this.gradingService.getClassTraitRatings(userId, classId, termId);
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Patch('classes/:classId/students/:studentId/traits')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('STUDENT_TRAITS_UPDATED', 'TerminalReportCard')
  @RequireAdminPermission('RESULTS')
  updateStudentTraits(
    @UserId() userId: string,
    @Param('classId') classId: string,
    @Param('studentId') studentId: string,
    @Body()
    body: {
      termId?: string;
      ratings: Record<string, string>;
      daysPresent?: number | null;
      daysLate?: number | null;
      daysAbsent?: number | null;
      daysExcused?: number | null;
      teacherRemark?: string | null;
    },
  ) {
    return this.gradingService.updateStudentTraitRatings(
      userId,
      classId,
      studentId,
      body,
    );
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Get('classes/:classId/students/:studentId/report-card')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  getStudentClassReportCard(
    @UserId() userId: string,
    @Param('classId') classId: string,
    @Param('studentId') studentId: string,
    @Query('termId') termId?: string,
  ) {
    return this.gradingService.getStudentReportCardForClass(
      userId,
      classId,
      studentId,
      termId,
    );
  }

  @RequireSchoolModule('AUTO_GRADING_REPORT_CARDS')
  @Get('student/my-grades')
  @Roles('STUDENT', 'PARENT', 'TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getMyGrades(
    @UserId() userId: string,
    @Query('termId') termId?: string,
    @Query('studentId') studentId?: string,
  ) {
    return this.gradingService.getStudentGradesSummary(userId, termId, studentId);
  }
}
