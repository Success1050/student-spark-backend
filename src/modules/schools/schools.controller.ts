import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { SchoolsService } from './schools.service.js';
import { Public } from '../../common/decorators/public.decorator.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { AuditAction } from '../../common/decorators/audit-action.decorator.js';
import { TenantGuard } from '../../common/guards/tenant.guard.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { RequireAdminPermission } from '../../common/decorators/admin-permission.decorator.js';
import { AdminPermissionGuard } from '../../common/guards/admin-permission.guard.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { SchoolAdminsService, type AdminActor } from './school-admins.service.js';
import { SchoolBulkImportService } from './school-bulk-import.service.js';

/** Who is calling (for checks that depend on the target member). */
function actorOf(user: any): AdminActor {
  return { userId: String(user?.id || user?.sub || ''), role: user?.role, membershipId: user?.membershipId };
}

@Controller(['schools', 'api/schools'])
@UseGuards(AdminPermissionGuard)
export class SchoolsController {
  constructor(
    private readonly schoolsService: SchoolsService,
    private readonly schoolAdmins: SchoolAdminsService,
    private readonly bulkImports: SchoolBulkImportService,
  ) {}

  @Public()
  @Get('lookup/:code')
  lookupSchool(@Param('code') code: string) {
    return this.schoolsService.lookupSchool(code);
  }

  @Public()
  @Get(':schoolId/terminology')
  getSchoolTerminology(@Param('schoolId') schoolId: string) {
    return this.schoolsService.getSchoolTerminology(schoolId);
  }

  @Get(':schoolId/dashboard')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN', 'SCHOOL_FINANCE')
  @UseGuards(TenantGuard, RolesGuard)
  getDashboard(@Param('schoolId') schoolId: string) {
    return this.schoolsService.getSchoolPortalDashboard(schoolId);
  }

  @Post(':schoolId/reveal-secret')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('REVEAL_INSTITUTION_SECRET', 'School')
  @RequireAdminPermission('SETTINGS')
  revealMasterSecret(
    @Param('schoolId') schoolId: string,
    @UserId() userId: string,
    @Body('adminPassword') adminPassword: string,
  ) {
    return this.schoolsService.revealMasterSecret(schoolId, userId, adminPassword);
  }

  // ============================================================================
  // HIERARCHY ENGINE
  // ============================================================================

  @Get(':schoolId/hierarchy')
  @UseGuards(TenantGuard)
  getHierarchy(@Param('schoolId') schoolId: string) {
    return this.schoolsService.getSchoolHierarchy(schoolId);
  }

  @Post(':schoolId/hierarchy/academic-unit')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('CREATE_ACADEMIC_UNIT', 'AcademicUnit')
  @RequireAdminPermission('CLASSES')
  createAcademicUnit(
    @Param('schoolId') schoolId: string,
    @Body() dto: { name: string; code: string; unitType?: string; description?: string },
  ) {
    return this.schoolsService.createAcademicUnit(schoolId, dto);
  }

  @Patch(':schoolId/hierarchy/academic-unit/:unitId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('UPDATE_ACADEMIC_UNIT', 'AcademicUnit')
  @RequireAdminPermission('CLASSES')
  updateAcademicUnit(
    @Param('schoolId') schoolId: string,
    @Param('unitId') unitId: string,
    @Body() dto: { name?: string; code?: string; unitType?: string; description?: string },
  ) {
    return this.schoolsService.updateAcademicUnit(schoolId, unitId, dto);
  }

  @Delete(':schoolId/hierarchy/academic-unit/:unitId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('DELETE_ACADEMIC_UNIT', 'AcademicUnit')
  @RequireAdminPermission('CLASSES')
  deleteAcademicUnit(
    @Param('schoolId') schoolId: string,
    @Param('unitId') unitId: string,
  ) {
    return this.schoolsService.deleteAcademicUnit(schoolId, unitId);
  }

  @Post(':schoolId/hierarchy/department')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('CREATE_DEPARTMENT', 'Department')
  @RequireAdminPermission('CLASSES')
  createDepartment(
    @Param('schoolId') schoolId: string,
    @Body() dto: { name: string; code: string; unitId?: string },
  ) {
    return this.schoolsService.createDepartment(schoolId, dto);
  }

  @Patch(':schoolId/hierarchy/department/:deptId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('UPDATE_DEPARTMENT', 'Department')
  @RequireAdminPermission('CLASSES')
  updateDepartment(
    @Param('schoolId') schoolId: string,
    @Param('deptId') deptId: string,
    @Body() dto: { name?: string; code?: string; unitId?: string | null },
  ) {
    return this.schoolsService.updateDepartment(schoolId, deptId, dto);
  }

  @Delete(':schoolId/hierarchy/department/:deptId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('DELETE_DEPARTMENT', 'Department')
  @RequireAdminPermission('CLASSES')
  deleteDepartment(
    @Param('schoolId') schoolId: string,
    @Param('deptId') deptId: string,
  ) {
    return this.schoolsService.deleteDepartment(schoolId, deptId);
  }

  @Post(':schoolId/hierarchy/class')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('CREATE_CLASS', 'SchoolClass')
  @RequireAdminPermission('CLASSES')
  createSchoolClass(
    @Param('schoolId') schoolId: string,
    @Body()
    dto: {
      name: string;
      levelCode?: string;
      departmentId?: string;
      termOrSemester?: string;
      subjects?: Array<{
        name: string;
        courseCode?: string;
        creditUnits?: number | null;
        departmentId?: string;
      }>;
    },
  ) {
    return this.schoolsService.createSchoolClass(schoolId, dto);
  }

  @Get(':schoolId/hierarchy/class/:classId/details')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN', 'TEACHER')
  @UseGuards(TenantGuard, RolesGuard)
  getSchoolClassDetails(
    @Param('schoolId') schoolId: string,
    @Param('classId') classId: string,
  ) {
    return this.schoolsService.getSchoolClassDetails(schoolId, classId);
  }

  @Patch(':schoolId/hierarchy/class/:classId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('UPDATE_CLASS', 'SchoolClass')
  @RequireAdminPermission('CLASSES')
  updateSchoolClass(
    @Param('schoolId') schoolId: string,
    @Param('classId') classId: string,
    @Body()
    dto: {
      name?: string;
      levelCode?: string;
      departmentId?: string | null;
      termOrSemester?: string;
    },
  ) {
    return this.schoolsService.updateSchoolClass(schoolId, classId, dto);
  }

  @Delete(':schoolId/hierarchy/class/:classId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('DELETE_CLASS', 'SchoolClass')
  @RequireAdminPermission('CLASSES')
  deleteSchoolClass(
    @Param('schoolId') schoolId: string,
    @Param('classId') classId: string,
  ) {
    return this.schoolsService.deleteSchoolClass(schoolId, classId);
  }

  @Post(':schoolId/hierarchy/class/:classId/subjects')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('ASSIGN_CLASS_SUBJECTS', 'SchoolClass')
  @RequireAdminPermission('CLASSES')
  assignSubjectsToClass(
    @Param('schoolId') schoolId: string,
    @Param('classId') classId: string,
    @Body()
    dto: {
      subjects: Array<{
        name: string;
        courseCode?: string;
        creditUnits?: number | null;
        departmentId?: string;
        minAttendancePercent?: number;
      }>;
    },
  ) {
    return this.schoolsService.assignSubjectsToClass(schoolId, classId, dto);
  }

  @Post(':schoolId/hierarchy/subject')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('CREATE_SUBJECT', 'SchoolSubject')
  @RequireAdminPermission('CLASSES')
  createSchoolSubject(
    @Param('schoolId') schoolId: string,
    @Body()
    dto: {
      name: string;
      courseCode?: string;
      creditUnits?: number | null;
      classId?: string;
      classIds?: string[];
      departmentId?: string;
      minAttendancePercent?: number;
    },
  ) {
    return this.schoolsService.createSchoolSubject(schoolId, dto);
  }

  @Patch(':schoolId/hierarchy/subject/:subjectId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('UPDATE_SUBJECT', 'SchoolSubject')
  @RequireAdminPermission('CLASSES')
  updateSchoolSubject(
    @Param('schoolId') schoolId: string,
    @Param('subjectId') subjectId: string,
    @Body()
    dto: {
      name?: string;
      courseCode?: string;
      creditUnits?: number | null;
      classId?: string;
      departmentId?: string | null;
      minAttendancePercent?: number;
    },
  ) {
    return this.schoolsService.updateSchoolSubject(schoolId, subjectId, dto);
  }

  @Delete(':schoolId/hierarchy/subject/:subjectId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('DELETE_SUBJECT', 'SchoolSubject')
  @RequireAdminPermission('CLASSES')
  deleteSchoolSubject(
    @Param('schoolId') schoolId: string,
    @Param('subjectId') subjectId: string,
  ) {
    return this.schoolsService.deleteSchoolSubject(schoolId, subjectId);
  }

  // ============================================================================
  // STAFF & TEACHER PROVISIONING
  // ============================================================================

  @Get(':schoolId/staff')
  @UseGuards(TenantGuard)
  getStaff(@Param('schoolId') schoolId: string) {
    return this.schoolsService.getSchoolStaff(schoolId);
  }

  @Get(':schoolId/staff/:staffId')
  @UseGuards(TenantGuard)
  @RequireAdminPermission('STAFF')
  getStaffDetails(
    @Param('schoolId') schoolId: string,
    @Param('staffId') staffId: string,
  ) {
    return this.schoolsService.getSchoolStaffDetails(schoolId, staffId);
  }

  /** Seats used vs the plan's student / staff limits. */
  @Get(':schoolId/seats')
  @Roles('SCHOOL_ADMIN', 'SCHOOL_FINANCE', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  getSeatUsage(@Param('schoolId') schoolId: string) {
    return this.schoolsService.getSeatUsage(schoolId);
  }

  /** Issue a new temporary password for a staff member / student and return a fresh login slip. */
  @Post(':schoolId/members/:userId/reset-password')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('RESET_MEMBER_PASSWORD', 'User')
  async resetMemberPassword(
    @Param('schoolId') schoolId: string,
    @Param('userId') userId: string,
    @CurrentUser() user: any,
  ) {
    await this.schoolAdmins.assertCanManageMember(schoolId, actorOf(user), userId);
    return this.schoolsService.resetMemberPassword(schoolId, userId);
  }

  @Post(':schoolId/staff')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('CREATE_STAFF', 'TeacherProfile')
  @RequireAdminPermission('STAFF')
  async createStaff(
    @Param('schoolId') schoolId: string,
    @Body()
    dto: {
      fullName: string;
      staffId?: string;
      role?: string;
      email?: string;
      title?: string;
      departmentId?: string;
      specialization?: string;
      educationLevel?: string;
      qualificationDetails?: string;
      phoneNumber?: string;
      gender?: string;
      address?: string;
      employmentType?: string;
      yearsOfExperience?: number | string | null;
      dateHired?: string;
      handlesAllSubjects?: boolean;
      formClassIds?: string[];
      assignedClassIds?: string[];
      assignedSubjectIds?: string[];
    },
    @CurrentUser() user: any,
  ) {
    await this.schoolAdmins.assertCanCreateStaffRole(schoolId, actorOf(user), dto?.role);
    return this.schoolsService.createSchoolStaff(schoolId, dto);
  }

  /**
   * Bulk-add teachers (max 500). Body { teachers: [{ fullName, email?, phoneNumber?, staffId?, title?,
   * gender?, employmentType?, sourceRow? }], background? }. background: true queues a job and returns
   * { success, queued, jobId, job }; otherwise (older apps) imports now and returns { success, created, slips, errors }.
   */
  @Post(':schoolId/staff/bulk-import')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('BULK_IMPORT_STAFF', 'TeacherProfile')
  @RequireAdminPermission('STAFF')
  async bulkImportStaff(
    @Param('schoolId') schoolId: string,
    @Body()
    dto: {
      teachers: Array<{
        fullName: string;
        email?: string;
        phoneNumber?: string;
        staffId?: string;
        title?: string;
        gender?: string;
        employmentType?: string;
        sourceRow?: number;
      }>;
      background?: boolean;
    },
    @CurrentUser() user: any,
  ) {
    await this.schoolAdmins.assertCanCreateStaffRole(schoolId, actorOf(user), 'TEACHER');
    if (dto?.background === true) {
      return this.bulkImports.enqueueStaff(schoolId, actorOf(user).userId, dto?.teachers || []);
    }
    return this.schoolsService.bulkImportStaff(schoolId, { teachers: dto?.teachers || [] });
  }

  @Patch(':schoolId/staff/:staffId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('UPDATE_STAFF', 'TeacherProfile')
  @RequireAdminPermission('STAFF')
  updateStaff(
    @Param('schoolId') schoolId: string,
    @Param('staffId') staffId: string,
    @Body()
    dto: {
      fullName?: string;
      email?: string;
      title?: string;
      departmentId?: string | null;
      specialization?: string | null;
      educationLevel?: string | null;
      qualificationDetails?: string | null;
      phoneNumber?: string | null;
      gender?: string | null;
      address?: string | null;
      employmentType?: string | null;
      yearsOfExperience?: number | string | null;
      dateHired?: string | null;
      handlesAllSubjects?: boolean;
    },
  ) {
    return this.schoolsService.updateSchoolStaff(schoolId, staffId, dto);
  }

  @Post(':schoolId/staff/:staffId/assignments')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('ASSIGN_STAFF_COURSES', 'TeacherProfile')
  @RequireAdminPermission('STAFF')
  assignTeacherCourses(
    @Param('schoolId') schoolId: string,
    @Param('staffId') staffId: string,
    @Body()
    dto: {
      classIds?: string[];
      subjectIds?: string[];
      formClassIds?: string[];
      handlesAllSubjects?: boolean;
    },
  ) {
    return this.schoolsService.assignTeacherCourses(schoolId, staffId, dto);
  }

  // ============================================================================
  // STUDENT PROVISIONING & BULK CSV IMPORT
  // ============================================================================

  @Get(':schoolId/students')
  @UseGuards(TenantGuard)
  getStudents(
    @Req() req: any,
    @Param('schoolId') schoolId: string,
    @Query('departmentId') departmentId?: string,
    @Query('classId') classId?: string,
    @Query('search') search?: string,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    // Parent link codes let someone attach themselves as a child's parent: admins only.
    const role = String(req?.user?.role || '');
    return this.schoolsService.getSchoolStudents(schoolId, {
      departmentId,
      classId,
      search,
      page,
      limit,
      includeParentCodes: role === 'SCHOOL_ADMIN' || role === 'SUPER_ADMIN',
    });
  }

  @Post(':schoolId/students')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('CREATE_STUDENT', 'StudentProfile')
  @RequireAdminPermission('STUDENTS')
  createStudent(
    @Param('schoolId') schoolId: string,
    @Body()
    dto: {
      fullName: string;
      matricOrAdmissionNo?: string;
      email?: string;
      departmentId?: string;
      classId?: string;
      level?: string;
      age?: number | string | null;
      guardianName?: string;
      guardianRelationship?: string;
      guardianEmail?: string;
      guardianPhone?: string;
    },
  ) {
    return this.schoolsService.createSchoolStudent(schoolId, dto);
  }

  @Patch(':schoolId/students/:studentProfileId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('UPDATE_STUDENT', 'StudentProfile')
  @RequireAdminPermission('STUDENTS')
  updateStudent(
    @Param('schoolId') schoolId: string,
    @Param('studentProfileId') studentProfileId: string,
    @Body()
    dto: {
      fullName?: string;
      matricOrAdmissionNo?: string;
      email?: string;
      classId?: string | null;
      departmentId?: string | null;
      level?: string;
      age?: number | string | null;
      guardianName?: string | null;
      guardianRelationship?: string | null;
      guardianEmail?: string | null;
      guardianPhone?: string | null;
    },
  ) {
    return this.schoolsService.updateSchoolStudent(schoolId, studentProfileId, dto);
  }

  @Patch(':schoolId/students/:studentProfileId/assignment')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('ASSIGN_STUDENT_CLASS', 'StudentProfile')
  @RequireAdminPermission('STUDENTS')
  assignStudentClass(
    @Param('schoolId') schoolId: string,
    @Param('studentProfileId') studentProfileId: string,
    @Body()
    dto: {
      classId?: string | null;
      departmentId?: string | null;
      level?: string;
    },
  ) {
    return this.schoolsService.assignStudentClass(schoolId, studentProfileId, dto);
  }

  /** New parent link code for a student (the old code stops working). Returns { parentLinkCode }. */
  @Post(':schoolId/students/:studentId/parent-code/regenerate')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('REGENERATE_PARENT_LINK_CODE', 'StudentProfile')
  @RequireAdminPermission('STUDENTS')
  regenerateParentLinkCode(
    @Param('schoolId') schoolId: string,
    @Param('studentId') studentId: string,
  ) {
    return this.schoolsService.regenerateParentLinkCode(schoolId, studentId);
  }

  @Post(':schoolId/students/parse-import-file')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 25 * 1024 * 1024 },
    }),
  )
  @RequireAdminPermission('STUDENTS')
  parseStudentImportFile(
    @Param('schoolId') schoolId: string,
    @UploadedFile() file?: { buffer?: Buffer; originalname?: string; mimetype?: string },
    @Body()
    body?: {
      fileBase64?: string;
      fileName?: string;
      mimeType?: string;
      rawText?: string;
    },
  ) {
    return this.schoolsService.parseStudentImportFile(schoolId, file, body);
  }

  /**
   * Classes / departments in an import file that don't exist yet, with up to 3 similar existing ones.
   * Body { rows: [{ className?, departmentName? }] }.
   */
  @Post(':schoolId/students/import-preview')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @RequireAdminPermission('STUDENTS')
  previewStudentImport(
    @Param('schoolId') schoolId: string,
    @Body() dto: { rows?: Array<{ className?: string; departmentName?: string; departmentCode?: string }> },
  ) {
    return this.schoolsService.previewStudentImport(schoolId, dto);
  }

  /**
   * background: true queues a job ({ success, queued, jobId, job }); otherwise (older apps) imports now
   * ({ success, totalSubmitted, createdCount, failedCount, credentialSlips, errors }).
   * classMappings / departmentMappings: raw name as typed -> existing id or 'CREATE'.
   */
  @Post(':schoolId/students/bulk-import')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('BULK_IMPORT_STUDENTS', 'StudentProfile')
  @RequireAdminPermission('STUDENTS')
  bulkImportStudents(
    @Param('schoolId') schoolId: string,
    @Body()
    dto: {
      students: Array<{
        fullName: string;
        matricOrAdmissionNo: string;
        email?: string;
        departmentId?: string;
        departmentCode?: string;
        departmentName?: string;
        classId?: string;
        className?: string;
        level?: string;
        age?: number | string | null;
        guardianName?: string;
        guardianRelationship?: string;
        guardianEmail?: string;
        guardianPhone?: string;
        sourceRow?: number;
      }>;
      background?: boolean;
      classMappings?: Record<string, string>;
      departmentMappings?: Record<string, string>;
    },
    @CurrentUser() user: any,
  ) {
    const mappings = { classMappings: dto?.classMappings, departmentMappings: dto?.departmentMappings };
    if (dto?.background === true) {
      return this.bulkImports.enqueueStudents(schoolId, actorOf(user).userId, dto?.students || [], mappings);
    }
    return this.schoolsService.bulkImportStudents(schoolId, { students: dto?.students || [], ...mappings });
  }

  /** List recent background bulk import jobs (only the kinds this admin may manage). */
  @Get(':schoolId/bulk-imports')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  async listBulkImportJobs(
    @Req() req: any,
    @Param('schoolId') schoolId: string,
    @Query('kind') kind?: string,
  ) {
    return this.bulkImports.listJobs(schoolId, kind, await this.bulkImports.allowedKinds(req));
  }

  /** Live progress, failed rows and login slips (kept 7 days) for one job. Needs STUDENTS / STAFF by kind. */
  @Get(':schoolId/bulk-imports/:jobId')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  async getBulkImportJob(
    @Req() req: any,
    @Param('schoolId') schoolId: string,
    @Param('jobId') jobId: string,
  ) {
    await this.bulkImports.assertCanAccessJob(req, schoolId, jobId);
    return this.bulkImports.getJobDetail(schoolId, jobId);
  }

  /**
   * Retry failed rows in a new background job. Body { mode?: 'RETRYABLE' | 'ALL', rows?: [{ row, data }] }
   * (rows replaces those rows' input first). 409 if the job is running or the rows were already retried.
   */
  @Post(':schoolId/bulk-imports/:jobId/retry')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('RETRY_BULK_IMPORT', 'SchoolBulkImportJob')
  async retryBulkImportJob(
    @Req() req: any,
    @Param('schoolId') schoolId: string,
    @Param('jobId') jobId: string,
    @Body() dto: { mode?: 'RETRYABLE' | 'ALL'; rows?: Array<{ row: number; data: Record<string, any> }> },
    @CurrentUser() user: any,
  ) {
    const kind = await this.bulkImports.assertCanAccessJob(req, schoolId, jobId);
    if (kind === 'STAFF') {
      await this.schoolAdmins.assertCanCreateStaffRole(schoolId, actorOf(user), 'TEACHER');
    }
    return this.bulkImports.retryJob(
      schoolId,
      jobId,
      actorOf(user).userId,
      dto?.mode === 'ALL' ? 'ALL' : 'RETRYABLE',
      Array.isArray(dto?.rows) ? dto.rows : undefined,
    );
  }

  // ============================================================================
  // SETTINGS
  // ============================================================================

  // ============================================================================
  // PROFILE IMAGES: school logo + member (student / staff / admin) photos
  // ============================================================================

  /** Upload / replace the school logo (multipart field "file"; JPEG/PNG/WEBP <= 5 MB). */
  @Post(':schoolId/logo')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('UPDATE_SCHOOL_LOGO', 'School')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  @RequireAdminPermission('SETTINGS')
  uploadSchoolLogo(
    @Param('schoolId') schoolId: string,
    @UploadedFile() file?: { buffer?: Buffer; mimetype?: string; size?: number },
  ) {
    return this.schoolsService.uploadSchoolLogo(schoolId, file);
  }

  @Delete(':schoolId/logo')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('REMOVE_SCHOOL_LOGO', 'School')
  @RequireAdminPermission('SETTINGS')
  removeSchoolLogo(@Param('schoolId') schoolId: string) {
    return this.schoolsService.removeSchoolLogo(schoolId);
  }

  /** Upload / replace the photo of a student, teacher/lecturer or admin of this school. */
  @Post(':schoolId/members/:userId/avatar')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('UPDATE_MEMBER_PHOTO', 'User')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  async uploadMemberAvatar(
    @CurrentUser() user: any,
    @Param('schoolId') schoolId: string,
    @Param('userId') memberUserId: string,
    @UploadedFile() file?: { buffer?: Buffer; mimetype?: string; size?: number },
  ) {
    await this.schoolAdmins.assertCanManageMember(schoolId, actorOf(user), memberUserId);
    return this.schoolsService.uploadMemberAvatar(schoolId, memberUserId, file);
  }

  @Delete(':schoolId/members/:userId/avatar')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('REMOVE_MEMBER_PHOTO', 'User')
  async removeMemberAvatar(
    @Param('schoolId') schoolId: string,
    @Param('userId') memberUserId: string,
    @CurrentUser() user: any,
  ) {
    await this.schoolAdmins.assertCanManageMember(schoolId, actorOf(user), memberUserId);
    return this.schoolsService.removeMemberAvatar(schoolId, memberUserId);
  }

  @Patch(':schoolId/settings')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('UPDATE_SCHOOL_SETTINGS', 'School')
  @RequireAdminPermission('SETTINGS')
  updateSettings(
    @Param('schoolId') schoolId: string,
    @Body()
    dto: {
      name?: string;
      logoUrl?: string;
      primaryColor?: string;
      secondaryColor?: string;
      address?: string;
      contactEmail?: string;
      contactPhone?: string;
      terminologyConfig?: any;
      requireLoginCode?: boolean;
    },
  ) {
    return this.schoolsService.updateSchoolSettings(schoolId, dto);
  }

  // ============================================================================
  // DAY 15B: SUG FAST ONBOARDING & STRIKE-PROOF CONTINUITY MODE
  // ============================================================================

  @Public()
  @Get('sug/lookup/:code')
  lookupSugCampaign(@Param('code') code: string) {
    return this.schoolsService.lookupSugCampaign(code);
  }

  @Public()
  @Post('sug/fast-onboard')
  fastOnboardViaSug(
    @Body()
    dto: {
      code: string;
      fullName: string;
      email: string;
      matricNo?: string;
      password: string;
      departmentId?: string;
      classId?: string;
      level?: string;
    },
  ) {
    return this.schoolsService.fastOnboardViaSug(dto);
  }

  @Get(':schoolId/sug/campaigns')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN', 'TEACHER')
  @UseGuards(TenantGuard, RolesGuard)
  @RequireAdminPermission('SETTINGS')
  listSugCampaigns(@Param('schoolId') schoolId: string) {
    return this.schoolsService.listSugCampaigns(schoolId);
  }

  @Post(':schoolId/sug/campaigns')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('CREATE_SUG_CAMPAIGN', 'SugOnboardingCampaign')
  @RequireAdminPermission('SETTINGS')
  createSugCampaign(
    @Param('schoolId') schoolId: string,
    @UserId() userId: string,
    @Body()
    dto: {
      associationName: string;
      code?: string;
      facultyName?: string;
      departmentId?: string;
      defaultClassId?: string;
      defaultLevel?: string;
      proTrialDays?: number;
      maxUses?: number | null;
      welcomeMessage?: string;
    },
  ) {
    return this.schoolsService.createSugCampaign(schoolId, userId, dto);
  }

  @Get(':schoolId/continuity-status')
  @UseGuards(TenantGuard)
  getContinuityStatus(@Param('schoolId') schoolId: string) {
    return this.schoolsService.getContinuityStatus(schoolId);
  }

  @Patch(':schoolId/continuity-status')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(TenantGuard, RolesGuard)
  @AuditAction('UPDATE_CONTINUITY_STATUS', 'School')
  @RequireAdminPermission('SETTINGS')
  updateContinuityStatus(
    @Param('schoolId') schoolId: string,
    @Body()
    dto: {
      mode: 'ACTIVE' | 'STRIKE_BREAK';
      noticeTitle?: string;
      noticeBody?: string;
    },
  ) {
    return this.schoolsService.updateContinuityStatus(schoolId, dto);
  }
}
