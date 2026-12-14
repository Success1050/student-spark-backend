import { AdminJobsService } from './services/admin-jobs.service.js';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  BroadcastPriority,
  BroadcastTargetScope,
  InstitutionCategory,
  InstitutionType,
  MembershipStatus,
  MarketplaceVisibilityScope,
  OpportunityCategory,
  OpportunityTargetScope,
  SchoolModule,
} from '@prisma/client';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard.js';
import { SuperAdminService } from './super-admin.service.js';
import {
  SuperAdminAnalyticsService,
} from './services/super-admin-analytics.service.js';
import type { AnalyticsRange } from './services/super-admin-analytics.service.js';
import {
  SuperAdminInstitutionsService,
} from './services/super-admin-institutions.service.js';
import type { OnboardInstitutionDto } from './services/super-admin-institutions.service.js';
import { SuperAdminSubscriptionsService } from './services/super-admin-subscriptions.service.js';
import { OpportunitiesResearchService } from './services/opportunities-research.service.js';
import { OpportunityScheduleService } from './services/opportunity-schedule.service.js';
import { OpportunityPasteService } from './services/opportunity-paste.service.js';
import { BooksAiResearchService } from './services/books-ai-research.service.js';
import { SuperAdminCommerceTrustService } from './services/super-admin-commerce-trust.service.js';
import { SuperAdminCommsPortalsService } from './services/super-admin-comms-portals.service.js';
import { SuperAdminAnnouncementsService } from './services/super-admin-announcements.service.js';
import { SuperAdminSettingsService } from './services/super-admin-settings.service.js';

@Controller(['super-admin', 'api/super-admin'])
@UseGuards(SuperAdminGuard)
export class SuperAdminController {
  constructor(
    private readonly superAdminService: SuperAdminService,
    private readonly analytics: SuperAdminAnalyticsService,
    private readonly institutions: SuperAdminInstitutionsService,
    private readonly subscriptions: SuperAdminSubscriptionsService,
    private readonly opportunitiesResearch: OpportunitiesResearchService,
    private readonly opportunityPaste: OpportunityPasteService,
    private readonly booksResearch: BooksAiResearchService,
    private readonly commerceTrust: SuperAdminCommerceTrustService,
    private readonly commsPortals: SuperAdminCommsPortalsService,
    private readonly opportunitySchedule: OpportunityScheduleService,
    private readonly announcements: SuperAdminAnnouncementsService,
    private readonly settings: SuperAdminSettingsService,
    private readonly adminJobs: AdminJobsService,
  ) {}

  // =========================================================================
  // LEGACY COMPATIBILITY + MENU 1: GLOBAL ANALYTICS DASHBOARD
  // =========================================================================
  @Get('overview')
  getOverview() {
    return this.analytics.getDashboardAnalytics('30d');
  }

  @Get('directory/search')
  searchDirectory(
    @Query('q') query?: string,
    @Query('role') role?: string,
  ) {
    return this.superAdminService.searchGlobalDirectory(query, role);
  }

  @Get('analytics/dashboard')
  getDashboardAnalytics(@Query('range') range?: AnalyticsRange) {
    const validRange: AnalyticsRange =
      range === '90d' || range === '12m' ? range : '30d';
    return this.analytics.getDashboardAnalytics(validRange);
  }

  @Get('analytics/users-growth')
  getUsersGrowthForSchool(
    @Query('schoolId') schoolId: string,
    @Query('range') range?: AnalyticsRange,
  ) {
    const validRange: AnalyticsRange =
      range === '90d' || range === '12m' ? range : '30d';
    return this.analytics.getUsersGrowthForSchool(schoolId, validRange);
  }

  // =========================================================================
  // MENU 2: INSTITUTIONS, ONBOARDING + CREDENTIALS & USERS DIRECTORY
  // =========================================================================
  @Get('institutions')
  listInstitutions(
    @Query('search') search?: string,
    @Query('category') category?: string,
    @Query('institutionType') institutionType?: string,
    @Query('status') status?: string,
    @Query('tierId') tierId?: string,
    @Query('sortBy') sortBy?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.institutions.listInstitutions({
      search,
      category,
      institutionType,
      status,
      tierId,
      sortBy,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  /**
   * Generic image upload used by the onboarding form (school logo / admin photo) before the
   * institution exists. Returns the hosted URL to send as logoUrl / adminAvatarUrl.
   */
  @Post('uploads/image')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  uploadOnboardingImage(
    @UploadedFile() file: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
    @Query('kind') kind?: string,
  ) {
    return this.institutions.uploadOnboardingImage(file, kind === 'logo' ? 'logo' : 'avatar');
  }

  @Post('institutions/:id/logo')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  uploadInstitutionLogo(
    @Param('id') id: string,
    @UserId() actorId: string,
    @UploadedFile() file: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
  ) {
    return this.institutions.updateInstitutionLogo(id, actorId, file);
  }

  @Delete('institutions/:id/logo')
  removeInstitutionLogo(@Param('id') id: string, @UserId() actorId: string) {
    return this.institutions.updateInstitutionLogo(id, actorId, null);
  }

  @Post('users/:id/avatar')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  uploadUserAvatar(
    @Param('id') id: string,
    @UserId() actorId: string,
    @UploadedFile() file: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
  ) {
    return this.institutions.updateUserAvatar(id, actorId, file);
  }

  @Delete('users/:id/avatar')
  removeUserAvatar(@Param('id') id: string, @UserId() actorId: string) {
    return this.institutions.updateUserAvatar(id, actorId, null);
  }

  @Post('institutions/onboard')
  onboardInstitution(
    @UserId() actorId: string,
    @Body() dto: OnboardInstitutionDto,
  ) {
    // Runs in the background: the console shows a task indicator and the credentials once ready.
    const label = dto?.name?.trim() ? `Create ${dto.name.trim()}` : 'Create institution';
    return this.adminJobs.enqueue('ONBOARD_INSTITUTION', label, actorId, async () => {
      const result: any = await this.institutions.onboardInstitution(actorId, dto);
      return { summary: result?.message || 'Institution created.', secret: result?.credentialsHandover || null };
    });
  }

  /** Background tasks for the console header indicator. */
  @Get('jobs')
  listAdminJobs(@UserId() actorId: string) {
    return this.adminJobs.list(actorId);
  }

  /** Task detail; returns one-time credentials (wiped after this view). */
  @Get('jobs/:id')
  getAdminJob(@UserId() actorId: string, @Param('id') id: string) {
    return this.adminJobs.reveal(actorId, id);
  }

  @Get('institutions/:id')
  getInstitutionDetails(@Param('id') id: string) {
    return this.institutions.getInstitutionDetails(id);
  }

  @Post('institutions/:id/resend-credentials')
  resendInstitutionCredentials(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body() dto: { resetPassword?: boolean; targetUserId?: string },
  ) {
    return this.institutions.resendInstitutionCredentials(id, actorId, dto || {});
  }

  @Post('institutions/:id/regenerate-master-key')
  regenerateMasterKey(@Param('id') id: string, @UserId() actorId: string) {
    return this.institutions.regenerateMasterKey(id, actorId);
  }

  @Patch('institutions/:id/suspend')
  suspendInstitution(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body('reason') reason: string,
  ) {
    return this.institutions.suspendInstitution(id, actorId, reason);
  }

  @Patch('institutions/:id/reactivate')
  reactivateInstitution(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body('notes') notes?: string,
  ) {
    return this.institutions.reactivateInstitution(id, actorId, notes);
  }

  @Get('users')
  listGlobalUsers(
    @Query('search') search?: string,
    @Query('role') role?: string,
    @Query('schoolId') schoolId?: string,
    @Query('plan') plan?: string,
    @Query('category') category?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.institutions.listGlobalUsers({
      search,
      role,
      schoolId,
      plan,
      category,
      status,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('users/:id')
  getUserFullDetails(@Param('id') id: string) {
    return this.institutions.getUserFullDetails(id);
  }

  @Patch('users/:id/suspend')
  suspendUser(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body('reason') reason: string,
  ) {
    return this.institutions.suspendUser(id, actorId, reason);
  }

  @Patch('users/:id/reactivate')
  reactivateUser(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body('notes') notes?: string,
  ) {
    return this.institutions.reactivateUser(id, actorId, notes);
  }

  @Patch('users/:id/membership-status')
  updateUserMembershipStatus(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body() dto: { status?: MembershipStatus; resetPassword?: boolean },
  ) {
    return this.institutions.updateUserMembershipStatus(id, actorId, dto || {});
  }

  // =========================================================================
  // MENU 3: MODULAR SUBSCRIPTIONS & CUSTOM FEATURE ENTITLEMENTS
  // =========================================================================
  @Get('subscriptions/enforcement')
  getBillingEnforcement() {
    return this.subscriptions.getBillingEnforcement();
  }

  @Patch('subscriptions/enforcement')
  updateBillingEnforcement(
    @UserId() actorId: string,
    @Body()
    dto: {
      enforceInstitutionSubscriptions?: boolean;
      enforceIndependentSubscriptions?: boolean;
    },
  ) {
    return this.subscriptions.updateBillingEnforcement(actorId, dto || {});
  }

  @Get('subscriptions/independent/catalog')
  getIndependentFeatureCatalog() {
    return this.subscriptions.getIndependentFeatureCatalog();
  }

  @Get('subscriptions/independent/plans')
  listIndependentPlans() {
    return this.subscriptions.listIndependentPlans();
  }

  @Patch('subscriptions/independent/plans/:id')
  updateIndependentPlan(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body() dto: Record<string, any>,
  ) {
    return this.subscriptions.updateIndependentPlan(id, actorId, dto || {});
  }

  @Patch('subscriptions/independent/plans/:id/toggle')
  toggleIndependentPlanActive(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body('isActive') isActive: boolean,
  ) {
    return this.subscriptions.toggleIndependentPlanActive(id, actorId, isActive);
  }

  @Post('subscriptions/independent/assign')
  assignIndependentPlan(
    @UserId() actorId: string,
    @Body()
    dto: {
      planCode: 'free' | 'premium' | 'pro';
      userIds?: string[];
      applyToAllIndependents?: boolean;
      billingCycle?: 'monthly' | 'yearly';
      startDate?: string;
      durationDays?: number;
      notes?: string;
    },
  ) {
    return this.subscriptions.assignIndependentPlan(actorId, dto);
  }

  @Post('subscriptions/independent/users/:userId/custom-features')
  setIndependentCustomFeatures(
    @Param('userId') userId: string,
    @UserId() actorId: string,
    @Body() dto: { features: string[]; expiresAt?: string | null; notes?: string },
  ) {
    return this.subscriptions.setIndependentCustomFeatures(
      userId,
      actorId,
      dto || { features: [] },
    );
  }
  @Get('subscriptions/catalog')
  getModuleCatalog() {
    return this.subscriptions.getModuleCatalog();
  }

  @Get('subscriptions/tiers')
  listTiers(@Query('institutionCategory') institutionCategory?: string) {
    return this.subscriptions.listTiers(institutionCategory);
  }

  @Post('subscriptions/tiers')
  createTier(
    @UserId() actorId: string,
    @Body()
    dto: {
      code: string;
      name: string;
      description?: string;
      institutionCategory: InstitutionCategory;
      isDefaultFree?: boolean;
      monthlyPriceNaira: number;
      yearlyPriceNaira: number;
      maxStudentSeats: number;
      maxStaffSeats?: number;
      trialDays?: number;
      enabledModules: SchoolModule[];
      pricingModel?: 'FLAT' | 'PER_STUDENT_TERM';
      pricePerStudentPerTermNaira?: number;
      minBillableStudents?: number;
    },
  ) {
    return this.subscriptions.createTier(actorId, dto);
  }

  /** Price preview: e.g. ?schoolId=...&terms=1 or ?studentCount=300&terms=3. */
  @Get('subscriptions/tiers/:id/quote')
  quoteTier(
    @Param('id') id: string,
    @Query('schoolId') schoolId?: string,
    @Query('studentCount') studentCount?: string,
    @Query('terms') terms?: string,
    @Query('billingCycle') billingCycle?: string,
  ) {
    return this.subscriptions.quoteTierForSchool(id, {
      schoolId: schoolId || undefined,
      studentCount: studentCount ? Number(studentCount) : undefined,
      terms: terms ? Number(terms) : undefined,
      billingCycle,
    });
  }

  /** Preview (dryRun) or apply the recommended pricing setup from the subscription guide. */
  @Post('subscriptions/recommended-setup')
  applyRecommendedSetup(@UserId() actorId: string, @Body() dto: { dryRun?: boolean }) {
    return this.subscriptions.applyRecommendedSetup(actorId, { dryRun: dto?.dryRun !== false });
  }

  @Patch('subscriptions/tiers/:id')
  updateTier(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body() dto: Record<string, any>,
  ) {
    return this.subscriptions.updateTier(id, actorId, dto);
  }

  @Patch('subscriptions/tiers/:id/toggle')
  toggleTierActive(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body('isActive') isActive: boolean,
  ) {
    return this.subscriptions.toggleTierActive(id, actorId, isActive);
  }

  @Delete('subscriptions/tiers/:id')
  deleteTier(@Param('id') id: string, @UserId() actorId: string) {
    return this.subscriptions.deleteTier(id, actorId);
  }

  @Post('subscriptions/assign')
  assignPlanToInstitutions(
    @UserId() actorId: string,
    @Body()
    dto: {
      tierId: string;
      schoolIds?: string[];
      institutionCategory?: 'ALL' | 'TERTIARY' | 'NON_TERTIARY';
      billingCycle?: 'free' | 'monthly' | 'yearly' | 'termly';
      terms?: number;
      startDate?: string;
      endDate?: string;
      durationDays?: number;
      amountPaidNaira?: number;
      notes?: string;
    },
  ) {
    return this.subscriptions.assignPlanToInstitutions(actorId, dto);
  }

  @Post('subscriptions/institutions/:schoolId/custom-modules')
  setCustomFreeModules(
    @Param('schoolId') schoolId: string,
    @UserId() actorId: string,
    @Body()
    dto: {
      modules: SchoolModule[];
      expiresAt?: string | null;
      notes?: string;
    },
  ) {
    return this.subscriptions.setCustomFreeModules(schoolId, actorId, dto);
  }

  @Post('subscriptions/institutions/:schoolId/renew')
  renewInstitutionSubscription(
    @Param('schoolId') schoolId: string,
    @UserId() actorId: string,
    @Body()
    dto: {
      durationDays?: number;
      billingCycle?: 'monthly' | 'yearly' | 'termly';
      terms?: number;
      amountPaidNaira?: number;
      notes?: string;
    },
  ) {
    return this.subscriptions.renewInstitutionSubscription(
      schoolId,
      actorId,
      dto || {},
    );
  }

  @Get('subscriptions/history')
  getSubscriptionHistory(
    @Query('schoolId') schoolId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.subscriptions.getSubscriptionHistory({
      schoolId,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('subscriptions/expiring')
  getExpiringSubscriptions(@Query('daysAhead') daysAhead?: string) {
    return this.subscriptions.getExpiringSubscriptions(
      daysAhead ? Number(daysAhead) : 14,
    );
  }

  // =========================================================================
  // MENU 4: FINANCE, E-LIBRARY CURATION/TAKEDOWN, AUDIT, OLYMPIADS & HEALTH
  // =========================================================================
  @Get('commerce/revenue')
  getRevenueLedger(@Query('range') range?: '30d' | '90d' | '12m') {
    const valid = range === '30d' || range === '90d' ? range : '12m';
    return this.commerceTrust.getRevenueLedger(valid);
  }

  @Get('commerce/withdrawals')
  listWithdrawals(
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.commerceTrust.listWithdrawals({
      status,
      search,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Patch('commerce/withdrawals/:id/process')
  processWithdrawal(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body()
    dto: {
      action: 'PAY' | 'APPROVE' | 'REJECT';
      reason?: string;
      payoutMode?: 'PAYSTACK' | 'MANUAL';
    },
  ) {
    return this.commerceTrust.processWithdrawal(id, actorId, dto);
  }

  @Get('marketplace/items')
  listMarketplaceItems(
    @Query('status') status?: string,
    @Query('visibilityScope') visibilityScope?: string,
    @Query('institutionType') institutionType?: string,
    @Query('source') source?: 'USER' | 'AI' | 'PLATFORM' | 'ALL',
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.commerceTrust.listMarketplaceItems({
      status,
      visibilityScope,
      institutionType,
      source,
      search,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Post('marketplace/upload-asset')
  @UseInterceptors(FileInterceptor('file'))
  uploadMarketplaceAsset(
    @UploadedFile()
    file?: { buffer?: Buffer; originalname?: string; mimetype?: string },
    @Query('kind') kind?: 'book' | 'cover',
  ) {
    return this.commerceTrust.uploadMarketplaceAsset(
      file,
      kind === 'cover' ? 'cover' : 'book',
    );
  }

  @Post('marketplace/items')
  createPlatformBook(
    @UserId() actorId: string,
    @Body()
    dto: {
      title: string;
      description: string;
      authorName?: string;
      courseCode?: string;
      institutionType?: InstitutionType;
      visibilityScope?: MarketplaceVisibilityScope;
      facultyName?: string;
      departmentName?: string;
      levelName?: string;
      termOrSemester?: string;
      priceNaira?: number;
      isFree?: boolean;
      coverUrl?: string;
      fileUrl: string;
      pageCount?: number;
      format?: string;
      licenseType?: string;
    },
  ) {
    return this.commerceTrust.createPlatformBook(actorId, dto);
  }

  @Patch('marketplace/items/:id')
  updateMarketplaceItem(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body() dto: Record<string, any>,
  ) {
    return this.commerceTrust.updateMarketplaceItem(id, actorId, dto);
  }

  @Patch('marketplace/items/:id/review')
  reviewMarketplaceItem(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body()
    dto: {
      action: 'APPROVE' | 'REJECT';
      priceNaira?: number;
      isFree?: boolean;
      reason?: string;
    },
  ) {
    return this.commerceTrust.reviewMarketplaceItem(id, actorId, dto);
  }

  @Patch('marketplace/items/:id/remove')
  removeMarketplaceItem(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body() dto: { reason: string; notifyUploader?: boolean },
  ) {
    return this.commerceTrust.removeMarketplaceItem(id, actorId, dto);
  }

  @Delete('marketplace/items/:id')
  hardDeleteMarketplaceItem(
    @Param('id') id: string,
    @UserId() actorId: string,
  ) {
    return this.commerceTrust.hardDeleteMarketplaceItem(id, actorId);
  }

  @Post('marketplace/ai-fetch')
  triggerAiBookFetch(
    @UserId() actorId: string,
    @Body()
    dto: {
      topic: string;
      institutionType?: InstitutionType;
      providers?: string[];
      maxBooks?: number;
    },
  ) {
    return this.booksResearch.runBookFetch(actorId, dto);
  }

  @Get('marketplace/ai-runs')
  listBookResearchRuns() {
    return this.commsPortals.listResearchRuns('BOOKS');
  }

  @Get('security/audit-logs')
  listAuditLogs(
    @Query('type') type?: 'GENERAL' | 'FINANCIAL',
    @Query('schoolId') schoolId?: string,
    @Query('action') action?: string,
    @Query('actorRole') actorRole?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.commerceTrust.listAuditLogs({
      type,
      schoolId,
      action,
      actorRole,
      search,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('quality/olympiads')
  listOlympiadsOverview() {
    return this.commerceTrust.listOlympiadsOverview();
  }

  @Post('quality/olympiads')
  createNationalOlympiad(
    @UserId() actorId: string,
    @Body() dto: any,
  ) {
    return this.commerceTrust.createNationalOlympiad(actorId, dto);
  }

  @Patch('quality/olympiads/:id/status')
  updateOlympiadStatus(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body('status') status: string,
  ) {
    return this.commerceTrust.updateOlympiadStatus(id, actorId, status);
  }

  @Get('operations/welfare-tickets')
  listWelfareEscalations(
    @Query('status') status?: string,
    @Query('category') category?: string,
    @Query('schoolId') schoolId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.commerceTrust.listWelfareEscalations({
      status,
      category,
      schoolId,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Patch('operations/welfare-tickets/:id')
  resolveWelfareTicket(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body() dto: { status: string; resolutionNote: string },
  ) {
    return this.commerceTrust.resolveWelfareTicket(id, actorId, dto);
  }

  @Get('operations/system-health')
  getSystemHealth() {
    return this.commerceTrust.getSystemHealth();
  }

  // =========================================================================
  // MENU 5: COMMS & AI RESEARCH HUB (SCHOLARSHIPS, NEWS, JOBS, EVENTS)
  // =========================================================================
  @Post('opportunities/research/trigger')
  triggerOpportunitiesResearch(
    @UserId() actorId: string,
    @Body()
    dto: {
      categories?: string[];
      customQuery?: string;
      maxPerSource?: number;
    },
  ) {
    return this.opportunitiesResearch.startResearchInBackground(actorId, dto || {});
  }

  @Post('opportunities/research/backfill-images')
  backfillOpportunityImages(@Body('limit') limit?: number) {
    return this.opportunitiesResearch.backfillMissingImages(
      limit ? Number(limit) : 30,
    );
  }

  @Get('opportunities/research/runs')
  listOpportunityResearchRuns() {
    return this.commsPortals.listResearchRuns('OPPORTUNITIES');
  }

  @Get('opportunities')
  listOpportunities(
    @Query('status') status?: string,
    @Query('category') category?: string,
    @Query('targetScope') targetScope?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.commsPortals.listOpportunities({
      status,
      category,
      targetScope,
      search,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  /**
   * "Paste a job post": turn text copied from WhatsApp / Telegram / email into opportunity drafts
   * (nothing is saved; publish each draft with POST opportunities).
   */
  @Post('opportunities/parse-text')
  parseOpportunityText(
    @Body() dto: { text?: string; defaultCategory?: string; sourceName?: string; mode?: string },
  ) {
    return this.opportunityPaste.parse(dto);
  }

  @Post('opportunities')
  async createManualOpportunity(
    @UserId() actorId: string,
    @Body()
    dto: {
      category: OpportunityCategory;
      title: string;
      summary: string;
      fullContent?: string;
      organizationName?: string;
      locationOrCountry?: string;
      benefitOrSalary?: string;
      eligibilitySummary?: string;
      tags?: string[];
      applyUrl: string;
      sourceName?: string;
      imageUrl?: string;
      attachmentUrl?: string;
      attachmentName?: string;
      deadlineAt?: string;
      eventStartAt?: string;
      isPinned?: boolean;
      targetScope?: OpportunityTargetScope;
      targetSchoolIds?: string[];
      publishImmediately?: boolean;
      notifyUsers?: boolean;
      /** "AUTO" = next free posting time, or an ISO time. Saves the post to the schedule. */
      scheduleAt?: string;
    },
  ) {
    if (dto.scheduleAt) {
      const created = await this.commsPortals.createManualOpportunity(actorId, {
        ...dto,
        publishImmediately: false,
      });
      const scheduled = await this.opportunitySchedule.schedule(created.item.id, actorId, {
        at: dto.scheduleAt,
        notifyUsers: dto.notifyUsers !== false,
      });
      return { success: true, item: scheduled.item, scheduledFor: scheduled.scheduledFor };
    }
    return this.commsPortals.createManualOpportunity(actorId, dto);
  }

  /** Posting times for scheduled posts (Nigeria time). */
  @Get('opportunities/schedule-settings')
  getPostScheduleSettings() {
    return this.opportunitySchedule.getSettings();
  }

  @Patch('opportunities/schedule-settings')
  updatePostScheduleSettings(
    @UserId() actorId: string,
    @Body() dto: { slots?: string[]; perSlot?: number },
  ) {
    return this.opportunitySchedule.updateSettings(actorId, dto || {});
  }

  /** Put several queued posts into the next free posting times, in order. */
  @Post('opportunities/schedule-many')
  scheduleManyOpportunities(
    @UserId() actorId: string,
    @Body() dto: { ids: string[]; notifyUsers?: boolean },
  ) {
    return this.opportunitySchedule.scheduleMany(dto?.ids || [], actorId, dto?.notifyUsers);
  }

  @Post('opportunities/:id/schedule')
  scheduleOpportunity(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body() dto: { at?: string; notifyUsers?: boolean },
  ) {
    return this.opportunitySchedule.schedule(id, actorId, dto || {});
  }

  @Post('opportunities/:id/unschedule')
  unscheduleOpportunity(@Param('id') id: string, @UserId() actorId: string) {
    return this.opportunitySchedule.unschedule(id, actorId);
  }

  /** Upload an image or document to attach to a post (max 15 MB). */
  @Post('opportunities/upload-file')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 15 * 1024 * 1024 } }))
  uploadOpportunityFile(
    @UploadedFile()
    file?: { buffer?: Buffer; originalname?: string; mimetype?: string },
  ) {
    return this.commsPortals.uploadOpportunityFile(file);
  }

  @Patch('opportunities/:id')
  updateOpportunity(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body() dto: Record<string, any>,
  ) {
    return this.commsPortals.updateOpportunity(id, actorId, dto);
  }

  @Post('opportunities/:id/approve')
  approveOpportunity(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body()
    dto: {
      targetScope?: OpportunityTargetScope;
      targetSchoolIds?: string[];
      isPinned?: boolean;
      notifyUsers?: boolean;
    },
  ) {
    return this.commsPortals.approveOpportunity(id, actorId, dto || {});
  }

  @Post('opportunities/:id/reject')
  rejectOpportunity(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body('reason') reason?: string,
  ) {
    return this.commsPortals.rejectOpportunity(id, actorId, reason);
  }

  @Patch('opportunities/:id/archive')
  archiveOpportunity(@Param('id') id: string, @UserId() actorId: string) {
    return this.commsPortals.archiveOpportunity(id, actorId);
  }

  @Delete('opportunities/:id')
  deleteOpportunity(@Param('id') id: string, @UserId() actorId: string) {
    return this.commsPortals.deleteOpportunity(id, actorId);
  }

  @Post('broadcasts/admins')
  sendAdminBroadcast(
    @UserId() actorId: string,
    @Body()
    dto: {
      subject: string;
      body: string;
      priority?: BroadcastPriority;
      targetScope?: BroadcastTargetScope;
      targetSchoolIds?: string[];
      channels?: string[];
    },
  ) {
    return this.commsPortals.sendAdminBroadcast(actorId, dto);
  }

  /** Announcement to any audience: everyone, independents, newly joined, school members by role... */
  @Post('broadcasts/announce')
  sendAnnouncement(
    @UserId() actorId: string,
    @Body()
    dto: {
      subject: string;
      body: string;
      priority?: BroadcastPriority;
      targetScope: BroadcastTargetScope;
      targetSchoolIds?: string[];
      targetRoles?: string[];
      newWithinDays?: number | null;
      channels?: string[];
      openTarget?: string;
    },
  ) {
    return this.announcements.sendAnnouncement(actorId, dto);
  }

  /** How many people an audience would reach (shown before sending). */
  @Post('broadcasts/preview-audience')
  previewAnnouncementAudience(
    @Body()
    dto: {
      targetScope: BroadcastTargetScope;
      targetSchoolIds?: string[];
      targetRoles?: string[];
      newWithinDays?: number | null;
    },
  ) {
    return this.announcements.previewAudience(dto);
  }

  @Get('welcome-message')
  getWelcomeMessage() {
    return this.announcements.getWelcomeMessage();
  }

  @Put('welcome-message')
  updateWelcomeMessage(
    @UserId() actorId: string,
    @Body()
    dto: {
      enabled?: boolean;
      title?: string;
      body?: string;
      audience?: 'INDEPENDENT' | 'ALL';
      channels?: string[];
      openTarget?: string;
    },
  ) {
    return this.announcements.updateWelcomeMessage(actorId, dto);
  }

  @Get('broadcasts')
  listBroadcasts(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.commsPortals.listBroadcasts(
      page ? Number(page) : 1,
      limit ? Number(limit) : 20,
    );
  }

  @Get('parent-ecosystem/overview')
  getParentEcosystemOverview(
    @Query('search') search?: string,
    @Query('schoolId') schoolId?: string,
  ) {
    return this.commsPortals.getParentEcosystemOverview({ search, schoolId });
  }

  @Patch('school-ads/:id/status')
  moderateSchoolAd(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body()
    dto: {
      status: any;
      rejectionReason?: string;
    },
  ) {
    return this.commsPortals.moderateSchoolAd(id, actorId, dto);
  }

  // =========================================================================
  // MENU 6: PLATFORM SETTINGS, OPENAI/GEMINI SWITCHING & SUPERADMIN TEAM
  // =========================================================================
  @Get('settings/platform')
  getPlatformSettings() {
    return this.settings.getPlatformSettings();
  }

  @Patch('settings/platform')
  updatePlatformSettings(
    @UserId() actorId: string,
    @Body() dto: Record<string, any>,
  ) {
    return this.settings.updatePlatformSettings(actorId, dto);
  }

  @Get('settings/support-contact')
  getSupportContact() {
    return this.settings.getSupportContact();
  }

  @Put('settings/support-contact')
  updateSupportContact(
    @UserId() actorId: string,
    @Body() dto: Record<string, unknown>,
  ) {
    return this.settings.updateSupportContact(actorId, dto || {});
  }

  @Get('settings/operators')
  listOperators() {
    return this.settings.listOperators();
  }

  @Post('settings/operators')
  inviteOperator(
    @UserId() actorId: string,
    @Body()
    dto: {
      fullName: string;
      email: string;
      password?: string;
      permissionTier?: 'ROOT' | 'OPERATIONS' | 'FINANCE' | 'CONTENT';
    },
  ) {
    return this.settings.inviteOperator(actorId, dto);
  }

  @Patch('settings/operators/:id')
  updateOperator(
    @Param('id') id: string,
    @UserId() actorId: string,
    @Body()
    dto: {
      isSuperAdminActive?: boolean;
      superAdminPermissionTier?: string;
      resetPassword?: boolean;
    },
  ) {
    return this.settings.updateOperator(id, actorId, dto || {});
  }
}
