import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { FinanceModule } from '../finance/finance.module.js';
import { PortalsController } from './portals.controller.js';
import { PortalsService } from './portals.service.js';
import { ParentPortalService } from './parent-portal.service.js';
import { CircularsAndAdsService } from './circulars-and-ads.service.js';
import { AdmissionsDirectoryService } from './admissions-directory.service.js';

@Module({
  imports: [AiModule, FinanceModule],
  controllers: [PortalsController],
  providers: [
    PortalsService,
    ParentPortalService,
    CircularsAndAdsService,
    AdmissionsDirectoryService,
  ],
  exports: [
    PortalsService,
    ParentPortalService,
    CircularsAndAdsService,
    AdmissionsDirectoryService,
  ],
})
export class PortalsModule {}
