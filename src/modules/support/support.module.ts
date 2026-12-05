import { Module } from '@nestjs/common';
import { SupportController } from './support.controller.js';
import { SuperAdminSupportController } from './super-admin-support.controller.js';
import { SupportService } from './support.service.js';

@Module({
  controllers: [SupportController, SuperAdminSupportController],
  providers: [SupportService],
  exports: [SupportService],
})
export class SupportModule {}
