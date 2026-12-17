import { Module } from '@nestjs/common';
import { SchoolsController } from './schools.controller.js';
import { SchoolsService } from './schools.service.js';
import { SchoolAdminsController } from './school-admins.controller.js';
import { SchoolAdminsService } from './school-admins.service.js';
import { SchoolBulkImportService } from './school-bulk-import.service.js';
import { TeacherStudentAccessController } from './teacher-student-access.controller.js';

@Module({
  controllers: [SchoolsController, SchoolAdminsController, TeacherStudentAccessController],
  providers: [SchoolsService, SchoolAdminsService, SchoolBulkImportService],
  exports: [SchoolsService, SchoolAdminsService, SchoolBulkImportService],
})
export class SchoolsModule {}
