import { Module } from '@nestjs/common';
import { MarketplaceModule } from '../marketplace/marketplace.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { ReferralsWalletModule } from '../referrals-wallet/referrals-wallet.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module.js';
import { FinanceController } from './finance.controller.js';
import { FinanceWebhookController } from './finance-webhook.controller.js';
import { FinanceGateway } from './finance.gateway.js';
import { FinanceService } from './finance.service.js';

@Module({
  imports: [
    StorageModule,
    NotificationsModule,
    ReferralsWalletModule,
    MarketplaceModule,
    SubscriptionsModule,
  ],
  controllers: [FinanceController, FinanceWebhookController],
  providers: [FinanceService, FinanceGateway],
  exports: [FinanceService, FinanceGateway],
})
export class FinanceModule {}
