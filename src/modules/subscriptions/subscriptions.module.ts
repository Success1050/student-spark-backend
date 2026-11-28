import { Module } from '@nestjs/common';
import { SubscriptionsController } from './subscriptions.controller.js';
import { SubscriptionsService } from './subscriptions.service.js';
import { SubscriptionCoverageService } from './subscription-coverage.service.js';

@Module({
  controllers: [SubscriptionsController],
  providers: [SubscriptionsService, SubscriptionCoverageService],
  exports: [SubscriptionsService, SubscriptionCoverageService],
})
export class SubscriptionsModule {}
