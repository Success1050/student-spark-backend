import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard.js';
import { SuperAdminAuthService } from './super-admin-auth.service.js';

@Controller(['super-admin/auth', 'api/super-admin/auth'])
export class SuperAdminAuthController {
  constructor(private readonly superAdminAuth: SuperAdminAuthService) {}

  @Public()
  @Post('login')
  login(@Body() body: { email?: string; password?: string }) {
    return this.superAdminAuth.login(body);
  }

  @Public()
  @Post('verify-otp')
  verifyOtp(@Body() body: { tempTicket?: string; code?: string }) {
    return this.superAdminAuth.verifyOtp(body);
  }

  @Public()
  @Post('resend-otp')
  resendOtp(@Body() body: { tempTicket?: string }) {
    return this.superAdminAuth.resendOtp(body);
  }

  @Get('me')
  @UseGuards(SuperAdminGuard)
  getProfile(@UserId() userId: string) {
    return this.superAdminAuth.getProfile(userId);
  }
}
