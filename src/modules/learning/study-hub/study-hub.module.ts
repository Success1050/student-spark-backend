import { Module } from '@nestjs/common';
import { StudyHubController } from './study-hub.controller.js';
import { SubjectsService } from './subjects.service.js';
import { PartnersService } from './partners.service.js';
import { ParentFocusService } from './parent-focus.service.js';
import { StudyStatsService } from './study-stats.service.js';

/** Feature area: study-hub (My Subjects, study partners, parent focus view). */
@Module({
  controllers: [StudyHubController],
  providers: [SubjectsService, PartnersService, ParentFocusService, StudyStatsService],
  exports: [SubjectsService, StudyStatsService],
})
export class StudyHubModule {}
