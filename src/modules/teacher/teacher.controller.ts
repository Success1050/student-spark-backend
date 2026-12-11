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
import { TeacherService } from './teacher.service.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { AuditAction } from '../../common/decorators/audit-action.decorator.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { TeacherClassScopeGuard } from '../../common/guards/teacher-class-scope.guard.js';
import { RequireSchoolModule } from '../../common/decorators/school-module.decorator.js';
import { SchoolModuleGuard } from '../../common/guards/school-module.guard.js';

@Controller(['teacher', 'api/teacher'])
@UseGuards(RolesGuard, TeacherClassScopeGuard, SchoolModuleGuard)
export class TeacherController {
  constructor(private readonly teacherService: TeacherService) {}

  /**
   * GET /teacher/dashboard
   */
  @Get('dashboard')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getDashboard(@UserId() userId: string) {
    return this.teacherService.getTeacherDashboard(userId);
  }

  /**
   * GET /teacher/profile
   */
  @Get('profile')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getProfile(@UserId() userId: string) {
    return this.teacherService.getTeacherProfile(userId);
  }

  /**
   * PATCH /teacher/profile
   */
  @Patch('profile')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('UPDATE_TEACHER_PROFILE', 'TeacherProfile')
  updateProfile(
    @UserId() userId: string,
    @Body()
    body: {
      title?: string;
      specialization?: string;
      fullName?: string;
    },
  ) {
    return this.teacherService.updateTeacherProfile(userId, body);
  }

  /**
   * GET /teacher/courses
   */
  @Get('courses')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getAssignedCourses(@UserId() userId: string) {
    return this.teacherService.getAssignedCourses(userId);
  }

  /**
   * GET /teacher/classes
   */
  @Get('classes')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getAssignedClasses(@UserId() userId: string) {
    return this.teacherService.getAssignedClasses(userId);
  }

  /**
   * GET /teacher/roster
   */
  @Get('roster')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getEnrolledRoster(
    @UserId() userId: string,
    @Query('subjectId') subjectId?: string,
    @Query('classId') classId?: string,
    @Query('search') search?: string,
  ) {
    return this.teacherService.getEnrolledRoster(userId, {
      subjectId,
      classId,
      search,
    });
  }

  /**
   * GET /teacher/roster/:studentId/record
   * Comprehensive sectioned & tabbed student academic record
   */
  @Get('roster/:studentId/record')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getStudentRecord(
    @UserId() userId: string,
    @Param('studentId') studentId: string,
    @Query('termId') termId?: string,
  ) {
    return this.teacherService.getStudentDetailedRecord(userId, studentId, termId);
  }

  /**
   * GET /teacher/notes
   */
  @RequireSchoolModule('CLASS_NOTES')
  @Get('notes')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getTeacherNotes(
    @UserId() userId: string,
    @Query('subjectId') subjectId?: string,
    @Query('termId') termId?: string,
    @Query('sessionId') sessionId?: string,
    @Query('withMeta') withMeta?: string,
  ) {
    // Notes have no termId: term/session filters by the note's createdAt date. Without withMeta the
    // response stays a plain array (older apps); withMeta=1 returns { notes, termFilterApplied, termFilterIgnored }.
    if (termId || sessionId || withMeta === '1' || withMeta === 'true') {
      return this.teacherService
        .getTeacherNotesWithMeta(userId, { subjectId, termId, sessionId })
        .then((r) => (withMeta === '1' || withMeta === 'true' ? r : r.notes));
    }
    return this.teacherService.getTeacherNotes(userId, subjectId);
  }

  /**
   * POST /teacher/notes
   */
  @RequireSchoolModule('CLASS_NOTES')
  @Post('notes')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('CLASS_NOTE_DISTRIBUTED', 'Note')
  createTeacherNote(
    @UserId() userId: string,
    @Body()
    body: {
      title: string;
      summary?: string;
      courseCode: string;
      subjectId: string;
      classId: string;
      listsOfTopic?: string[];
      color?: string;
      fileUrl?: string;
      fileBase64?: string;
      fileName?: string;
      mimeType?: string;
      fileSize?: number;
      alsoPostToClassHandouts?: boolean;
    },
  ) {
    return this.teacherService.createTeacherNote(userId, body);
  }

  /**
   * POST /teacher/notes/generate
   */
  @RequireSchoolModule('CLASS_NOTES')
  @Post('notes/generate')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('CLASS_NOTE_GENERATED', 'Note')
  generateTeacherNoteDraft(
    @UserId() userId: string,
    @Body()
    body: {
      subjectId: string;
      topic: string;
      mode?: 'FULL_NOTE' | 'SUMMARIZE';
      sourceTextOrHints?: string;
    },
  ) {
    return this.teacherService.generateTeacherNoteDraft(userId, body);
  }

  /**
   * PATCH /teacher/notes/:id
   */
  @RequireSchoolModule('CLASS_NOTES')
  @Patch('notes/:id')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('CLASS_NOTE_UPDATED', 'Note')
  updateTeacherNote(
    @UserId() userId: string,
    @Param('id') id: string,
    @Body()
    body: {
      title?: string;
      summary?: string;
      listsOfTopic?: string[];
      alsoPostToClassHandouts?: boolean;
    },
  ) {
    return this.teacherService.updateTeacherNote(userId, id, body);
  }

  /**
   * DELETE /teacher/notes/:id
   */
  @RequireSchoolModule('CLASS_NOTES')
  @Delete('notes/:id')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('CLASS_NOTE_DELETED', 'Note')
  deleteTeacherNote(@UserId() userId: string, @Param('id') id: string) {
    return this.teacherService.deleteTeacherNote(userId, id);
  }

  /**
   * GET /teacher/schemes
   */
  @Get('schemes')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  listSchemes(
    @UserId() userId: string,
    @Query('subjectId') subjectId?: string,
  ) {
    return this.teacherService.listTeacherSchemes(userId, subjectId);
  }

  /**
   * POST /teacher/schemes/parse
   */
  @Post('schemes/parse')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  parseScheme(
    @UserId() userId: string,
    @Body()
    body: {
      subjectId: string;
      termLabel?: string;
      rawText?: string;
      fileBase64?: string;
      fileName?: string;
      mimeType?: string;
    },
  ) {
    return this.teacherService.parseSchemeOfWork(userId, body);
  }

  /**
   * POST /teacher/schemes
   */
  @Post('schemes')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('TEACHER_SCHEME_SAVED', 'TeacherSchemeOfWork')
  saveScheme(
    @UserId() userId: string,
    @Body()
    body: {
      id?: string;
      subjectId: string;
      termLabel?: string;
      title?: string;
      rawText?: string;
      weeks: Array<{
        weekNumber: number;
        weekLabel?: string;
        topic: string;
        subtopics?: string[];
        objectives?: string[];
        noteId?: string | null;
      }>;
    },
  ) {
    return this.teacherService.saveTeacherScheme(userId, body);
  }

  /**
   * DELETE /teacher/schemes/:id
   */
  @Delete('schemes/:id')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('TEACHER_SCHEME_DELETED', 'TeacherSchemeOfWork')
  deleteScheme(@UserId() userId: string, @Param('id') id: string) {
    return this.teacherService.deleteTeacherScheme(userId, id);
  }

  /**
   * GET /teacher/cbt
   */
  @RequireSchoolModule('CBT_ASSESSMENTS')
  @Get('cbt')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getTeacherCBTs(
    @UserId() userId: string,
    @Query('subjectId') subjectId?: string,
  ) {
    return this.teacherService.getTeacherCBTs(userId, subjectId);
  }

  /**
   * POST /teacher/cbt/generate-questions
   * AI-generate CBT MCQs from uploaded note file (PDF/DOCX/TXT), existing course note, or pasted text
   */
  @RequireSchoolModule('CBT_ASSESSMENTS')
  @Post('cbt/generate-questions')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  generateCBTQuestions(
    @UserId() userId: string,
    @Body()
    body: {
      subjectId: string;
      noteId?: string;
      noteText?: string;
      fileBase64?: string;
      fileName?: string;
      mimeType?: string;
      questionCount?: number;
      difficulty?: 'EASY' | 'MEDIUM' | 'HARD' | 'MIXED';
      includeExplanations?: boolean;
    },
  ) {
    return this.teacherService.generateCbtQuestionsFromNote(userId, body);
  }

  /**
   * POST /teacher/cbt
   */
  @RequireSchoolModule('CBT_ASSESSMENTS')
  @Post('cbt')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('CBT_ASSESSMENT_PUBLISHED', 'Quiz')
  createTeacherCBT(
    @UserId() userId: string,
    @Body()
    body: {
      title: string;
      courseCode: string;
      subjectId: string;
      classId: string;
      timeLimitMinutes?: number;
      totalPossibleMarks?: number;
      dueDate?: string;
      questions: Array<{
        question: string;
        options: string[];
        correctAnswer: string | number;
        explanation?: string;
      }>;
    },
  ) {
    return this.teacherService.createTeacherCBT(userId, body);
  }

  /**
   * GET /teacher/cbt/:id/submissions
   */
  @RequireSchoolModule('CBT_ASSESSMENTS')
  @Get('cbt/:id/submissions')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getCBTSubmissions(@UserId() userId: string, @Param('id') id: string) {
    return this.teacherService.getCBTSubmissions(userId, id);
  }

  /**
   * POST /teacher/cbt/:id/submit
   * Student endpoint to submit CBT score
   */
  @RequireSchoolModule('CBT_ASSESSMENTS')
  @Post('cbt/:id/submit')
  @Roles('STUDENT', 'TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('CBT_ASSESSMENT_SUBMITTED', 'CbtSubmission')
  submitCBT(
    @UserId() studentId: string,
    @Param('id') quizId: string,
    @Body()
    body: {
      score: number;
      percentage: number;
      totalMarks: number;
      totalPossibleMarks: number;
      answersJson?: any;
    },
  ) {
    return this.teacherService.submitCBT(studentId, quizId, body);
  }

  /**
   * GET /teacher/student/assessments
   * Student endpoint to fetch class notes and CBT quizzes
   */
  @RequireSchoolModule('CBT_ASSESSMENTS')
  @Get('student/assessments')
  @Roles('STUDENT', 'TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  getStudentAssessments(@UserId() studentId: string) {
    return this.teacherService.getStudentAssessments(studentId);
  }
}
