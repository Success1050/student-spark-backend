import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { randomInt, randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { isDeliverableEmail, normalizeNigerianPhone } from '../../common/utils/credentials.util.js';
import {
  assertPasswordNotUsedBySameEmail,
  describeAccountForPicker,
} from '../../common/utils/same-email-accounts.util.js';
import { EmailNotificationProvider } from '../notifications/providers/email-notification.provider.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AuthSessionsService } from './auth-sessions.service.js';

export const PASSWORD_RESET_PURPOSE = 'PASSWORD_RESET';
const RESET_CODE_MINUTES = 10;
const RESET_MAX_ATTEMPTS = 5;
const RESET_RESEND_SECONDS = 60;
const ADMIN_HELP_CATEGORY = 'PASSWORD_RESET_HELP';
const GENERIC_SENT_MESSAGE = "If an account matches, we've sent a 6-digit code to its email.";
const BAD_CODE_MESSAGE = 'This code is not valid any more. Request a new one.';

/** Same rule as sign-up and first-login password change everywhere else (at least 6 characters). */
export function assertNewPasswordRules(password: unknown): string {
  const pw = typeof password === 'string' ? password : '';
  if (pw.length < 6) throw new BadRequestException('Password must be at least 6 characters.');
  if (pw.length > 128) throw new BadRequestException('Password must be 128 characters or fewer.');
  return pw;
}

function maskEmail(email: string): string {
  const parts = email.split('@');
  if (parts.length !== 2) return email;
  const name = parts[0];
  const masked = name.length <= 2 ? name[0] + '*' : name[0] + '***' + name[name.length - 1];
  return `${masked}@${parts[1]}`;
}

/**
 * Forgot password (emailed 6-digit code) and self-service account deletion.
 * Works for every kind of account: independent users, school members and school admins.
 */
@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailProvider: EmailNotificationProvider,
    private readonly notifications: NotificationsService,
    private readonly sessions: AuthSessionsService,
  ) {}

  // ---------------------------------------------------------------------------
  // Forgot password
  // ---------------------------------------------------------------------------

  async requestPasswordReset(rawIdentifier: string | undefined | null) {
    const identifier = String(rawIdentifier || '').trim();
    if (!identifier) throw new BadRequestException('Enter your email or login ID.');
    if (identifier.length > 200) throw new BadRequestException('That email or login ID is too long.');
    const looksLikeEmail = identifier.includes('@');
    // A parent who joined by phone may type it in any common format (0803..., +234 803...).
    const phone = looksLikeEmail ? null : normalizeNigerianPhone(identifier);

    const user = await this.prisma.user.findFirst({
      where: {
        deletedAt: null,
        OR: [
          { email: { equals: identifier, mode: 'insensitive' } },
          { loginId: { equals: identifier, mode: 'insensitive' } },
          { memberships: { some: { loginId: { equals: identifier, mode: 'insensitive' } } } },
          ...(phone ? [{ loginId: phone }, { memberships: { some: { loginId: phone } } }] : []),
        ],
      },
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        loginId: true,
        school: { select: { id: true, name: true } },
        memberships: {
          select: {
            id: true,
            role: true,
            loginId: true,
            isDefault: true,
            schoolId: true,
            school: { select: { id: true, name: true } },
          },
        },
      },
    });

    // Unknown identifier: same shape as a real send, so nobody can probe which accounts exist.
    if (!user) {
      return {
        success: true,
        ticket: `reset_${randomUUID()}`,
        maskedEmail: looksLikeEmail ? maskEmail(identifier.toLowerCase()) : null,
        resendInSeconds: RESET_RESEND_SECONDS,
        message: GENERIC_SENT_MESSAGE,
      };
    }

    if (!isDeliverableEmail(user.email)) {
      return this.schoolAdminResetPath(user, identifier);
    }

    // One code per minute per account: repeat taps get the same ticket back.
    const recent = await this.prisma.loginOtp.findFirst({
      where: {
        userId: user.id,
        purpose: PASSWORD_RESET_PURPOSE,
        isUsed: false,
        createdAt: { gte: new Date(Date.now() - RESET_RESEND_SECONDS * 1000) },
      },
      orderBy: { createdAt: 'desc' },
      select: { tempTicket: true, createdAt: true },
    });
    if (recent) {
      const waited = Math.floor((Date.now() - recent.createdAt.getTime()) / 1000);
      return {
        success: true,
        ticket: recent.tempTicket,
        maskedEmail: maskEmail(user.email),
        resendInSeconds: Math.max(1, RESET_RESEND_SECONDS - waited),
        message: 'We just sent you a code. Check your email, or wait a minute to get a new one.',
      };
    }

    await this.prisma.loginOtp.updateMany({
      where: { userId: user.id, purpose: PASSWORD_RESET_PURPOSE, isUsed: false },
      data: { isUsed: true },
    });
    const code = randomInt(100000, 1000000).toString();
    const tempTicket = `reset_${randomUUID()}`;
    await this.prisma.loginOtp.create({
      data: {
        userId: user.id,
        code,
        tempTicket,
        purpose: PASSWORD_RESET_PURPOSE,
        expiresAt: new Date(Date.now() + RESET_CODE_MINUTES * 60 * 1000),
      },
    });

    if (process.env.NODE_ENV === 'development') {
      // Local development only: lets you reset without checking the inbox.
      console.log(`[AUTH OTP][DEV] Password reset code for ${user.email}: ${code}`);
    } else {
      console.log(`[AUTH OTP] Password reset code issued for ${maskEmail(user.email)}`);
    }

    void this.emailProvider
      .sendEmail({
        to: user.email,
        subject: `Your StudentSpark password reset code: ${code}`,
        // Short and plain on purpose (no emoji, images or links): keeps codes out of spam folders.
        html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#111;max-width:420px">
<p>Hello ${user.fullName || 'there'},</p>
<p>Use this code to reset your StudentSpark password:</p>
<p style="font-size:28px;font-weight:bold;letter-spacing:6px;margin:16px 0">${code}</p>
<p>It expires in ${RESET_CODE_MINUTES} minutes. If you did not ask for this, you can ignore this email. Your password will not change.</p>
<p>StudentSpark</p>
</div>`,
      })
      .catch((err) => {
        this.logger.warn(`Password reset email failed for ${maskEmail(user.email)}: ${err?.message}`);
      });

    return {
      success: true,
      ticket: tempTicket,
      maskedEmail: maskEmail(user.email),
      resendInSeconds: RESET_RESEND_SECONDS,
      message: GENERIC_SENT_MESSAGE,
    };
  }

  /** School-issued account with no real inbox: their school admin resets it for them. */
  private async schoolAdminResetPath(
    user: {
      id: string;
      fullName: string | null;
      role: string;
      loginId: string | null;
      school: { id: string; name: string } | null;
      memberships: Array<{
        role: string;
        loginId: string | null;
        isDefault: boolean;
        schoolId: string;
        school: { id: string; name: string };
      }>;
    },
    identifier: string,
  ) {
    const idLower = identifier.toLowerCase();
    const membership =
      user.memberships.find((m) => (m.loginId || '').toLowerCase() === idLower) ||
      user.memberships.find((m) => m.isDefault) ||
      user.memberships[0] ||
      null;
    const school = membership?.school || user.school || null;
    const role = String(membership?.role || user.role || '').toUpperCase();

    if (!school || role === 'SCHOOL_ADMIN' || role === 'SUPER_ADMIN') {
      return {
        success: true,
        needsSchoolAdmin: false,
        needsSupport: true,
        schoolName: school?.name || null,
        message:
          "This account has no email we can send a code to. Contact StudentSpark support and we'll help you reset it.",
      };
    }

    await this.notifySchoolAdmins(school.id, user, membership?.loginId || user.loginId || identifier).catch(
      (err) => this.logger.warn(`Could not notify school admins about a reset request: ${err?.message}`),
    );

    return {
      success: true,
      needsSchoolAdmin: true,
      schoolName: school.name,
      message: `Your account was set up by ${school.name}. Ask your school admin to reset your password. We've let them know.`,
    };
  }

  /** Tell the school's admins (at most once an hour per person asking). */
  private async notifySchoolAdmins(
    schoolId: string,
    user: { id: string; fullName: string | null },
    loginId: string,
  ) {
    const alreadyAsked = await this.prisma.notification.findFirst({
      where: {
        category: ADMIN_HELP_CATEGORY,
        createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
        dataJson: { path: ['requestUserId'], equals: user.id },
      },
      select: { id: true },
    });
    if (alreadyAsked) return;

    const admins = await this.prisma.membership.findMany({
      where: { schoolId, role: 'SCHOOL_ADMIN', status: 'ACTIVE', user: { deletedAt: null } },
      select: { userId: true },
    });
    const name = user.fullName || 'A member';
    for (const admin of admins) {
      await this.notifications.dispatchNotification({
        userId: admin.userId,
        schoolId,
        title: 'Password reset request',
        body: `${name} (${loginId}) forgot their password. Go to Members, find them and choose Reset password.`,
        category: ADMIN_HELP_CATEGORY,
        dataJson: { type: ADMIN_HELP_CATEGORY, requestUserId: user.id, loginId },
        channels: { inApp: true, push: true, email: false },
      });
    }
  }

  async resetPassword(dto: { ticket?: string; code?: string; newPassword?: string; accountId?: string }) {
    const ticket = String(dto?.ticket || '').trim();
    const code = String(dto?.code || '').trim();
    if (!ticket || !code) throw new BadRequestException('Enter the 6-digit code from your email.');
    const newPassword = assertNewPasswordRules(dto?.newPassword);

    const otp = await this.prisma.loginOtp.findUnique({
      where: { tempTicket: ticket },
      select: {
        id: true,
        userId: true,
        code: true,
        purpose: true,
        isUsed: true,
        attempts: true,
        expiresAt: true,
        user: { select: { id: true, email: true, fullName: true, deletedAt: true } },
      },
    });
    if (!otp || otp.purpose !== PASSWORD_RESET_PURPOSE || otp.isUsed || otp.user.deletedAt) {
      throw new BadRequestException(BAD_CODE_MESSAGE);
    }
    if (otp.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException('This code has expired. Request a new one.');
    }
    if (otp.attempts >= RESET_MAX_ATTEMPTS) {
      throw new BadRequestException('Too many wrong tries. Request a new code.');
    }
    if (otp.code !== code) {
      const updated = await this.prisma.loginOtp.update({
        where: { id: otp.id },
        data: { attempts: { increment: 1 } },
        select: { attempts: true },
      });
      const left = Math.max(0, RESET_MAX_ATTEMPTS - updated.attempts);
      throw new BadRequestException(
        left > 0 ? `Wrong code. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong tries. Request a new code.',
      );
    }

    // One email can own a personal account and accounts at different schools, each with its own
    // password. The code proves the inbox; then the person picks WHICH account to reset.
    let targetUserId = otp.userId;
    if (isDeliverableEmail(otp.user.email)) {
      const sameEmail = await this.prisma.user.findMany({
        where: { email: otp.user.email, deletedAt: null },
        include: { school: true, memberships: { include: { school: true } } },
        orderBy: { createdAt: 'asc' },
        take: 10,
      });
      if (sameEmail.length > 1) {
        const requested = String(dto?.accountId || '').trim();
        if (!requested) {
          return {
            success: true,
            needsAccountChoice: true,
            accounts: sameEmail.map((u) => describeAccountForPicker(u)),
            message: 'This email has more than one StudentSpark account. Choose the one to reset.',
          };
        }
        if (!sameEmail.some((u) => u.id === requested)) throw new BadRequestException(BAD_CODE_MESSAGE);
        targetUserId = requested;
      }
    }
    await assertPasswordNotUsedBySameEmail(this.prisma, otp.user.email, newPassword, targetUserId);

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: targetUserId },
        data: { passwordHash, mustChangePassword: false },
      }),
      this.prisma.membership.updateMany({
        where: { userId: targetUserId },
        data: { mustChangePassword: false },
      }),
      // Accounts waiting for their first sign-in are now set up.
      this.prisma.membership.updateMany({
        where: { userId: targetUserId, status: 'PENDING_FIRST_LOGIN' },
        data: { status: 'ACTIVE' },
      }),
      // The code is used up (it was issued for this email, whichever account it was stored on).
      this.prisma.loginOtp.updateMany({
        where: { userId: { in: [otp.userId, targetUserId] }, purpose: PASSWORD_RESET_PURPOSE, isUsed: false },
        data: { isUsed: true },
      }),
      this.prisma.refreshToken.deleteMany({ where: { userId: targetUserId } }),
    ]);
    // Sign out everywhere: old sessions must not survive a password reset.
    await this.sessions.revokeAll(targetUserId, 'RESET').catch(() => undefined);

    void this.emailProvider
      .sendEmail({
        to: otp.user.email,
        subject: 'Your StudentSpark password was changed',
        html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#111;max-width:420px">
<p>Hello ${otp.user.fullName || 'there'},</p>
<p>Your StudentSpark password was just changed and you were signed out on all devices.</p>
<p>If this was not you, reset your password again now and contact StudentSpark support.</p>
<p>StudentSpark</p>
</div>`,
      })
      .catch(() => undefined);

    return { success: true, message: 'Password changed. Sign in with your new password.' };
  }

  // ---------------------------------------------------------------------------
  // Delete account
  // ---------------------------------------------------------------------------

  async deleteAccount(userId: string, dto: { password?: string; confirm?: string }) {
    if (!userId) throw new UnauthorizedException('Sign in again to delete your account.');
    if (String(dto?.confirm || '').trim() !== 'DELETE') {
      throw new BadRequestException('Type DELETE to confirm.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        schoolId: true,
        passwordHash: true,
        deletedAt: true,
        memberships: {
          select: {
            schoolId: true,
            role: true,
            status: true,
            isRestrictedAdmin: true,
            school: { select: { name: true } },
          },
        },
      },
    });
    if (!user || user.deletedAt) throw new NotFoundException('This account no longer exists.');
    if (user.role === 'SUPER_ADMIN') {
      throw new ForbiddenException('Super admin accounts cannot be deleted here.');
    }

    if (user.passwordHash) {
      const password = typeof dto?.password === 'string' ? dto.password : '';
      if (!password) throw new BadRequestException('Enter your password.');
      if (!(await bcrypt.compare(password, user.passwordHash))) {
        throw new BadRequestException('Wrong password.');
      }
    }

    await this.assertNotSoleSchoolAdmin(user);

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: {
          deletedAt: now,
          email: `deleted+${user.id}@deleted.invalid`,
          fullName: 'Deleted user',
          username: null,
          passwordHash: null,
          loginId: null,
          studentCode: null,
          avatarUrl: null,
          reportParentEmail: null,
          motivation: null,
          courses: [],
          mustChangePassword: false,
          notifyInApp: false,
          notifyPush: false,
          notifyEmail: false,
          autoUseCredits: false,
        },
      });
      // School records (grades, attendance, fees) stay linked to the anonymised row; access ends.
      await tx.membership.updateMany({
        where: { userId: user.id },
        data: { status: 'SUSPENDED', loginId: null, isDefault: false, mustChangePassword: false },
      });
      await tx.teacherProfile.updateMany({ where: { userId: user.id }, data: { phoneNumber: null, address: null } });
      // A parent's links to children mean nothing once the parent account is gone.
      await tx.parentChildLink.deleteMany({ where: { parentId: user.id } });

      // Sign-in material.
      await tx.refreshToken.deleteMany({ where: { userId: user.id } });
      await tx.devicePushToken.deleteMany({ where: { userId: user.id } });
      await tx.trustedDevice.deleteMany({ where: { userId: user.id } });
      await tx.loginOtp.deleteMany({ where: { userId: user.id } });

      // Personal study content (nothing a school record depends on).
      await tx.studyTask.deleteMany({ where: { userId: user.id } });
      await tx.studyPlan.deleteMany({ where: { userId: user.id } });
      await tx.focusSession.deleteMany({ where: { userId: user.id } });
      await tx.studySubject.deleteMany({ where: { userId: user.id } });
      await tx.studyPartner.deleteMany({ where: { OR: [{ fromUserId: user.id }, { toUserId: user.id }] } });
      await tx.topicMastery.deleteMany({ where: { userId: user.id } });
      await tx.reviewItem.deleteMany({ where: { userId: user.id } });
      await tx.drillSession.deleteMany({ where: { userId: user.id } });
      await tx.weeklyStudyReport.deleteMany({ where: { userId: user.id } });
      await tx.examTrackEnrollment.deleteMany({ where: { userId: user.id } });
      await tx.userCourse.deleteMany({ where: { userId: user.id } });
      await tx.notification.deleteMany({ where: { userId: user.id } });
      // Only private quizzes/notes: class material and anything with CBT submissions stays.
      await tx.quiz.deleteMany({
        where: { userId: user.id, schoolId: null, classId: null, isClassCbt: false, cbtSubmissions: { none: {} } },
      });
      await tx.note.deleteMany({
        where: { userId: user.id, schoolId: null, classId: null, isClassNote: false },
      });
    });

    await this.sessions.revokeAll(user.id, 'DELETED').catch(() => undefined);
    this.logger.log(`Account ${user.id} deleted (anonymised) by its owner.`);
    return { success: true, message: 'Your account has been deleted.' };
  }

  /** A school must always keep at least one full (unrestricted) admin. */
  private async assertNotSoleSchoolAdmin(user: {
    id: string;
    role: string;
    schoolId: string | null;
    memberships: Array<{
      schoolId: string;
      role: string;
      status: string;
      isRestrictedAdmin: boolean;
      school: { name: string };
    }>;
  }) {
    const adminSchools = new Map<string, string>();
    for (const m of user.memberships) {
      if (m.role === 'SCHOOL_ADMIN' && m.status === 'ACTIVE' && !m.isRestrictedAdmin) {
        adminSchools.set(m.schoolId, m.school.name);
      }
    }
    // Older accounts: admin of a school through User.role/schoolId only.
    if (user.role === 'SCHOOL_ADMIN' && user.schoolId && !user.memberships.some((m) => m.schoolId === user.schoolId)) {
      const school = await this.prisma.school.findUnique({ where: { id: user.schoolId }, select: { name: true } });
      if (school) adminSchools.set(user.schoolId, school.name);
    }

    for (const [schoolId, schoolName] of adminSchools) {
      const others = await this.prisma.membership.count({
        where: {
          schoolId,
          role: 'SCHOOL_ADMIN',
          status: 'ACTIVE',
          isRestrictedAdmin: false,
          userId: { not: user.id },
          user: { deletedAt: null, isSuspended: false },
        },
      });
      const legacyOthers = others
        ? 0
        : await this.prisma.user.count({
            where: {
              schoolId,
              role: 'SCHOOL_ADMIN',
              id: { not: user.id },
              deletedAt: null,
              isSuspended: false,
              memberships: { none: { schoolId } },
            },
          });
      if (others + legacyOthers === 0) {
        throw new ForbiddenException({
          code: 'SOLE_SCHOOL_ADMIN',
          message: `You are the only full admin of ${schoolName}. Add another admin first.`,
        });
      }
    }
  }
}
