import { Body, Controller, Get, Post } from '@nestjs/common';
import { SubscriptionsService } from './subscriptions.service.js';
import { SubscriptionCoverageService } from './subscription-coverage.service.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';

@Controller()
export class SubscriptionsController {
  constructor(
    private readonly subscriptionsService: SubscriptionsService,
    private readonly coverage: SubscriptionCoverageService,
  ) {}

  /** Who covers this student's plan (school / own / both / none), for the Plans screen. */
  @Get('subscriptions/coverage')
  getCoverage(@UserId() userId: string) {
    return this.coverage.getCoverage(userId);
  }

  /** Student asks their school admins to renew / upgrade (throttled). */
  @Post('subscriptions/request-school-renewal')
  requestSchoolRenewal(@UserId() userId: string) {
    return this.coverage.requestSchoolRenewal(userId);
  }

  @Get('subscriptions/plans')
  getPlans() {
    return this.subscriptionsService.getSubscriptionPlans();
  }

  @Post('api/verify-paystack')
  verifyPaystack(
    @Body()
    body: {
      reference: string;
      userId?: string;
      planType?: string;
      selectedPlan?: string;
      billingCycle: 'monthly' | 'yearly';
    },
    @UserId() userId: string,
  ) {
    return this.subscriptionsService.verifyPaystackPayment({
      ...body,
      userId: userId || '',
    });
  }
}
