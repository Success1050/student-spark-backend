import { Global, Module } from '@nestjs/common';
import { SchoolEntitlementsService } from './school-entitlements.service.js';

@Global()
@Module({
  providers: [SchoolEntitlementsService],
  exports: [SchoolEntitlementsService],
})
export class EntitlementsModule {}
