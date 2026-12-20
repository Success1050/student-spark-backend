import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { SignJWT } from 'jose';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { AuditLogService } from '../audit-log/audit-log.service.js';
import { EmailNotificationProvider } from '../notifications/providers/email-notification.provider.js';
import { SchoolEntitlementsService } from '../entitlements/school-entitlements.service.js';

@Injectable()
export class SuperAdminAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly emailProvider: EmailNotificationProvider,
    private readonly entitlements: SchoolEntitlementsService,
  ) {}

  private getJwtSecret(): Uint8Array {
    const secret =
      process.env.JWT_SECRET ||
      process.env.JWT_ACCESS_SECRET ||
      'studentspark-default-secret-key';
    return new TextEncoder().encode(secret);
  }

  private maskEmail(email: string): string {
    const parts = email.split('@');
    if (parts.length !== 2) return email;
    const name = parts[0];
    const masked =
      name.length <= 2
        ? `${name[0] || '*'}*`
        : `${name[0]}***${name[name.length - 1]}`;
    return `${masked}@${parts[1]}`;
  }

  private formatSuperAdminUser(user: {
    id: string;
    email: string;
    fullName: string | null;
    username: string | null;
    avatarUrl: string | null;
    role: string;
    isSuperAdminActive: boolean;
    superAdminPermissionTier: string | null;
    lastLoginAt: Date | null;
    createdAt: Date;
  }) {
    return {
      id: user.id,
      email: user.email,
      fullName: user.fullName || user.username || 'SuperAdmin Operator',
      username: user.username || user.fullName || user.email.split('@')[0],
      avatarUrl: user.avatarUrl,
      role: 'SUPER_ADMIN' as const,
      isSuperAdminActive: user.isSuperAdminActive,
      superAdminPermissionTier: user.superAdminPermissionTier || 'ROOT',
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
    };
  }

  private async issueSuperAdminSession(user: {
    id: string;
    email: string;
    fullName: string | null;
    username: string | null;
    avatarUrl: string | null;
    role: string;
    isSuperAdminActive: boolean;
    superAdminPermissionTier: string | null;
    lastLoginAt: Date | null;
    createdAt: Date;
  }) {
    const now = new Date();
    await this.prisma.user
      .update({
        where: { id: user.id },
        data: { lastLoginAt: now },
      })
      .catch(() => undefined);

    this.entitlements.invalidateSuperAdmin(user.id);

    const permissionTier = user.superAdminPermissionTier || 'ROOT';
    const secret = this.getJwtSecret();

    const accessToken = await new SignJWT({
      sub: user.id,
      email: user.email,
      role: 'SUPER_ADMIN',
      superAdminPermissionTier: permissionTier,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('30d')
      .sign(secret);

    const refreshToken = await new SignJWT({
      sub: user.id,
      type: 'superadmin_refresh',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('90d')
      .sign(secret);

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 90);

    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: refreshToken,
        expiresAt,
      },
    });

    const formattedUser = this.formatSuperAdminUser({
      ...user,
      lastLoginAt: now,
    });

    void this.auditLog.record({
      userId: user.id,
      actorName: formattedUser.fullName,
      actorEmail: user.email,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_LOGIN_SUCCESS',
      entityType: 'User',
      entityId: user.id,
      metadata: { permissionTier },
    });

    return {
      success: true,
      requiresOtp: false,
      user: formattedUser,
      session: {
        access_token: accessToken,
        refresh_token: refreshToken,
        user: formattedUser,
      },
    };
  }

  private async generateAndSendSuperAdminOtp(user: {
    id: string;
    email: string;
    fullName: string | null;
  }) {
    await this.prisma.loginOtp.updateMany({
      where: { userId: user.id, isUsed: false, purpose: 'LOGIN' },
      data: { isUsed: true },
    });

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const tempTicket = `sa_ticket_${randomUUID()}`;
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await this.prisma.loginOtp.create({
      data: {
        userId: user.id,
        code,
        tempTicket,
        expiresAt,
      },
    });

    if (process.env.NODE_ENV === 'development') {
      // Local development only: lets you sign in without checking the inbox.
      console.log(`[SUPERADMIN OTP][DEV] Code for ${user.email}: ${code}`);
    } else {
      console.log(
        `[SUPERADMIN OTP] Verification code issued for ${this.maskEmail(user.email)}`,
      );
    }

    const html = this.emailProvider.buildBrandedEmailHtml({
      recipientName: user.fullName || 'SuperAdmin Operator',
      title: 'SuperAdmin Console Verification Code',
      category: 'SECURITY • SUPERADMIN',
      body: `Use this 6-digit verification code to sign in to the StudentSpark SuperAdmin Command Center:\n\nVerification Code: ${code}\n\nThis code expires in 10 minutes. If you did not request this login, revoke active sessions immediately.`,
    });

    void this.emailProvider
      .sendEmail({
        to: user.email,
        subject: `${code} is your StudentSpark SuperAdmin Verification Code`,
        html,
      })
      .catch((err) => {
        console.warn(
          `[SUPERADMIN OTP] Email delivery warning for ${user.email}: ${String(err)}`,
        );
      });

    return {
      success: true,
      requiresOtp: true,
      tempTicket,
      maskedEmail: this.maskEmail(user.email),
      message:
        'A 6-digit SuperAdmin verification code has been sent to your registered email.',
    };
  }

  async login(dto: { email?: string; password?: string }) {
    const email = dto?.email?.trim().toLowerCase();
    const password = dto?.password;

    if (!email || !password) {
      throw new BadRequestException('Email and password are required');
    }

    // One email can own several accounts; the platform-admin one is what matters here.
    const user =
      (await this.prisma.user.findFirst({ where: { email, role: 'SUPER_ADMIN' } })) ??
      (await this.prisma.user.findFirst({ where: { email } }));

    if (
      !user ||
      !user.passwordHash ||
      user.role !== 'SUPER_ADMIN' ||
      !user.isSuperAdminActive
    ) {
      void this.auditLog.record({
        userId: user?.id || null,
        actorName: user?.fullName || null,
        actorEmail: email,
        actorRole: user?.role || 'UNKNOWN',
        action: 'UNAUTHORIZED_SUPERADMIN_LOGIN_ATTEMPT',
        entityType: 'User',
        entityId: user?.id || null,
        metadata: {
          reason: !user
            ? 'EMAIL_NOT_FOUND'
            : user.role !== 'SUPER_ADMIN'
              ? 'NON_SUPERADMIN_ROLE'
              : 'OPERATOR_DISABLED',
        },
      });
      throw new ForbiddenException(
        'Access denied. This portal is restricted strictly to authorized SuperAdmin operators.',
      );
    }

    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      void this.auditLog.record({
        userId: user.id,
        actorName: user.fullName,
        actorEmail: user.email,
        actorRole: 'SUPER_ADMIN',
        action: 'SUPERADMIN_INVALID_PASSWORD',
        entityType: 'User',
        entityId: user.id,
      });
      throw new UnauthorizedException('Invalid email or password');
    }

    const config = await this.prisma.platformConfig.findUnique({
      where: { key: 'GLOBAL' },
      select: { requireSuperAdminOtp: true },
    });
    const requireOtp = config ? config.requireSuperAdminOtp : true;

    if (!requireOtp) {
      return this.issueSuperAdminSession(user);
    }

    return this.generateAndSendSuperAdminOtp(user);
  }

  async verifyOtp(dto: { tempTicket?: string; code?: string }) {
    const tempTicket = dto?.tempTicket?.trim();
    const code = dto?.code?.trim();

    if (!tempTicket || !code || !tempTicket.startsWith('sa_ticket_')) {
      throw new BadRequestException(
        'Valid SuperAdmin verification ticket and 6-digit code are required',
      );
    }

    const otpRecord = await this.prisma.loginOtp.findUnique({
      where: { tempTicket },
      include: { user: true },
    });

    if (!otpRecord || otpRecord.purpose !== 'LOGIN' || otpRecord.isUsed || new Date() > otpRecord.expiresAt) {
      throw new UnauthorizedException(
        'Verification session invalid or expired. Please sign in again.',
      );
    }

    if (otpRecord.attempts >= 5) {
      throw new UnauthorizedException(
        'Too many incorrect verification attempts. Please sign in again.',
      );
    }

    if (otpRecord.code !== code) {
      await this.prisma.loginOtp.update({
        where: { id: otpRecord.id },
        data: { attempts: { increment: 1 } },
      });
      const remaining = Math.max(0, 4 - otpRecord.attempts);
      throw new BadRequestException(
        `Incorrect verification code. ${remaining} attempt(s) remaining.`,
      );
    }

    const user = otpRecord.user;
    if (user.role !== 'SUPER_ADMIN' || !user.isSuperAdminActive) {
      throw new ForbiddenException(
        'Access revoked or restricted strictly to active SuperAdmin operators.',
      );
    }

    await this.prisma.loginOtp.update({
      where: { id: otpRecord.id },
      data: { isUsed: true },
    });

    return this.issueSuperAdminSession(user);
  }

  async resendOtp(dto: { tempTicket?: string }) {
    const tempTicket = dto?.tempTicket?.trim();
    if (!tempTicket || !tempTicket.startsWith('sa_ticket_')) {
      throw new BadRequestException('Valid SuperAdmin session ticket required');
    }

    const otpRecord = await this.prisma.loginOtp.findUnique({
      where: { tempTicket },
      include: { user: true },
    });

    if (!otpRecord || otpRecord.purpose !== 'LOGIN') {
      throw new BadRequestException(
        'Verification session expired. Please sign in again.',
      );
    }

    if (
      otpRecord.user.role !== 'SUPER_ADMIN' ||
      !otpRecord.user.isSuperAdminActive
    ) {
      throw new ForbiddenException(
        'SuperAdmin privileges inactive or revoked.',
      );
    }

    return this.generateAndSendSuperAdminOtp(otpRecord.user);
  }

  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        fullName: true,
        username: true,
        avatarUrl: true,
        role: true,
        isSuperAdminActive: true,
        superAdminPermissionTier: true,
        lastLoginAt: true,
        createdAt: true,
      },
    });

    if (!user || user.role !== 'SUPER_ADMIN' || !user.isSuperAdminActive) {
      throw new ForbiddenException('Active SuperAdmin operator not found');
    }

    return {
      success: true,
      user: this.formatSuperAdminUser(user),
    };
  }
}
