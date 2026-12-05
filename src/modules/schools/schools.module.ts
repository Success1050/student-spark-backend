import { Module } from '@nestjs/common';
import { SchoolsController } from './schools.controller.js';
import { SchoolsService } from './schools.service.js';
import { SchoolAdminsController } from './school-admins.controller.js';
import { SchoolAdminsService } from './school-admins.service.js';

@Module({
  controllers: [SchoolsController, SchoolAdminsController],
  providers: [SchoolsService, SchoolAdminsService],
  exports: [SchoolsService, SchoolAdminsService],
})
export class SchoolsModule {}
