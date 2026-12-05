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
import {
  AdmissionApplicationStatus,
  BroadcastPriority,
  CircularTargetAudience,
  SchoolVacancyAudience,
  SchoolVacancyType,
} from '@prisma/client';
import { Public } from '../../common/decorators/public.decorator.js';
import { RequireSchoolModule } from '../../common/decorators/school-module.decorator.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { SchoolModuleGuard } from '../../common/guards/school-module.guard.js';
import { PortalsService } from './portals.service.js';
import { ParentPortalService } from './parent-portal.service.js';
import { CircularsAndAdsService } from './circulars-and-ads.service.js';
import { AdmissionsDirectoryService } from './admissions-directory.service.js';
import { RequireAdminPermission } from '../../common/decorators/admin-permission.decorator.js';
import { AdminPermissionGuard } from '../../common/guards/admin-permission.guard.js';

@Controller(['portals', 'api/portals'])
@UseGuards(AdminPermissionGuard)
export class PortalsController {
  constructor(
    private readonly portalsService: PortalsService,
    private readonly parentPortal: ParentPortalService,
    private readonly circularsAndAds: CircularsAndAdsService,
    private readonly admissionsDirectory: AdmissionsDirectoryService,
  ) {}

  @Get('feed')
  getCuratedFeed(
    @UserId() userId: string,
    @Query('category') category?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.portalsService.getCuratedFeed(userId, {
      category,
      search,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('feed/:id')
  getOpportunityDetail(@UserId() userId: string, @Param('id') id: string) {
    return this.portalsService.getOpportunityDetail(userId, id);
  }

  /** Gated Apply / Email (plan / credits / free applies per day). Returns the apply link. */
  @Post('feed/:id/apply')
  applyToOpportunity(@UserId() userId: string, @Param('id') id: string) {
    return this.portalsService.applyToOpportunity(userId, id);
  }

  @Post('feed/:id/click')
  trackApplyClick(@UserId() userId: string, @Param('id') id: string) {
    return this.portalsService.trackApplyClick(userId, id);
  }

  @Get('school-vacancies')
  listSchoolVacancies(
    @UserId() userId: string,
    @Query('vacancyType') vacancyType?: string,
    @Query('includeInactive') includeInactive?: string,
  ) {
    return this.portalsService.listSchoolVacancies(userId, {
      vacancyType,
      includeInactive,
    });
  }

  @Post('school-vacancies')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard, SchoolModuleGuard)
  @RequireSchoolModule('INSTITUTION_VACANCIES')
  @RequireAdminPermission('VACANCIES')
  createSchoolVacancy(
    @UserId() userId: string,
    @Body()
    dto: {
      title: string;
      departmentOrUnit?: string;
      vacancyType?: SchoolVacancyType;
      description: string;
      requirements?: string;
      salaryOrStipend?: string;
      applicationEmailOrLink?: string;
      deadlineAt?: string;
      targetAudience?: SchoolVacancyAudience;
    },
  ) {
    return this.portalsService.createSchoolVacancy(userId, dto);
  }

  @Patch('school-vacancies/:id')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard, SchoolModuleGuard)
  @RequireSchoolModule('INSTITUTION_VACANCIES')
  @RequireAdminPermission('VACANCIES')
  updateSchoolVacancy(
    @UserId() userId: string,
    @Param('id') id: string,
    @Body() dto: Record<string, any>,
  ) {
    return this.portalsService.updateSchoolVacancy(userId, id, dto);
  }

  @Delete('school-vacancies/:id')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard, SchoolModuleGuard)
  @RequireSchoolModule('INSTITUTION_VACANCIES')
  @RequireAdminPermission('VACANCIES')
  deleteSchoolVacancy(@UserId() userId: string, @Param('id') id: string) {
    return this.portalsService.deleteSchoolVacancy(userId, id);
  }

  @Get('admin-broadcasts')
  @Roles('SCHOOL_ADMIN', 'SCHOOL_FINANCE', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  listAdminBroadcasts(@UserId() userId: string) {
    return this.portalsService.listAdminBroadcasts(userId);
  }

  // =========================================================================
  // DAY 19B: PARENT / GUARDIAN PORTAL & CHILD LINKING
  // =========================================================================
  @Get('parent/dashboard')
  getParentDashboard(@UserId() userId: string) {
    return this.parentPortal.getParentDashboard(userId);
  }

  @UseGuards(SchoolModuleGuard)
  @RequireSchoolModule('PARENT_TERMINAL_REPORTS')
  @Get('parent/children/:studentId/report')
  getChildFullReport(
    @UserId() userId: string,
    @Param('studentId') studentId: string,
  ) {
    return this.parentPortal.getChildFullReport(userId, studentId);
  }

  @Post('parent/link-child')
  linkChildByCodeOrVerify(
    @UserId() userId: string,
    @Body()
    dto: {
      schoolCode: string;
      matricOrAdmissionNo: string;
      guardianPhoneOrEmail?: string;
      relationship?: string;
    },
  ) {
    return this.parentPortal.linkChildByCodeOrVerify(userId, dto);
  }

  @Get('school-parents')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('STUDENTS')
  listSchoolParents(
    @UserId() userId: string,
    @Query('search') search?: string,
  ) {
    return this.parentPortal.listSchoolParents(userId, { search });
  }

  @Post('school-parents/provision')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('STUDENTS')
  provisionOrLinkParent(
    @UserId() userId: string,
    @Body()
    dto: {
      parentFullName: string;
      parentEmail: string;
      parentPhone?: string;
      relationship?: string;
      studentIds: string[];
      password?: string;
      resetExistingPassword?: boolean;
    },
  ) {
    return this.parentPortal.provisionOrLinkParent(userId, dto);
  }

  @Post('school-parents/auto-provision')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('STUDENTS')
  autoProvisionParentsFromRoster(
    @UserId() userId: string,
    @Body() dto?: { defaultPassword?: string },
  ) {
    return this.parentPortal.autoProvisionParentsFromRoster(userId, dto);
  }

  @Post('school-parents/:parentId/reset-password')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('STUDENTS')
  resetParentPassword(
    @UserId() userId: string,
    @Param('parentId') parentId: string,
    @Body() dto?: { password?: string },
  ) {
    return this.parentPortal.resetParentPassword(userId, parentId, dto);
  }

  @Delete('school-parents/links/:linkId')
  @RequireAdminPermission('STUDENTS')
  unlinkParentChild(
    @UserId() userId: string,
    @Param('linkId') linkId: string,
  ) {
    return this.parentPortal.unlinkParentChild(userId, linkId);
  }

  // =========================================================================
  // DAY 19B: MULTI-CHANNEL ANNOUNCEMENTS & PRINTABLE CIRCULARS
  // =========================================================================
  @Get('circulars')
  listSchoolCirculars(
    @UserId() userId: string,
    @Query('category') category?: string,
    @Query('schoolId') schoolId?: string,
  ) {
    return this.circularsAndAds.listSchoolCirculars(userId, {
      category,
      schoolId,
    });
  }

  @Post('circulars')
  @Roles('SCHOOL_ADMIN', 'TEACHER', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('COMMUNICATION')
  createSchoolCircular(
    @UserId() userId: string,
    @Body()
    dto: {
      title: string;
      body: string;
      category?: string;
      priority?: BroadcastPriority;
      targetAudience?: CircularTargetAudience;
      targetClassIds?: string[];
      channels?: string[];
      isPinned?: boolean;
    },
  ) {
    return this.circularsAndAds.createSchoolCircular(userId, dto);
  }

  @Delete('circulars/:id')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('COMMUNICATION')
  deleteSchoolCircular(@UserId() userId: string, @Param('id') id: string) {
    return this.circularsAndAds.deleteSchoolCircular(userId, id);
  }

  // =========================================================================
  // DAY 19B: INDEPENDENT-ONLY SCHOOL ADS
  // =========================================================================
  @Get('school-ads/feed')
  getIndependentSchoolAdsFeed(@UserId() userId: string) {
    return this.circularsAndAds.getIndependentSchoolAdsFeed(userId);
  }

  @Post('school-ads/:id/click')
  trackSchoolAdClick(@UserId() userId: string, @Param('id') id: string) {
    return this.circularsAndAds.trackSchoolAdClick(userId, id);
  }

  @Get('school-ads/mine')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('COMMUNICATION')
  listMySchoolAds(@UserId() userId: string) {
    return this.circularsAndAds.listMySchoolAds(userId);
  }

  @Post('school-ads/generate-banner')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('COMMUNICATION')
  generateSchoolAdBannerWithAi(
    @UserId() userId: string,
    @Body()
    dto: {
      headline?: string;
      subheadline?: string;
      description?: string;
      prompt?: string;
    },
  ) {
    return this.circularsAndAds.generateSchoolAdBannerWithAi(userId, dto);
  }

  @Post('school-ads')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('COMMUNICATION')
  createSchoolAd(
    @UserId() userId: string,
    @Body()
    dto: {
      headline: string;
      subheadline?: string;
      description: string;
      bannerImageUrl?: string;
      bannerImageBase64?: string;
      ctaLabel?: string;
      ctaUrlOrAction?: string;
      targetStates?: string[];
      highlightTags?: string[];
      endsAt?: string;
    },
  ) {
    return this.circularsAndAds.createSchoolAd(userId, dto);
  }

  @Patch('school-ads/:id')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('COMMUNICATION')
  updateSchoolAd(
    @UserId() userId: string,
    @Param('id') id: string,
    @Body() dto: Record<string, any>,
  ) {
    return this.circularsAndAds.updateSchoolAd(userId, id, dto);
  }

  @Delete('school-ads/:id')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('COMMUNICATION')
  deleteSchoolAd(@UserId() userId: string, @Param('id') id: string) {
    return this.circularsAndAds.deleteSchoolAd(userId, id);
  }

  // =========================================================================
  // DAY 19B: PUBLIC SCHOOL DIRECTORY & ADMISSIONS
  // =========================================================================
  @Public()
  @Get('schools-directory')
  browsePublicSchoolsDirectory(
    @Query('search') search?: string,
    @Query('institutionType') institutionType?: string,
    @Query('admissionsOpenOnly') admissionsOpenOnly?: string,
    @Query('stateOrRegion') stateOrRegion?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.admissionsDirectory.browsePublicSchoolsDirectory({
      search,
      institutionType,
      admissionsOpenOnly,
      stateOrRegion,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Public()
  @Get('schools-directory/:schoolId')
  getSchoolDirectoryProfile(@Param('schoolId') schoolId: string) {
    return this.admissionsDirectory.getSchoolDirectoryProfile(schoolId);
  }

  @Patch('schools-directory/my-school/profile')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('SETTINGS')
  updateMySchoolDirectoryProfile(
    @UserId() userId: string,
    @Body() dto: Record<string, any>,
  ) {
    return this.admissionsDirectory.updateMySchoolDirectoryProfile(userId, dto);
  }

  @Post('schools-directory/:schoolId/apply')
  submitAdmissionApplication(
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Body()
    dto: {
      applicantFullName: string;
      applicantEmail: string;
      applicantPhone: string;
      applicantRole?: string;
      dateOfBirth?: string;
      gender?: string;
      applyingForClassOrLevel?: string;
      preferredDepartment?: string;
      previousSchoolName?: string;
      academicSummaryOrGrades?: string;
      homeAddress?: string;
      subjectsOrSpecialty?: string;
      yearsOfExperience?: string;
      qualificationOrExperience?: string;
      guarantorName?: string;
      guarantorPhone?: string;
      guardianName?: string;
      guardianPhone?: string;
      guardianEmail?: string;
      statementOfInterest?: string;
      sourceAdId?: string;
    },
  ) {
    return this.admissionsDirectory.submitAdmissionApplication(
      userId,
      schoolId,
      dto,
    );
  }

  @Get('admissions/my-applications')
  listMySubmittedApplications(@UserId() userId: string) {
    return this.admissionsDirectory.listMySubmittedApplications(userId);
  }

  @Get('admissions/school-applications')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('STUDENTS')
  listSchoolAdmissionApplications(
    @UserId() userId: string,
    @Query('status') status?: string,
  ) {
    return this.admissionsDirectory.listSchoolAdmissionApplications(userId, {
      status,
    });
  }

  @Patch('admissions/school-applications/:id/review')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @UseGuards(RolesGuard)
  @RequireAdminPermission('STUDENTS')
  reviewAdmissionApplication(
    @UserId() userId: string,
    @Param('id') id: string,
    @Body()
    dto: {
      status: AdmissionApplicationStatus;
      adminDecisionNotes?: string;
    },
  ) {
    return this.admissionsDirectory.reviewAdmissionApplication(userId, id, dto);
  }
}
