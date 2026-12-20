import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthService } from './auth.service.js';
import { AccountService } from './account.service.js';
import {
  FirstLoginChangePasswordDto,
  GoogleExchangeDto,
  InstitutionLoginDto,
  LoginDto,
  RegisterDto,
  ResendLoginOtpDto,
  VerifyLoginOtpDto,
} from './dto/auth.dto.js';
import { Public } from '../../common/decorators/public.decorator.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { AuditAction } from '../../common/decorators/audit-action.decorator.js';

@Controller()
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly accountService: AccountService,
  ) {}

  /** The signed-in user from a verified token only (never a userId passed in the request). */
  private ownUserId(req: Request): string {
    const r = req as any;
    return r?.authVerified === true ? String(r?.user?.id || r?.user?.sub || '').trim() : '';
  }

  private resolveGoogleCallbackUrl(req: Request): string {
    const explicit = process.env.GOOGLE_CALLBACK_URL?.trim();
    if (explicit) return explicit;

    const configuredApi = (
      process.env.PUBLIC_API_URL ||
      process.env.API_BASE_URL ||
      ''
    )
      .trim()
      .replace(/\/$/, '');
    if (configuredApi) {
      return `${configuredApi}/auth/google/callback`;
    }

    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim();
    const forwardedHost = String(req.headers['x-forwarded-host'] || '')
      .split(',')[0]
      .trim();
    const proto = forwardedProto || req.protocol || 'https';
    const host = forwardedHost || req.get('host') || 'localhost:8083';
    return `${proto}://${host}/auth/google/callback`;
  }

  @Public()
  @Get('auth/google/status')
  googleStatus() {
    return { enabled: this.authService.isGoogleAuthConfigured() };
  }

  @Public()
  @Get('auth/google/start')
  async googleStart(
    @Query('redirectUri') redirectUri: string,
    @Query('role') role: string | undefined,
    @Query('referralCode') referralCode: string | undefined,
    @Query('mode') mode: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    try {
      const url = await this.authService.buildGoogleAuthStartUrl({
        callbackUrl: this.resolveGoogleCallbackUrl(req),
        redirectUri,
        role,
        referralCode,
        mode,
      });
      return res.redirect(302, url);
    } catch (err: any) {
      if (redirectUri && this.authService.isAllowedRedirectUri(redirectUri)) {
        return res.redirect(
          302,
          this.authService.appendQueryParams(redirectUri, {
            error: err?.message || 'Google sign-in is unavailable right now.',
          }),
        );
      }
      return res.status(400).json({
        success: false,
        message: err?.message || 'Google sign-in is unavailable right now.',
      });
    }
  }

  @Public()
  @Get('auth/google/callback')
  async googleCallback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const clientRedirectUrl = await this.authService.handleGoogleOAuthCallback({
      code,
      state,
      error,
      callbackUrl: this.resolveGoogleCallbackUrl(req),
    });
    return res.redirect(302, clientRedirectUrl);
  }

  @Public()
  @Post('auth/google/exchange')
  @AuditAction('USER_GOOGLE_AUTH', 'User')
  exchangeGoogleCode(@Body() dto: GoogleExchangeDto) {
    return this.authService.exchangeGoogleCode(dto.code);
  }

  @Public()
  @Post('auth/register')
  @AuditAction('USER_REGISTER', 'User')
  register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  @Public()
  @Post('auth/login')
  @AuditAction('USER_LOGIN', 'User')
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto);
  }

  @Public()
  @Post('auth/institution-login')
  @AuditAction('INSTITUTION_LOGIN', 'Membership')
  institutionLogin(@Body() dto: InstitutionLoginDto) {
    return this.authService.institutionLogin(dto);
  }

  @Public()
  @Post('auth/verify-login-otp')
  @AuditAction('VERIFY_LOGIN_OTP', 'User')
  verifyLoginOtp(@Body() dto: VerifyLoginOtpDto) {
    return this.authService.verifyLoginOtp(dto);
  }

  @Public()
  @Post('auth/resend-login-otp')
  @AuditAction('RESEND_LOGIN_OTP', 'User')
  resendLoginOtp(@Body() dto: ResendLoginOtpDto) {
    return this.authService.resendLoginOtp(dto);
  }

  @Post('auth/first-login-change-password')
  @AuditAction('FIRST_LOGIN_PASSWORD_CHANGED', 'User')
  firstLoginChangePassword(
    @UserId() userId: string,
    @Body() dto: FirstLoginChangePasswordDto,
  ) {
    return this.authService.firstLoginChangePassword(userId, dto.newPassword);
  }

  /** Ends this device's session (token stops working at once). Safe to call with an expired token. */
  @Public()
  @Post('auth/logout')
  logout(@Headers('authorization') authHeader?: string) {
    return this.authService.logout(authHeader);
  }

  @Get('auth/session')
  getSession(@Headers('authorization') authHeader?: string) {
    return this.authService.getSessionFromToken(authHeader);
  }

  @Get('auth/entitlements')
  getEntitlements(@UserId() userId: string) {
    return this.authService.getUserEntitlements(userId);
  }

  @Get('api/auth/entitlements')
  getEntitlementsApi(@UserId() userId: string) {
    return this.authService.getUserEntitlements(userId);
  }

  /** Step 1: email a 6-digit reset code. Body { identifier } (email or login ID); { email } still works. */
  @Public()
  @Post('auth/forgot-password')
  forgotPassword(@Body() body: { identifier?: string; email?: string }) {
    return this.accountService.requestPasswordReset(body?.identifier ?? body?.email);
  }

  /** Step 2: { ticket, code, newPassword } sets the new password and signs out every device. */
  @Public()
  @Post('auth/reset-password')
  @AuditAction('PASSWORD_RESET', 'User')
  resetPassword(@Body() body: { ticket?: string; code?: string; newPassword?: string; accountId?: string }) {
    return this.accountService.resetPassword(body);
  }

  /** Body { password?, confirm: 'DELETE' }. Anonymises the signed-in account. */
  @Delete('auth/delete-account')
  @AuditAction('ACCOUNT_DELETED', 'User')
  deleteAccount(@Req() req: Request, @Body() body: { password?: string; confirm?: string }) {
    return this.accountService.deleteAccount(this.ownUserId(req), body || {});
  }

  /**
   * Compatibility route for studentspark_backend/server.js DELETE /delete-account
   */
  @Delete('delete-account')
  @AuditAction('ACCOUNT_DELETED', 'User')
  deleteAccountCompat(@Req() req: Request, @Body() body: { password?: string; confirm?: string }) {
    return this.accountService.deleteAccount(this.ownUserId(req), body || {});
  }
}
