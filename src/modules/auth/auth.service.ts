import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import axios from 'axios';
import * as bcrypt from 'bcryptjs';
import { SignJWT, createRemoteJWKSet, jwtVerify } from 'jose';
import {
  isDeliverableEmail,
  normalizeNigerianPhone,
  requireDeliverableEmail,
} from '../../common/utils/credentials.util.js';
import { createHash, randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import {
  FirstLoginChangePasswordDto,
  InstitutionLoginDto,
  LoginDto,
  RegisterDto,
  ResendLoginOtpDto,
  VerifyLoginOtpDto,
} from './dto/auth.dto.js';
import { EmailNotificationProvider } from '../notifications/providers/email-notification.provider.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AuthSessionsService } from './auth-sessions.service.js';
import {
  assertPasswordNotUsedBySameEmail,
  describeAccountForPicker,
} from '../../common/utils/same-email-accounts.util.js';
import {
  INDEPENDENT_FEATURE_CATALOG,
  SCHOOL_MODULE_CATALOG,
  SchoolEntitlementsService,
} from '../entitlements/school-entitlements.service.js';
import { ANNOUNCEMENT_LINKS, cleanAnnouncementLink } from '../super-admin/announcement-links.js';

const GOOGLE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/oauth2/v3/certs'),
);

/**
 * Replaces supabase.auth.* (signUp, signInWithPassword, getSession, resetPasswordForEmail)
 * and /delete-account in studentspark_backend/server.js
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailProvider: EmailNotificationProvider,
    private readonly notifications: NotificationsService,
    private readonly entitlements: SchoolEntitlementsService,
    private readonly sessions: AuthSessionsService,
  ) {}

  /**
   * Welcome notification for a new sign-up. Uses the super admin's custom welcome message
   * (Super Admin → Broadcasts) when it is switched on and the user is in its audience;
   * otherwise the standard welcome. {name} in the message becomes the user's name.
   */
  private async sendWelcomeMessage(
    user: { id: string; role: string; schoolId: string | null },
    fullName: string,
  ) {
    try {
      const cfg = await this.prisma.platformConfig
        .findUnique({
          where: { key: 'GLOBAL' },
          select: {
            welcomeMessageEnabled: true,
            welcomeMessageTitle: true,
            welcomeMessageBody: true,
            welcomeMessageAudience: true,
            welcomeMessageChannels: true,
            welcomeMessageOpenTarget: true,
          },
        })
        .catch(() => null);
      const isIndependent = user.role === 'STUDENT' && !user.schoolId;
      const useCustom =
        Boolean(cfg?.welcomeMessageEnabled && cfg.welcomeMessageTitle && cfg.welcomeMessageBody) &&
        (cfg!.welcomeMessageAudience === 'ALL' || isIndependent);
      const name = fullName || 'there';

      if (useCustom) {
        const channels = cfg!.welcomeMessageChannels?.length ? cfg!.welcomeMessageChannels : ['IN_APP', 'PUSH'];
        const fill = (t: string) => t.replace(/\{name\}/gi, name);
        await this.notifications.dispatchNotification({
          userId: user.id,
          title: fill(cfg!.welcomeMessageTitle!),
          body: fill(cfg!.welcomeMessageBody!),
          category: 'SYSTEM',
          deepLink: ANNOUNCEMENT_LINKS[cleanAnnouncementLink(cfg!.welcomeMessageOpenTarget, 'NOTIFICATIONS')],
          channels: {
            inApp: channels.includes('IN_APP'),
            push: channels.includes('PUSH'),
            email: channels.includes('EMAIL'),
          },
          emailSubject: fill(cfg!.welcomeMessageTitle!),
        });
        return;
      }

      await this.notifications.dispatchNotification({
        userId: user.id,
        title: '🎉 Welcome to StudentSpark!',
        body: `Hi ${name}, your AI study companion, E-Library, and smart academic tracker are ready. Upload your first note to get started!`,
        category: 'SYSTEM',
        deepLink: '/(main)/notesQuizes',
        channels: { inApp: true, push: true, email: true },
        emailSubject: 'Welcome to StudentSpark — Your AI Academic Super-App!',
      });
    } catch {
      // A welcome message must never break sign-up.
    }
  }

  /**
   * Plan seat limit for students joining with a school code (only while school subscriptions are
   * enforced). Same counting as SchoolsService.getSeatUsage.
   */
  private async assertStudentSeatFree(schoolId: string) {
    const flags = await this.entitlements.getBillingEnforcementFlags();
    if (!flags.enforceInstitutionSubscriptions) return;
    const [school, limits] = await Promise.all([
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } }),
      this.entitlements.getSeatLimits(schoolId),
    ]);
    const limit = limits.students;
    if (!school || limit === null) return;
    const [members, profiles] = await Promise.all([
      this.prisma.membership.count({ where: { schoolId, role: 'STUDENT' } }),
      this.prisma.studentProfile.count({ where: { schoolId } }),
    ]);
    if (Math.max(members, profiles) + 1 > limit) {
      throw new ForbiddenException({
        code: 'SEAT_LIMIT_REACHED',
        kind: 'students',
        limit,
        message: `${school.name} has no free student places on its StudentSpark plan right now. Ask your school to add more seats, or sign up without the school code for now.`,
      });
    }
  }

  private assertSchoolNotSuspended(
    school:
      | {
          isActive?: boolean | null;
          subscriptionStatus?: string | null;
          suspensionReason?: string | null;
          name?: string | null;
        }
      | null
      | undefined,
  ) {
    if (
      school &&
      (school.isActive === false || school.subscriptionStatus === 'SUSPENDED')
    ) {
      const reasonSuffix = school.suspensionReason
        ? `: ${school.suspensionReason}`
        : ' by StudentSpark Administration. None of its accounts can sign in until reinstated.';
      throw new ForbiddenException({
        code: 'SCHOOL_SUSPENDED',
        suspensionReason: school.suspensionReason || null,
        message: `${school.name || 'Your institution'} has been suspended${reasonSuffix}`,
      });
    }
  }

  private assertUserNotSuspended(
    user:
      | {
          role?: string | null;
          isSuspended?: boolean | null;
          suspensionReason?: string | null;
        }
      | null
      | undefined,
    membership?: { status?: string | null } | null,
  ) {
    if (!user) return;
    if (
      String(user.role || '').toUpperCase() !== 'SUPER_ADMIN' &&
      (user.isSuspended || membership?.status === 'SUSPENDED')
    ) {
      throw new ForbiddenException({
        code: 'ACCOUNT_SUSPENDED',
        suspensionReason: user.suspensionReason || null,
        message: user.suspensionReason
          ? `Your account has been suspended: ${user.suspensionReason}`
          : 'Your account has been suspended by StudentSpark Administration. You cannot sign in until reinstated.',
      });
    }
  }

  private getJwtSecret(): Uint8Array {
    const secret =
      process.env.JWT_SECRET ||
      process.env.JWT_ACCESS_SECRET ||
      'studentspark-default-secret-key';
    return new TextEncoder().encode(secret);
  }

  private async signTokens(user: {
    id: string;
    email: string;
    role: string;
    schoolId?: string | null;
    plan: string;
  }) {
    const secret = this.getJwtSecret();
    // One device per account per tenant: this sign-in replaces older sessions for the tenant.
    const sid = await this.sessions.startSession(user.id, user.schoolId ?? null);

    const accessToken = await new SignJWT({
      sub: user.id,
      email: user.email,
      role: user.role,
      schoolId: user.schoolId ?? null,
      plan: user.plan,
      sid,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('30d')
      .sign(secret);

    const refreshToken = await new SignJWT({
      sub: user.id,
      type: 'refresh',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      // Unique id: two sign-ins in the same second must not produce the same token (unique column).
      .setJti(randomUUID())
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

    return { accessToken, refreshToken };
  }

  /** What a school admin may use: restricted admins only see their areas (see ADMIN_PERMISSIONS). */
  private adminAccessOf(role: string | null | undefined, membership: any) {
    const isAdmin = String(role || '').toUpperCase() === 'SCHOOL_ADMIN';
    const isRestrictedAdmin = isAdmin && Boolean(membership?.isRestrictedAdmin);
    return {
      isRestrictedAdmin,
      adminPermissions: isRestrictedAdmin ? ((membership?.adminPermissions as string[]) || []) : [],
    };
  }

  private formatAuthUser(user: {
    id: string;
    email: string;
    fullName: string | null;
    username: string | null;
    avatarUrl: string | null;
    role: string;
    schoolId: string | null;
    classId: string | null;
    plan: string;
    referralCode: string;
    passwordHash?: string | null;
  }) {
    return {
      id: user.id,
      user_id: user.id,
      // Clients ask for the password before deleting the account only when one is set.
      hasPassword: user.passwordHash === undefined ? undefined : Boolean(user.passwordHash),
      email: user.email,
      fullName: user.fullName || user.username || user.email.split('@')[0],
      full_name: user.fullName || user.username || user.email.split('@')[0],
      username: user.username || user.fullName || user.email.split('@')[0],
      avatarUrl: user.avatarUrl,
      avatar_url: user.avatarUrl,
      role: user.role,
      schoolId: user.schoolId,
      school_id: user.schoolId,
      classId: user.classId,
      plan: user.plan,
      referralCode: user.referralCode,
      referral_code: user.referralCode,
    };
  }

  async register(dto: RegisterDto) {
    const email = dto.email?.trim()?.toLowerCase();
    if (!email || !dto.password) {
      throw new BadRequestException('Email and password are required');
    }
    requireDeliverableEmail(email);


    const passwordHash = await bcrypt.hash(dto.password, 10);
    const uniqueRefCode = `SPARK-${randomUUID().slice(0, 6).toUpperCase()}`;

    let referredById: string | null = null;
    if (dto.referralCode?.trim()) {
      const referrer = await this.prisma.user.findUnique({
        where: { referralCode: dto.referralCode.trim().toUpperCase() },
      });
      if (referrer) {
        referredById = referrer.id;
      }
    }

    let schoolId: string | null = null;
    let classId: string | null = null;
    if (dto.schoolInviteCode?.trim()) {
      const code = dto.schoolInviteCode.trim().toUpperCase();
      const schoolClass = await this.prisma.schoolClass.findUnique({
        where: { inviteCode: code },
      });
      if (schoolClass) {
        schoolId = schoolClass.schoolId;
        classId = schoolClass.id;
      } else {
        const school = await this.prisma.school.findUnique({
          where: { schoolCode: code },
        });
        if (school) {
          schoolId = school.id;
        }
      }
    }

    const userRole =
      dto.role === 'TEACHER'
        ? 'TEACHER'
        : dto.role === 'PARENT'
          ? 'PARENT'
          : 'STUDENT';

    if (schoolId && userRole === 'TEACHER') {
      // A school code must never make someone staff: teachers are added by their school admin
      // (which also checks the plan's staff seats).
      throw new BadRequestException(
        "Teachers are added by their school's admin. Sign up without the school code, then ask your school admin to add you.",
      );
    }
    if (schoolId && userRole === 'PARENT') {
      // Parents link to their children, not to the school itself.
      schoolId = null;
      classId = null;
    }
    // One email = one personal account + one account per school. Only a clash in the same
    // place (personal, or this school) blocks sign-up.
    const existing = await this.prisma.user.findFirst({
      where: schoolId
        ? { email, OR: [{ schoolId }, { memberships: { some: { schoolId } } }] }
        : { email, schoolId: null, memberships: { none: {} } },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(
        schoolId
          ? 'You already have an account at this school with this email. Sign in instead.'
          : 'You already have a personal account with this email. Sign in instead.',
      );
    }
    // Each account with the same email needs its own password.
    await assertPasswordNotUsedBySameEmail(this.prisma, email, dto.password);
    if (schoolId) await this.assertStudentSeatFree(schoolId);

    const createdUser = await this.prisma.user.create({
      data: {
        email,
        passwordHash,
        fullName: dto.fullName?.trim() || email.split('@')[0],
        username: dto.fullName?.trim() || email.split('@')[0],
        role: userRole,
        referralCode: uniqueRefCode,
        referredById,
        schoolId,
        classId,
        // Joined with a school code: a real school membership, so the student counts toward seats.
        ...(schoolId ? { memberships: { create: { schoolId, role: 'STUDENT', isDefault: true } } } : {}),
        wallet: {
          create: {
            availableBalanceKobo: 0,
            pendingBalanceKobo: 0,
            totalWithdrawnKobo: 0,
          },
        },
      },
    });

    if (referredById) {
      await this.prisma.referral
        .create({
          data: {
            referrerId: referredById,
            referredUserId: createdUser.id,
            commissionEarnedKobo: 0,
            hasRewarded: false,
          },
        })
        .catch(() => undefined);
    }

    const tokens = await this.signTokens(createdUser);
    const formattedUser = this.formatAuthUser(createdUser);

    void this.sendWelcomeMessage(createdUser, formattedUser.fullName);

    if (referredById) {
      void this.notifications.dispatchNotification({
        userId: referredById,
        title: '🤝 New Referral Signup!',
        body: `${formattedUser.fullName} just joined using your referral code (${dto.referralCode?.toUpperCase()}). You will earn cash commission when they upgrade!`,
        category: 'WALLET',
        deepLink: '/(main)/Profile',
        channels: { inApp: true, push: true, email: true },
      });
    }

    return {
      user: formattedUser,
      session: {
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        user: formattedUser,
      },
    };
  }

  private maskEmail(email: string): string {
    const parts = email.split('@');
    if (parts.length !== 2) return email;
    const name = parts[0];
    const masked =
      name.length <= 2
        ? name[0] + '*'
        : name[0] + '***' + name[name.length - 1];
    return `${masked}@${parts[1]}`;
  }

  /** Full user record needed to build a session. */
  private loadSignInUser(userId: string) {
    return this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        memberships: { include: { school: true } },
        school: true,
        studentProfile: true,
        teacherProfile: true,
      },
    });
  }

  private deviceHash(userId: string, deviceId?: string | null) {
    const id = String(deviceId || '').trim();
    if (id.length < 16 || id.length > 200) return null;
    return createHash('sha256').update(`${id}:${userId}`).digest('hex');
  }

  /**
   * When is the email code needed?
   * - Admins / bursars (and super admins): on any device not remembered in the last 30 days.
   * - Students, teachers, parents in a school: only if the school turned "require login code" on,
   *   and then only on a device not remembered in the last 90 days. Otherwise password only.
   * - Independent learners: on a device not remembered in the last 90 days.
   */
  private async codeOrSignIn(userId: string, membershipId: string | null, deviceId?: string | null) {
    const user = await this.loadSignInUser(userId);
    if (!user || user.deletedAt) throw new UnauthorizedException('Invalid email or password');
    const membership =
      user.memberships?.find((m: any) => m.id === membershipId) ||
      user.memberships?.find((m: any) => m.isDefault) ||
      user.memberships?.[0] ||
      null;
    const school: any = membership?.school || user.school || null;
    const role = String(membership?.role || user.role || '').toUpperCase();
    const privileged = ['SCHOOL_ADMIN', 'SCHOOL_FINANCE', 'SUPER_ADMIN'].includes(role);

    let needsCode: boolean;
    if (privileged) needsCode = !(await this.isTrustedDevice(user.id, school?.id, deviceId));
    else if (school) needsCode = Boolean(school.requireLoginCode) && !(await this.isTrustedDevice(user.id, school.id, deviceId));
    else needsCode = !(await this.isTrustedDevice(user.id, null, deviceId));
    // Students, teachers and parents without an email can't receive a code: password only.
    if (needsCode && !privileged && !isDeliverableEmail(user.email)) needsCode = false;

    if (needsCode) return this.generateAndSendLoginOtp(user, membership?.id || membershipId || null);
    await this.trustDevice(user.id, membership?.id || membershipId, user, deviceId, true);
    return this.issueSignIn(user, membership?.id || membershipId || null);
  }

  /**
   * Finish a sign-up that already proved who the person is (e.g. parent phone + child code):
   * same session rules as login (one device per tenant) without asking for an email code.
   */
  async signInNewAccount(userId: string, membershipId: string | null, deviceId?: string | null) {
    const user = await this.loadSignInUser(userId);
    if (!user || user.deletedAt) throw new UnauthorizedException('Account not found.');
    await this.trustDevice(user.id, membershipId, user, deviceId);
    return this.issueSignIn(user, membershipId);
  }

  private async isTrustedDevice(userId: string, schoolId: string | null | undefined, deviceId?: string | null) {
    const hash = this.deviceHash(userId, deviceId);
    if (!hash) return false;
    const row = await this.prisma.trustedDevice
      .findUnique({ where: { userId_tenantKey_deviceHash: { userId, tenantKey: schoolId || 'personal', deviceHash: hash } } })
      .catch(() => null);
    return Boolean(row && row.expiresAt.getTime() > Date.now());
  }

  /** Remember a device (after a correct code), or just refresh it (touchOnly) on a password-only sign-in. */
  private async trustDevice(userId: string, membershipId: string | null, user: any, deviceId?: string | null, touchOnly = false) {
    const hash = this.deviceHash(userId, deviceId);
    if (!hash) return;
    const membership = user?.memberships?.find((m: any) => m.id === membershipId) || user?.memberships?.find((m: any) => m.isDefault) || null;
    const schoolId = membership?.schoolId || user?.schoolId || null;
    const role = String(membership?.role || user?.role || '').toUpperCase();
    const days = ['SCHOOL_ADMIN', 'SCHOOL_FINANCE', 'SUPER_ADMIN'].includes(role) ? 30 : 90;
    const tenantKey = schoolId || 'personal';
    const where = { userId_tenantKey_deviceHash: { userId, tenantKey, deviceHash: hash } };
    try {
      if (touchOnly) {
        await this.prisma.trustedDevice.updateMany({ where: { userId, tenantKey, deviceHash: hash }, data: { lastUsedAt: new Date() } });
        return;
      }
      const expiresAt = new Date(Date.now() + days * 86_400_000);
      await this.prisma.trustedDevice.upsert({
        where,
        update: { expiresAt, lastUsedAt: new Date() },
        create: { userId, tenantKey, deviceHash: hash, expiresAt },
      });
    } catch {
      // remembering a device is a convenience; never block sign-in
    }
  }

  /** Forget every remembered device (e.g. password reset). */
  async forgetDevices(userId: string) {
    await this.prisma.trustedDevice.deleteMany({ where: { userId } }).catch(() => undefined);
  }

  private async generateAndSendLoginOtp(
    user: { id: string; email: string; fullName: string | null },
    membershipId: string | null = null,
  ) {
    // Invalidate previous unused sign-in OTPs for this user (password reset codes are separate)
    await this.prisma.loginOtp.updateMany({
      where: { userId: user.id, isUsed: false, purpose: 'LOGIN' },
      data: { isUsed: true },
    });

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const tempTicket = `ticket_${randomUUID()}`;
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    await this.prisma.loginOtp.create({
      data: {
        userId: user.id,
        code,
        tempTicket,
        expiresAt,
        membershipId,
      },
    });

    if (process.env.NODE_ENV === 'development') {
      // Local development only: lets you sign in without checking the inbox.
      console.log(`[AUTH OTP][DEV] Code for ${user.email}: ${code}`);
    } else {
      console.log(`[AUTH OTP] Verification code issued for ${this.maskEmail(user.email)}`);
    }

    // Dispatch email notification
    void this.emailProvider
      .sendEmail({
        to: user.email,
        subject: `Your StudentSpark code: ${code}`,
        // Short and plain on purpose (no emoji, images or links): this keeps codes out of spam folders.
        html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#111;max-width:420px">
<p>Hello ${user.fullName || 'there'},</p>
<p>Your StudentSpark sign-in code is:</p>
<p style="font-size:28px;font-weight:bold;letter-spacing:6px;margin:16px 0">${code}</p>
<p>It expires in 10 minutes. If you did not try to sign in, you can ignore this email.</p>
<p>StudentSpark</p>
</div>`,
      })
      .catch((err) => {
        console.warn(`[OTP] Email delivery failed for ${user.email}`, err?.message);
      });

    return {
      requiresOtp: true,
      tempTicket,
      maskedEmail: this.maskEmail(user.email),
      message: 'A 6-digit verification code has been sent to your registered email.',
    };
  }

  /**
   * One email can own a personal account and one account per school. Keep the accounts whose
   * password matches, then pick: the requested accountId, the only match, a picker (when the
   * client supports it) or, for older clients, the newest school account.
   */
  private async resolvePasswordAccount(
    candidates: any[],
    password: string,
    opts: { accountId?: string; allowAccountChoice?: boolean },
  ): Promise<{ user: any } | { choice: ReturnType<typeof describeAccountForPicker>[] } | null> {
    const withPassword = candidates.filter((u) => u.passwordHash).slice(0, 10);
    const matched: any[] = [];
    for (const u of withPassword) {
      if (await bcrypt.compare(password, u.passwordHash)) matched.push(u);
    }
    if (opts.accountId) {
      const picked = matched.find((u) => u.id === opts.accountId);
      return picked ? { user: picked } : null;
    }
    if (matched.length === 0) return null;
    if (matched.length === 1) return { user: matched[0] };
    if (opts.allowAccountChoice) {
      return { choice: matched.map((u) => describeAccountForPicker(u)) };
    }
    const schoolFirst = [...matched].sort((a, b) => {
      const aSchool = a.schoolId || a.memberships?.length ? 1 : 0;
      const bSchool = b.schoolId || b.memberships?.length ? 1 : 0;
      if (aSchool !== bSchool) return bSchool - aSchool;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
    return { user: schoolFirst[0] };
  }

  async login(dto: LoginDto) {
    const rawIdentifier = dto.email?.trim();
    if (!rawIdentifier || !dto.password) {
      throw new BadRequestException('Email/ID and password are required');
    }

    const email = rawIdentifier.toLowerCase();
    // Parents who joined by phone sign in with it (0803..., +234 803... all match the stored +234...).
    const phone = rawIdentifier.includes('@') ? null : normalizeNigerianPhone(rawIdentifier);
    const candidates = await this.prisma.user.findMany({
      where: {
        deletedAt: null,
        OR: [
          { email },
          { loginId: { equals: rawIdentifier, mode: 'insensitive' } },
          // A school-issued login ID (one per school membership) also signs in to that school.
          { memberships: { some: { loginId: { equals: rawIdentifier, mode: 'insensitive' } } } },
          ...(phone ? [{ loginId: phone }, { memberships: { some: { loginId: phone } } }] : []),
        ],
      },
      include: {
        school: true,
        memberships: { include: { school: true } },
      },
      take: 10,
    });
    if (candidates.length === 0) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const resolved = await this.resolvePasswordAccount(candidates, dto.password, dto);
    if (!resolved) {
      if (!dto.accountId && candidates.every((u) => !u.passwordHash)) {
        throw new UnauthorizedException(
          'This account was created with Google. Tap "Continue with Google" to sign in, or use Forgot Password to set a password.',
        );
      }
      throw new UnauthorizedException('Invalid email or password');
    }
    if ('choice' in resolved) {
      return {
        success: true,
        needsAccountChoice: true,
        accounts: resolved.choice,
        message: 'This email has more than one StudentSpark account. Choose the one to open.',
      };
    }
    const user = resolved.user;

    // Which school is this sign-in for? A school login ID picks that school; an email picks the default.
    const idLower = rawIdentifier.toLowerCase();
    const chosenMembership =
      user.memberships?.find((m: any) => (m.loginId || '').toLowerCase() === idLower) ||
      (phone ? user.memberships?.find((m: any) => m.loginId === phone) : undefined) ||
      user.memberships?.find((m: any) => m.isDefault) ||
      user.memberships?.[0] ||
      null;

    if (user.role !== 'SUPER_ADMIN') {
      this.assertUserNotSuspended(user, chosenMembership as any);
      this.assertSchoolNotSuspended(chosenMembership?.school || user.school);
    }

    return this.codeOrSignIn(user.id, chosenMembership?.id || null, dto.deviceId);
  }

  async verifyLoginOtp(dto: VerifyLoginOtpDto) {
    const { tempTicket, code } = dto;
    if (!tempTicket || !code) {
      throw new BadRequestException('Verification ticket and code are required');
    }

    const otpRecord = await this.prisma.loginOtp.findUnique({
      where: { tempTicket },
      include: {
        user: {
          include: {
            memberships: { include: { school: true } },
            school: true,
            studentProfile: true,
            teacherProfile: true,
          },
        },
      },
    });

    // Only sign-in codes here: password reset codes (purpose PASSWORD_RESET) never sign anyone in.
    if (!otpRecord || otpRecord.purpose !== 'LOGIN' || otpRecord.user.deletedAt) {
      throw new UnauthorizedException('Invalid or expired verification session. Please sign in again.');
    }

    if (otpRecord.isUsed) {
      throw new UnauthorizedException('This verification code has already been used. Please sign in again.');
    }

    if (new Date() > otpRecord.expiresAt) {
      throw new UnauthorizedException('Verification code has expired. Please request a new code.');
    }

    if (otpRecord.attempts >= 5) {
      throw new UnauthorizedException('Too many incorrect attempts. Please sign in again.');
    }

    if (otpRecord.code !== code.trim()) {
      await this.prisma.loginOtp.update({
        where: { id: otpRecord.id },
        data: { attempts: { increment: 1 } },
      });
      const remaining = 4 - otpRecord.attempts;
      throw new BadRequestException(`Incorrect verification code. ${remaining} attempt(s) remaining.`);
    }

    // Mark OTP as used
    await this.prisma.loginOtp.update({
      where: { id: otpRecord.id },
      data: { isUsed: true },
    });

    // Remember this device so the next sign-in here doesn't need a code.
    await this.trustDevice(otpRecord.user.id, otpRecord.membershipId, otpRecord.user, dto.deviceId);
    return this.issueSignIn(otpRecord.user, otpRecord.membershipId);
  }

  /** Creates the session (tokens + user payload) once the password (and code, if required) passed. */
  private async issueSignIn(targetUser: any, membershipId: string | null) {
    const targetMembership =
      targetUser.memberships?.find((m: any) => m.id === membershipId) ||
      targetUser.memberships?.find((m: any) => m.isDefault) ||
      targetUser.memberships?.[0] ||
      null;
    const activeSchool = targetMembership?.school || targetUser.school;
    const effectiveRole = targetMembership?.role || targetUser.role;

    if (targetUser.deletedAt) {
      throw new UnauthorizedException('This account has been deleted.');
    }
    if (effectiveRole !== 'SUPER_ADMIN') {
      this.assertUserNotSuspended(targetUser, targetMembership);
      this.assertSchoolNotSuspended(activeSchool);
    }

    const mustChangePassword = !!(
      targetUser.mustChangePassword || targetMembership?.mustChangePassword
    );

    const secret = this.getJwtSecret();
    // One device per account per tenant: signing in here signs out this account's other device
    // for the SAME school. Sessions for other schools (tenants) are untouched.
    const sid = await this.sessions.startSession(targetUser.id, activeSchool?.id || null);
    const accessToken = await new SignJWT({
      sid,
      sub: targetUser.id,
      email: targetUser.email,
      role: effectiveRole,
      schoolId: activeSchool?.id || null,
      activeTenantId: activeSchool?.id || null,
      membershipId: targetMembership?.id || null,
      plan: targetUser.plan,
      mustChangePassword,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('30d')
      .sign(secret);

    const refreshToken = await new SignJWT({
      sub: targetUser.id,
      type: 'refresh',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      // Unique id: two sign-ins in the same second must not produce the same token (unique column).
      .setJti(randomUUID())
      .setExpirationTime('90d')
      .sign(secret);

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 90);
    await this.prisma.refreshToken.create({
      data: {
        userId: targetUser.id,
        tokenHash: refreshToken,
        expiresAt,
      },
    });

    await this.prisma.user
      .update({
        where: { id: targetUser.id },
        data: { lastLoginAt: new Date() },
      })
      .catch(() => undefined);

    const entitlements = activeSchool?.id
      ? await this.entitlements.getUserSchoolView(activeSchool.id, targetUser.id)
      : null;

    const formattedUser = {
      ...this.formatAuthUser(targetUser),
      role: effectiveRole,
      schoolId: activeSchool?.id || null,
      schoolName: activeSchool?.name || null,
      schoolCode: activeSchool?.schoolCode || null,
      institutionType: activeSchool?.institutionType || null,
      academicContinuityMode: activeSchool?.academicContinuityMode || 'ACTIVE',
      strikeNoticeTitle: activeSchool?.strikeNoticeTitle || null,
      strikeNoticeBody: activeSchool?.strikeNoticeBody || null,
      loginId: targetMembership?.loginId || targetUser.loginId || null,
      mustChangePassword,
      ...this.adminAccessOf(effectiveRole, targetMembership),
    };

    return {
      success: true,
      user: formattedUser,
      entitlements,
      membership: targetMembership
        ? {
            id: targetMembership.id,
            role: targetMembership.role,
            status: targetMembership.status,
            schoolId: targetMembership.schoolId,
            schoolName: activeSchool?.name,
            institutionType: activeSchool?.institutionType,
            terminologyConfig: activeSchool?.terminologyConfig,
          }
        : null,
      mustChangePassword,
      session: {
        access_token: accessToken,
        refresh_token: refreshToken,
        user: formattedUser,
      },
    };
  }

  async resendLoginOtp(dto: ResendLoginOtpDto) {
    const { tempTicket } = dto;
    if (!tempTicket) {
      throw new BadRequestException('Session ticket is required');
    }

    const otpRecord = await this.prisma.loginOtp.findUnique({
      where: { tempTicket },
      include: { user: true },
    });

    if (!otpRecord || otpRecord.purpose !== 'LOGIN' || otpRecord.user.deletedAt) {
      throw new BadRequestException('Verification session expired. Please sign in again.');
    }

    return this.generateAndSendLoginOtp(otpRecord.user, otpRecord.membershipId);
  }

  async getSessionFromToken(authHeader?: string) {
    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedException('No active session token');
    }
    const token = authHeader.slice(7).trim();
    let payload: any;
    try {
      const verified = await jwtVerify(token, this.getJwtSecret());
      payload = verified.payload;
    } catch {
      throw new UnauthorizedException('Invalid or expired session token');
    }

    const userId = String(payload.sub || '');
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        school: true,
        memberships: { include: { school: true } },
      },
    });
    if (!user || user.deletedAt) {
      throw new UnauthorizedException('User no longer exists');
    }

    const tokenSchoolId = payload.activeTenantId || payload.schoolId;
    const activeMembership =
      user.memberships?.find((m) => m.schoolId === tokenSchoolId) ||
      user.memberships?.find((m) => m.isDefault) ||
      user.memberships?.[0] ||
      null;
    const activeSchool = activeMembership?.school || user.school || null;
    const effectiveRole = activeMembership?.role || user.role;

    if (effectiveRole !== 'SUPER_ADMIN') {
      this.assertUserNotSuspended(user, activeMembership);
      this.assertSchoolNotSuspended(activeSchool);
    }

    const entitlements = activeSchool?.id
      ? await this.entitlements.getUserSchoolView(activeSchool.id, user.id)
      : null;

    const formattedUser = {
      ...this.formatAuthUser(user),
      role: effectiveRole,
      schoolId: activeSchool?.id || user.schoolId,
      schoolName: activeSchool?.name || null,
      institutionType: activeSchool?.institutionType || null,
      ...this.adminAccessOf(effectiveRole, activeMembership),
    };

    return {
      user: formattedUser,
      entitlements,
      session: {
        access_token: token,
        user: formattedUser,
      },
    };
  }

  async getUserEntitlements(userId: string) {
    if (!userId) {
      throw new UnauthorizedException('Authenticated user ID is required');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        role: true,
        schoolId: true,
        isSuspended: true,
        suspensionReason: true,
        memberships: {
          orderBy: { isDefault: 'desc' },
          take: 1,
          select: { schoolId: true, status: true, role: true, isRestrictedAdmin: true, adminPermissions: true },
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException('User account not found');
    }

    const resolvedSchoolId =
      user.memberships?.[0]?.schoolId || user.schoolId || null;

    const [billingEnforcement, userSuspension, entitlements] = await Promise.all([
      this.entitlements.getBillingEnforcementFlags(),
      this.entitlements.getUserSuspensionStatus(userId),
      resolvedSchoolId
        ? this.entitlements.getUserSchoolView(resolvedSchoolId, userId)
        : Promise.resolve(null),
    ]);

    const independentEntitlements =
      !resolvedSchoolId && user.role !== 'SUPER_ADMIN'
        ? await this.entitlements.getIndependentEntitlementSnapshot(userId)
        : null;

    return {
      success: true,
      isInstitutional: Boolean(resolvedSchoolId),
      accountSuspended: userSuspension.isSuspended,
      accountSuspensionReason: userSuspension.suspensionReason,
      schoolSuspended: Boolean(entitlements?.isSuspended),
      suspensionReason:
        entitlements?.suspensionReason || userSuspension.suspensionReason || null,
      billingEnforcement,
      entitlements,
      independentEntitlements,
      adminAccess: this.adminAccessOf(user.memberships?.[0]?.role || user.role, user.memberships?.[0]),
      moduleCatalog: SCHOOL_MODULE_CATALOG,
      independentFeatureCatalog: INDEPENDENT_FEATURE_CATALOG,
    };
  }

  // Forgot password lives in AccountService (account.service.ts).

  async institutionLogin(dto: InstitutionLoginDto) {
    const rawIdentifier = dto.identifier?.trim();
    if (!rawIdentifier || !dto.password) {
      throw new BadRequestException('Identifier (Email or Matric/Staff ID) and password are required');
    }

    const isEmail = rawIdentifier.includes('@');
    const lowerIdentifier = isEmail ? rawIdentifier.toLowerCase() : rawIdentifier;

    let targetUser: any = null;
    let targetMembership: any = null;

    if (isEmail) {
      // One email can have a personal account and one account per school.
      const code = dto.schoolCode?.trim();
      const candidates = await this.prisma.user.findMany({
        where: {
          email: lowerIdentifier,
          deletedAt: null,
          ...(code
            ? {
                OR: [
                  { school: { OR: [{ schoolCode: code.toUpperCase() }, { slug: code.toLowerCase() }] } },
                  {
                    memberships: {
                      some: { school: { OR: [{ schoolCode: code.toUpperCase() }, { slug: code.toLowerCase() }] } },
                    },
                  },
                ],
              }
            : {}),
        },
        include: {
          memberships: { include: { school: true } },
          school: true,
          studentProfile: true,
          teacherProfile: true,
        },
        take: 10,
      });
      if (candidates.length > 0 && candidates.every((u) => !u.passwordHash)) {
        throw new UnauthorizedException(
          'This account was created with Google. Tap "Continue with Google" to sign in, or use Forgot Password to set a password.',
        );
      }
      const resolved = await this.resolvePasswordAccount(candidates, dto.password, dto);
      if (resolved && 'choice' in resolved) {
        return {
          success: true,
          needsAccountChoice: true,
          accounts: resolved.choice,
          message: 'This email has more than one StudentSpark account. Choose the one to open.',
        };
      }
      // Wrong password / unknown email falls through to the shared "Invalid credentials" check.
      targetUser = resolved?.user ?? candidates[0] ?? null;
      if (!resolved && targetUser) targetUser = { ...targetUser, __passwordMismatch: true };

      if (targetUser && targetUser.memberships?.length > 0) {
        if (dto.schoolCode?.trim()) {
          const schoolCode = dto.schoolCode.trim().toUpperCase();
          targetMembership = targetUser.memberships.find(
            (m: any) =>
              m.school.schoolCode === schoolCode ||
              m.school.slug === dto.schoolCode?.trim().toLowerCase(),
          );
        }
        if (!targetMembership) {
          targetMembership =
            targetUser.memberships.find((m: any) => m.isDefault) ||
            targetUser.memberships[0];
        }
      }
    } else {
      // It's a loginId / Matric No / Admission No / Staff ID, or a parent's phone number
      const phone = normalizeNigerianPhone(rawIdentifier);
      let membershipWhere: any = phone
        ? { OR: [{ loginId: rawIdentifier }, { loginId: phone }] }
        : { loginId: rawIdentifier };
      if (dto.schoolCode?.trim()) {
        const school = await this.prisma.school.findFirst({
          where: {
            OR: [
              { schoolCode: dto.schoolCode.trim().toUpperCase() },
              { slug: dto.schoolCode.trim().toLowerCase() },
            ],
          },
        });
        if (school) {
          membershipWhere.schoolId = school.id;
        }
      }

      targetMembership = await this.prisma.membership.findFirst({
        where: membershipWhere,
        include: {
          user: {
            include: {
              studentProfile: true,
              teacherProfile: true,
              school: true,
            },
          },
          school: true,
        },
      });

      if (targetMembership) {
        targetUser = targetMembership.user;
      } else {
        // Fallback: check User.loginId or StudentProfile.matricOrAdmissionNo or TeacherProfile.staffId
        targetUser = await this.prisma.user.findFirst({
          where: {
            OR: [
              { loginId: rawIdentifier },
              ...(phone ? [{ loginId: phone }] : []),
              { studentProfile: { matricOrAdmissionNo: rawIdentifier } },
              { teacherProfile: { staffId: rawIdentifier } },
            ],
          },
          include: {
            memberships: { include: { school: true } },
            school: true,
            studentProfile: true,
            teacherProfile: true,
          },
        });

        if (targetUser?.memberships?.length > 0) {
          targetMembership = targetUser.memberships[0];
        }
      }
    }

    if (!targetUser || !targetUser.passwordHash || targetUser.deletedAt) {
      throw new UnauthorizedException('Invalid credentials. Check your Email/ID and password.');
    }

    const isValidPassword =
      !targetUser.__passwordMismatch && (await bcrypt.compare(dto.password, targetUser.passwordHash));
    if (!isValidPassword) {
      throw new UnauthorizedException('Invalid credentials. Check your Email/ID and password.');
    }

    if (targetUser.role !== 'SUPER_ADMIN') {
      this.assertUserNotSuspended(targetUser, targetMembership);
      this.assertSchoolNotSuspended(targetMembership?.school || targetUser.school);
    }

    return this.codeOrSignIn(targetUser.id, targetMembership?.id || null, dto.deviceId);
  }

  /** Sign out this device: its session ends so the token stops working immediately. */
  async logout(authHeader?: string) {
    if (!authHeader?.startsWith('Bearer ')) return { success: true };
    try {
      const { payload } = await jwtVerify(authHeader.slice(7).trim(), this.getJwtSecret());
      const sid = typeof (payload as any).sid === 'string' ? (payload as any).sid : null;
      if (sid && payload.sub) await this.sessions.endSession(sid, String(payload.sub));
    } catch {
      // already invalid: nothing to end
    }
    return { success: true };
  }

  async firstLoginChangePassword(userId: string, newPassword: string) {
    if (!newPassword || newPassword.length < 6) {
      throw new BadRequestException('New password must be at least 6 characters long');
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new UnauthorizedException('User not found');
    }
    // Each account with the same email needs its own password.
    await assertPasswordNotUsedBySameEmail(this.prisma, user.email, newPassword, user.id);

    const passwordHash = await bcrypt.hash(newPassword, 10);

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: {
          passwordHash,
          mustChangePassword: false,
        },
      }),
      this.prisma.membership.updateMany({
        where: { userId },
        data: {
          mustChangePassword: false,
          status: 'ACTIVE',
        },
      }),
    ]);

    return {
      success: true,
      message: 'Password successfully updated. You may now continue to your dashboard.',
    };
  }

  // Delete account lives in AccountService (anonymises; never a hard delete).

  // =========================================================================
  // GOOGLE OAUTH 2.0 (STRICTLY INDEPENDENT ACCOUNTS ONLY)
  // =========================================================================

  isGoogleAuthConfigured(): boolean {
    return Boolean(
      process.env.GOOGLE_CLIENT_ID?.trim() &&
        process.env.GOOGLE_CLIENT_SECRET?.trim(),
    );
  }

  isAllowedRedirectUri(uri: string): boolean {
    const clean = String(uri || '').trim();
    if (!clean || /\s/.test(clean)) return false;

    // Mobile Expo app schemes
    if (/^(studentassistant|studentspark|exps?):\/\//i.test(clean)) {
      return true;
    }

    try {
      const parsed = new URL(clean);
      const hostname = parsed.hostname.toLowerCase();

      // Local development origins
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        (hostname === 'localhost' || hostname === '127.0.0.1')
      ) {
        return true;
      }

      if (parsed.protocol !== 'https:') {
        return false;
      }

      const configuredOrigins = [
        process.env.GOOGLE_ALLOWED_WEB_ORIGINS || '',
        process.env.FRONTEND_URL || '',
        process.env.WEB_APP_URL || '',
      ]
        .join(',')
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);

      for (const entry of configuredOrigins) {
        try {
          if (new URL(entry).origin === parsed.origin) return true;
        } catch {
          if (hostname === entry.toLowerCase()) return true;
        }
      }

      if (
        hostname.endsWith('.vercel.app') ||
        hostname === 'studentspark.online' ||
        hostname.endsWith('.studentspark.online') ||
        hostname === 'studentspark.ng' ||
        hostname.endsWith('.studentspark.ng')
      ) {
        return true;
      }

      return false;
    } catch {
      return false;
    }
  }

  appendQueryParams(baseUrl: string, params: Record<string, string>): string {
    const clean = String(baseUrl || '').trim();
    const qs = new URLSearchParams(params).toString();
    if (!qs) return clean;
    const hashIdx = clean.indexOf('#');
    const beforeHash = hashIdx >= 0 ? clean.slice(0, hashIdx) : clean;
    const hashPart = hashIdx >= 0 ? clean.slice(hashIdx) : '';
    const sep = beforeHash.includes('?') ? '&' : '?';
    return `${beforeHash}${sep}${qs}${hashPart}`;
  }

  async buildGoogleAuthStartUrl(params: {
    callbackUrl: string;
    redirectUri: string;
    role?: string;
    referralCode?: string;
    mode?: string;
  }): Promise<string> {
    if (!this.isGoogleAuthConfigured()) {
      throw new BadRequestException(
        'Google Sign-In is not configured on the server yet.',
      );
    }
    if (!this.isAllowedRedirectUri(params.redirectUri)) {
      throw new BadRequestException('Invalid redirect URI.');
    }

    const upperRole = String(params.role || 'STUDENT').toUpperCase();
    const role: 'STUDENT' | 'TEACHER' | 'PARENT' =
      upperRole === 'TEACHER'
        ? 'TEACHER'
        : upperRole === 'PARENT'
          ? 'PARENT'
          : 'STUDENT';

    const stateToken = await new SignJWT({
      type: 'google_oauth_state',
      redirectUri: params.redirectUri.trim(),
      role,
      referralCode: params.referralCode?.trim()?.toUpperCase() || undefined,
      mode: params.mode === 'signup' ? 'signup' : 'signin',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(this.getJwtSecret());

    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', process.env.GOOGLE_CLIENT_ID!.trim());
    authUrl.searchParams.set('redirect_uri', params.callbackUrl);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', 'openid email profile');
    authUrl.searchParams.set('prompt', 'select_account');
    authUrl.searchParams.set('access_type', 'online');
    authUrl.searchParams.set('state', stateToken);

    return authUrl.toString();
  }

  async handleGoogleOAuthCallback(params: {
    code?: string;
    state?: string;
    error?: string;
    callbackUrl: string;
  }): Promise<string> {
    if (!params.state) {
      throw new BadRequestException(
        'Invalid or expired Google sign-in session. Please try again.',
      );
    }

    let statePayload: Record<string, any>;
    try {
      const verified = await jwtVerify(params.state, this.getJwtSecret());
      statePayload = verified.payload as Record<string, any>;
    } catch {
      throw new BadRequestException(
        'Google sign-in session expired. Please try again.',
      );
    }

    const redirectUri = String(statePayload?.redirectUri || '');
    if (
      statePayload?.type !== 'google_oauth_state' ||
      !this.isAllowedRedirectUri(redirectUri)
    ) {
      throw new BadRequestException('Invalid Google sign-in state.');
    }

    if (params.error) {
      return this.appendQueryParams(redirectUri, {
        error:
          params.error === 'access_denied'
            ? 'Google sign-in was cancelled.'
            : 'Google sign-in could not be completed.',
      });
    }

    if (!params.code) {
      return this.appendQueryParams(redirectUri, {
        error: 'Missing authorization code from Google.',
      });
    }

    try {
      if (!this.isGoogleAuthConfigured()) {
        return this.appendQueryParams(redirectUri, {
          error: 'Google Sign-In is not configured on the server.',
        });
      }

      const tokenBody = new URLSearchParams({
        code: params.code,
        client_id: process.env.GOOGLE_CLIENT_ID!.trim(),
        client_secret: process.env.GOOGLE_CLIENT_SECRET!.trim(),
        redirect_uri: params.callbackUrl,
        grant_type: 'authorization_code',
      });

      const tokenResp = await axios.post<{ id_token?: string }>(
        'https://oauth2.googleapis.com/token',
        tokenBody.toString(),
        {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 15_000,
        },
      );

      const idToken = tokenResp.data?.id_token;
      if (!idToken) {
        return this.appendQueryParams(redirectUri, {
          error: 'Google did not return an identity token. Please try again.',
        });
      }

      const verifiedIdToken = await jwtVerify(idToken, GOOGLE_JWKS, {
        issuer: ['https://accounts.google.com', 'accounts.google.com'],
        audience: process.env.GOOGLE_CLIENT_ID!.trim(),
      });

      const idPayload = verifiedIdToken.payload as Record<string, any>;
      const rawEmail =
        typeof idPayload.email === 'string'
          ? idPayload.email.trim().toLowerCase()
          : '';
      const emailVerified = idPayload.email_verified === true;

      if (!rawEmail || !emailVerified) {
        return this.appendQueryParams(redirectUri, {
          error: 'Your Google account email is not verified.',
        });
      }

      const googleName =
        typeof idPayload.name === 'string' ? idPayload.name.trim() : '';
      const googlePicture =
        typeof idPayload.picture === 'string' ? idPayload.picture.trim() : '';

      // Google signs in to the PERSONAL account for this email (one email can also have
      // school accounts, which use email + password instead).
      const existing = await this.prisma.user.findFirst({
        where: { email: rawEmail, schoolId: null, memberships: { none: {} } },
        orderBy: { createdAt: 'asc' },
        include: {
          memberships: { select: { id: true, schoolId: true, role: true } },
        },
      });
      if (!existing) {
        const schoolAccount = await this.prisma.user.findFirst({
          where: { email: rawEmail, deletedAt: null },
          select: { id: true },
        });
        if (schoolAccount) {
          return this.appendQueryParams(redirectUri, {
            error:
              'This email is used for a school account. Sign in with your email and password instead of Google.',
          });
        }
      }

      let targetUserId: string;
      let isNewUser = false;

      if (existing) {
        if (
          existing.role === 'SUPER_ADMIN' ||
          Boolean(existing.schoolId) ||
          (existing.memberships?.length ?? 0) > 0
        ) {
          return this.appendQueryParams(redirectUri, {
            error:
              'Google sign-in is only available for independent accounts. Please sign in under the Institution/School tab using your school credentials.',
          });
        }

        if (existing.deletedAt) {
          return this.appendQueryParams(redirectUri, { error: 'This account has been deleted.' });
        }

        if (existing.isSuspended) {
          return this.appendQueryParams(redirectUri, {
            error: existing.suspensionReason
              ? `Your account has been suspended: ${existing.suspensionReason}`
              : 'Your account has been suspended by StudentSpark Administration.',
          });
        }

        await this.prisma.user
          .update({
            where: { id: existing.id },
            data: {
              lastLoginAt: new Date(),
              ...(!existing.avatarUrl && googlePicture
                ? { avatarUrl: googlePicture }
                : {}),
              ...(!existing.fullName && googleName
                ? { fullName: googleName }
                : {}),
            },
          })
          .catch(() => undefined);

        targetUserId = existing.id;
      } else {
        requireDeliverableEmail(rawEmail);

        const rawReferral =
          typeof statePayload.referralCode === 'string'
            ? statePayload.referralCode.trim().toUpperCase()
            : '';
        let referredById: string | null = null;
        if (rawReferral) {
          const referrer = await this.prisma.user.findUnique({
            where: { referralCode: rawReferral },
            select: { id: true },
          });
          if (referrer) referredById = referrer.id;
        }

        const stateRole = String(statePayload.role || 'STUDENT').toUpperCase();
        const userRole =
          stateRole === 'TEACHER'
            ? 'TEACHER'
            : stateRole === 'PARENT'
              ? 'PARENT'
              : 'STUDENT';
        const displayName = googleName || rawEmail.split('@')[0];
        const uniqueRefCode = `SPARK-${randomUUID().slice(0, 6).toUpperCase()}`;

        const createdUser = await this.prisma.user.create({
          data: {
            email: rawEmail,
            passwordHash: null,
            fullName: displayName,
            username: displayName,
            avatarUrl: googlePicture || null,
            role: userRole,
            referralCode: uniqueRefCode,
            referredById,
            schoolId: null,
            classId: null,
            lastLoginAt: new Date(),
            wallet: {
              create: {
                availableBalanceKobo: 0,
                pendingBalanceKobo: 0,
                totalWithdrawnKobo: 0,
              },
            },
          },
        });

        if (referredById) {
          await this.prisma.referral
            .create({
              data: {
                referrerId: referredById,
                referredUserId: createdUser.id,
                commissionEarnedKobo: 0,
                hasRewarded: false,
              },
            })
            .catch(() => undefined);
        }

        const formattedCreated = this.formatAuthUser(createdUser);
        void this.sendWelcomeMessage(createdUser, formattedCreated.fullName);

        if (referredById) {
          void this.notifications.dispatchNotification({
            userId: referredById,
            title: '🤝 New Referral Signup!',
            body: `${formattedCreated.fullName} just joined using your referral code (${rawReferral}). You will earn cash commission when they upgrade!`,
            category: 'WALLET',
            deepLink: '/(main)/Profile',
            channels: { inApp: true, push: true, email: true },
          });
        }

        targetUserId = createdUser.id;
        isNewUser = true;
      }

      const tempTicket = `gauth_${randomUUID()}`;
      await this.prisma.loginOtp.create({
        data: {
          userId: targetUserId,
          code: isNewUser ? 'NEW' : 'EXISTING',
          tempTicket,
          expiresAt: new Date(Date.now() + 5 * 60 * 1000),
          membershipId: null,
        },
      });

      return this.appendQueryParams(redirectUri, { code: tempTicket });
    } catch (err: any) {
      const msg =
        err?.response?.data?.error_description ||
        err?.message ||
        'Could not complete Google authentication.';
      return this.appendQueryParams(redirectUri, { error: String(msg) });
    }
  }

  async exchangeGoogleCode(code: string) {
    const cleanCode = String(code || '').trim();
    if (!cleanCode.startsWith('gauth_')) {
      throw new BadRequestException('Invalid Google authorization exchange code.');
    }

    const record = await this.prisma.loginOtp.findUnique({
      where: { tempTicket: cleanCode },
      include: {
        user: {
          include: {
            memberships: { select: { id: true } },
          },
        },
      },
    });

    if (!record || record.isUsed || record.expiresAt < new Date()) {
      throw new UnauthorizedException(
        'Google sign-in ticket expired or already used. Please try again.',
      );
    }

    const user = record.user;
    if (
      !user ||
      user.role === 'SUPER_ADMIN' ||
      Boolean(user.schoolId) ||
      (user.memberships?.length ?? 0) > 0
    ) {
      throw new ForbiddenException(
        'Google sign-in is only available for independent accounts.',
      );
    }

    if (user.deletedAt) {
      throw new UnauthorizedException('This account has been deleted.');
    }
    this.assertUserNotSuspended(user);

    await this.prisma.loginOtp.update({
      where: { id: record.id },
      data: { isUsed: true },
    });

    const tokens = await this.signTokens(user);
    const formattedUser = {
      ...this.formatAuthUser(user),
      mustChangePassword: false,
    };

    return {
      success: true,
      isNewUser: record.code === 'NEW',
      user: formattedUser,
      mustChangePassword: false,
      session: {
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        user: formattedUser,
      },
    };
  }
}
