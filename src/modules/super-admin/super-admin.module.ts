import { Module } from '@nestjs/common';
import { AdminJobsService } from './services/admin-jobs.service.js';
import { AiModule } from '../ai/ai.module.js';
import { ReferralsWalletModule } from '../referrals-wallet/referrals-wallet.module.js';
import { SuperAdminAuthController } from './super-admin-auth.controller.js';
import { SuperAdminAuthService } from './super-admin-auth.service.js';
import { SuperAdminController } from './super-admin.controller.js';
import { SuperAdminService } from './super-admin.service.js';
import { SuperAdminAnalyticsService } from './services/super-admin-analytics.service.js';
import { SuperAdminInstitutionsService } from './services/super-admin-institutions.service.js';
import { SuperAdminSubscriptionsService } from './services/super-admin-subscriptions.service.js';
import { OpportunityPasteService } from './services/opportunity-paste.service.js';
import { OpportunitiesResearchService } from './services/opportunities-research.service.js';
import { BooksAiResearchService } from './services/books-ai-research.service.js';
import { SuperAdminCommerceTrustService } from './services/super-admin-commerce-trust.service.js';
import { SuperAdminCommsPortalsService } from './services/super-admin-comms-portals.service.js';
import { OpportunityScheduleService } from './services/opportunity-schedule.service.js';
import { SuperAdminAnnouncementsService } from './services/super-admin-announcements.service.js';
import { SuperAdminSettingsService } from './services/super-admin-settings.service.js';

@Module({
  imports: [AiModule, ReferralsWalletModule],
  controllers: [SuperAdminAuthController, SuperAdminController],
  providers: [
    OpportunityPasteService,
    SuperAdminAuthService,
    SuperAdminService,
    SuperAdminAnalyticsService,
    SuperAdminInstitutionsService,
    SuperAdminSubscriptionsService,
    OpportunitiesResearchService,
    BooksAiResearchService,
    SuperAdminCommerceTrustService,
    SuperAdminCommsPortalsService,
    OpportunityScheduleService,
    SuperAdminAnnouncementsService,
    SuperAdminSettingsService,
    AdminJobsService,
  ],
  exports: [
    SuperAdminAuthService,
    SuperAdminService,
    SuperAdminAnalyticsService,
    SuperAdminInstitutionsService,
    SuperAdminSubscriptionsService,
  ],
})
export class SuperAdminModule {}
