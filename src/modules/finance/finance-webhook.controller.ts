import {
  Controller,
  Post,
  Req,
  Res,
  Headers,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import * as crypto from 'crypto';
import { MarketplaceService } from '../marketplace/marketplace.service.js';
import { ReferralsWalletService } from '../referrals-wallet/referrals-wallet.service.js';
import { FinanceService } from './finance.service.js';
import { SubscriptionsService } from '../subscriptions/subscriptions.service.js';
import { SparkCreditsService } from '../credits/spark-credits.service.js';

@Controller(['api/finance/paystack-webhook', 'finance/paystack-webhook', 'api/webhook/paystack', 'webhooks/paystack'])
export class FinanceWebhookController {
  private readonly logger = new Logger(FinanceWebhookController.name);

  constructor(
    private readonly financeService: FinanceService,
    private readonly referralsWalletService: ReferralsWalletService,
    private readonly marketplaceService: MarketplaceService,
    private readonly subscriptionsService: SubscriptionsService,
    private readonly creditsService: SparkCreditsService,
  ) {}

  @Post()
  async handleWebhook(
    @Req() req: Request,
    @Res() res: Response,
    @Headers('x-paystack-signature') signature?: string,
  ) {
    // Paystack signs every webhook with HMAC-SHA512 of the raw body using the SECRET key.
    // Every request MUST carry a valid signature; otherwise anyone could POST a fake
    // "charge.success" and mark fees / purchases / payouts as paid.
    const paystackSecret =
      process.env.PAYSTACK_SECRET_KEY || process.env.PAYSTACK_WEBHOOK_SECRET;

    if (!paystackSecret) {
      this.logger.error('Paystack webhook rejected: PAYSTACK_SECRET_KEY is not configured.');
      return res
        .status(HttpStatus.INTERNAL_SERVER_ERROR)
        .json({ message: 'Webhook not configured' });
    }

    if (!signature || typeof signature !== 'string') {
      this.logger.warn(`Paystack webhook rejected: missing signature (ip=${req.ip}).`);
      return res.status(HttpStatus.UNAUTHORIZED).json({ message: 'Missing signature' });
    }

    const rawBody: Buffer | undefined = (req as any).rawBody;
    const payload = rawBody && rawBody.length ? rawBody : Buffer.from(JSON.stringify(req.body ?? {}));
    const expected = crypto.createHmac('sha512', paystackSecret).update(payload).digest('hex');

    const expectedBuf = Buffer.from(expected, 'utf8');
    const givenBuf = Buffer.from(signature.trim().toLowerCase(), 'utf8');
    if (expectedBuf.length !== givenBuf.length || !crypto.timingSafeEqual(expectedBuf, givenBuf)) {
      this.logger.warn(`Paystack webhook rejected: invalid signature (ip=${req.ip}).`);
      return res.status(HttpStatus.UNAUTHORIZED).json({ message: 'Invalid signature' });
    }

    try {
      const eventName = String(req.body?.event || '');
      const ref = String(req.body?.data?.reference || '');
      this.logger.log(`Received Paystack Webhook event: ${eventName}`);

      if (
        eventName === 'transfer.success' ||
        eventName === 'transfer.failed' ||
        eventName === 'transfer.reversed'
      ) {
        const result =
          await this.referralsWalletService.handlePaystackTransferWebhook(
            req.body,
          );
        return res.status(HttpStatus.OK).json(result);
      }

      // Personal plans and Spark Credits: backup for when the app closes (or the network drops)
      // before it calls verify. Both verify calls re-check the payment with Paystack and credit a
      // reference only once, so this and the app's own verify can't double-apply.
      const rawMeta = req.body?.data?.metadata;
      let meta: Record<string, any> = {};
      if (rawMeta && typeof rawMeta === 'object') meta = rawMeta;
      else if (typeof rawMeta === 'string') {
        try { meta = JSON.parse(rawMeta) || {}; } catch { meta = {}; }
      }
      if (eventName === 'charge.success' && meta.purpose === 'personal_plan' && meta.userId && meta.planCode) {
        const result = await this.subscriptionsService.verifyPaystackPayment({
          reference: ref,
          userId: String(meta.userId),
          planType: String(meta.planCode),
          billingCycle: meta.billingCycle === 'yearly' ? 'yearly' : 'monthly',
        });
        return res.status(HttpStatus.OK).json({ status: 'success', alreadyProcessed: Boolean((result as any)?.alreadyProcessed) });
      }
      if (eventName === 'charge.success' && meta.purpose === 'spark_credits' && meta.userId && meta.packId) {
        const result = await this.creditsService.verifyPurchase(String(meta.userId), {
          reference: ref,
          packId: String(meta.packId),
        });
        return res.status(HttpStatus.OK).json({ status: 'success', alreadyCredited: Boolean((result as any)?.alreadyCredited) });
      }

      if (eventName === 'charge.success' && ref.startsWith('SSP-BOOK-')) {
        const result = await this.marketplaceService.handlePaystackChargeWebhook(
          req.body,
        );
        return res.status(HttpStatus.OK).json(result);
      }

      const result = await this.financeService.handlePaystackWebhook(req.body);
      return res.status(HttpStatus.OK).json(result);
    } catch (err: any) {
      this.logger.error(`Webhook processing error: ${err.message}`, err.stack);
      return res.status(HttpStatus.OK).json({ status: 'error', message: err.message });
    }
  }
}
