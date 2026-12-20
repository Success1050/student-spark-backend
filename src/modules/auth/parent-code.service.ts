import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { MembershipStatus, UserRole } from '@prisma/client';
import { assertPasswordNotUsedBySameEmail } from '../../common/utils/same-email-accounts.util.js';
import * as bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { AuditLogService } from '../audit-log/audit-log.service.js';
import {
  normalizeNigerianPhone,
  normalizeParentLinkCode,
  resolveAccountEmail,
} from '../../common/utils/credentials.util.js';
import { AuthService } from './auth.service.js';
import { assertNewPasswordRules } from './account.service.js';

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED = 10;
const TOO_MANY = 'Too many wrong codes. Please wait 15 minutes and try again, or ask the school for your child\'s code.';
const BAD_CODE = 'That code is not valid. Check the parent code on your child\'s slip, or ask the school for it.';
const PHONE_TAKEN = 'This phone number already has an account. Sign in, then use “Link another child”.';

/**
 * Parents join with their phone number + the 8-character parent code printed on their child's
 * slip (no email needed), and link more children later with another code.
 */
@Injectable()
export class ParentCodeService {
  /** Failed code attempts per key ("ip:..." / "phone:..." / "user:..."), in memory per process. */
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly auditLog: AuditLogService,
  ) {}

  // ---------------------------------------------------------------------------
  // Throttling
  // ---------------------------------------------------------------------------

  private recent(key: string): number[] {
    const now = Date.now();
    const list = (this.failures.get(key) || []).filter((t) => now - t < WINDOW_MS);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  private assertNotThrottled(keys: string[]) {
    if (this.failures.size > 20_000) this.failures.clear(); // memory guard
    for (const k of keys) {
      if (this.recent(k).length >= MAX_FAILED) throw new HttpException(TOO_MANY, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private recordFailure(keys: string[]) {
    const now = Date.now();
    for (const k of keys) this.failures.set(k, [...this.recent(k), now]);
  }

  private async findStudentByCode(rawCode: string | undefined | null, throttleKeys: string[]) {
    const code = normalizeParentLinkCode(rawCode);
    this.assertNotThrottled(throttleKeys);
    const student =
      code.length >= 6 && code.length <= 12
        ? await this.prisma.studentProfile.findUnique({
            where: { parentLinkCode: code },
            include: {
              user: { select: { id: true, fullName: true, deletedAt: true } },
              school: { select: { id: true, name: true, schoolCode: true, isActive: true, subscriptionStatus: true } },
              schoolClass: { select: { name: true } },
            },
          })
        : null;
    if (!student || student.user?.deletedAt) {
      this.recordFailure(throttleKeys);
      throw new BadRequestException(BAD_CODE);
    }
    return student;
  }

  private childSummary(student: {
    userId: string;
    level: string | null;
    user: { fullName: string | null } | null;
    school: { name: string } | null;
    schoolClass: { name: string } | null;
  }) {
    return {
      id: student.userId,
      fullName: student.user?.fullName || 'Student',
      className: student.schoolClass?.name || student.level || null,
      schoolName: student.school?.name || null,
    };
  }

  // ---------------------------------------------------------------------------
  // Public sign-up: phone + code
  // ---------------------------------------------------------------------------

  async registerWithCode(
    body: { fullName?: string; phone?: string; password?: string; code?: string; email?: string; deviceId?: string },
    ip: string,
  ) {
    const fullName = String(body?.fullName || '').trim();
    if (!fullName) throw new BadRequestException('Enter your full name.');
    if (fullName.length > 120) throw new BadRequestException('That name is too long.');
    const phone = normalizeNigerianPhone(body?.phone);
    if (!phone) throw new BadRequestException('Enter a valid Nigerian phone number, e.g. 0803 123 4567.');
    const password = assertNewPasswordRules(body?.password);

    const keys = [`ip:${ip || 'unknown'}`, `phone:${phone}`];
    const student = await this.findStudentByCode(body?.code, keys);
    if (student.school && (student.school.isActive === false || student.school.subscriptionStatus === 'SUSPENDED')) {
      throw new ForbiddenException(`${student.school?.name || 'This school'} is not active on StudentSpark right now. Please contact the school.`);
    }

    const phoneTaken = await this.prisma.user.findFirst({
      where: { OR: [{ loginId: phone }, { memberships: { some: { loginId: phone } } }] },
      select: { id: true },
    });
    if (phoneTaken) throw new ConflictException(PHONE_TAKEN);

    const { email, hasEmail } = await resolveAccountEmail(body?.email, phone, 'Email', async (e) =>
      Boolean(await this.prisma.user.findFirst({ where: { email: e }, select: { id: true } })),
    );
    if (hasEmail) {
      // A personal account with this email doesn't block a school parent account.
      const emailTaken = await this.prisma.user.findFirst({
        where: {
          email,
          deletedAt: null,
          OR: [{ schoolId: student.schoolId }, { role: UserRole.PARENT, schoolId: { not: null } }],
        },
        select: { id: true },
      });
      if (emailTaken) {
        throw new ConflictException('This email already has an account. Sign in, then use “Link another child”.');
      }
    }

    // Each account with the same email needs its own password.
    if (hasEmail) await assertPasswordNotUsedBySameEmail(this.prisma, email, password);
    const passwordHash = await bcrypt.hash(password, 10);
    const schoolId = student.schoolId;
    let created: { userId: string; membershipId: string; linkId: string };
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email,
            fullName,
            username: fullName,
            passwordHash,
            role: UserRole.PARENT,
            schoolId,
            loginId: phone,
            mustChangePassword: false,
            referralCode: `PAR-${randomUUID().slice(0, 6).toUpperCase()}`,
          },
        });
        const membership = await tx.membership.create({
          data: {
            userId: user.id,
            schoolId,
            role: UserRole.PARENT,
            loginId: phone,
            status: MembershipStatus.ACTIVE,
            isDefault: true,
            mustChangePassword: false,
          },
        });
        const link = await tx.parentChildLink.create({
          data: {
            parentId: user.id,
            studentId: student.userId,
            schoolId,
            relationship: 'Parent / Guardian',
            linkedById: user.id,
          },
        });
        return { userId: user.id, membershipId: membership.id, linkId: link.id };
      });
    } catch (err: any) {
      if (err?.code === 'P2002') throw new ConflictException(PHONE_TAKEN);
      throw err;
    }

    // Fill in the guardian contact on the student record if the school left it empty.
    if (!student.guardianPhone || !student.guardianName) {
      await this.prisma.studentProfile
        .update({
          where: { id: student.id },
          data: {
            guardianPhone: student.guardianPhone || phone,
            guardianName: student.guardianName || fullName,
            guardianEmail: student.guardianEmail || (hasEmail ? email : null),
          },
        })
        .catch(() => undefined);
    }

    void this.auditLog.record({
      schoolId,
      userId: created.userId,
      actorName: fullName,
      actorRole: 'PARENT',
      action: 'PARENT_REGISTER_WITH_CODE',
      entityType: 'ParentChildLink',
      entityId: created.linkId,
      ipAddress: ip || null,
      metadata: { studentId: student.userId, studentName: student.user?.fullName, hasEmail },
    });

    return this.auth.signInNewAccount(created.userId, created.membershipId, body?.deviceId);
  }

  // ---------------------------------------------------------------------------
  // Signed-in parent: link another child
  // ---------------------------------------------------------------------------

  async linkChildByCode(userId: string, rawCode: string | undefined, ip: string) {
    if (!userId) throw new UnauthorizedException('Please sign in first.');
    const caller = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, schoolId: true, loginId: true, fullName: true, studentProfile: { select: { id: true } } },
    });
    if (!caller) throw new UnauthorizedException('Please sign in first.');
    if (caller.role === UserRole.STUDENT && (caller.studentProfile || caller.schoolId)) {
      throw new ForbiddenException('Student accounts can\'t link children. Sign in with a parent account.');
    }

    const keys = [`ip:${ip || 'unknown'}`, `user:${userId}`];
    const student = await this.findStudentByCode(rawCode, keys);
    if (student.userId === userId) throw new BadRequestException(BAD_CODE);
    const schoolId = student.schoolId;

    const existing = await this.prisma.parentChildLink.findUnique({
      where: { parentId_studentId: { parentId: userId, studentId: student.userId } },
      select: { id: true },
    });
    const link =
      existing ||
      (await this.prisma.parentChildLink.create({
        data: {
          parentId: userId,
          studentId: student.userId,
          schoolId,
          relationship: 'Parent / Guardian',
          linkedById: userId,
        },
        select: { id: true },
      }));

    // Same as the existing self-link flow: an account with no school becomes a parent of this school,
    // and the parent gets a membership here (their sign-in ID; existing roles here are kept).
    if (caller.role === UserRole.STUDENT && !caller.schoolId) {
      await this.prisma.user.update({ where: { id: userId }, data: { role: UserRole.PARENT, schoolId } });
    }
    const loginIdHere = caller.loginId || `PAR-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;
    await this.prisma.membership
      .upsert({
        where: { schoolId_userId: { schoolId, userId } },
        update: {},
        create: {
          userId,
          schoolId,
          role: UserRole.PARENT,
          loginId: loginIdHere,
          status: MembershipStatus.ACTIVE,
          isDefault: false,
        },
      })
      .catch(() => undefined);

    if (!existing) {
      void this.auditLog.record({
        schoolId,
        userId,
        actorName: caller.fullName,
        actorRole: 'PARENT',
        action: 'PARENT_LINK_CHILD_BY_CODE',
        entityType: 'ParentChildLink',
        entityId: link.id,
        ipAddress: ip || null,
        metadata: { studentId: student.userId, studentName: student.user?.fullName },
      });
    }

    const links = await this.prisma.parentChildLink.findMany({
      where: { parentId: userId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        relationship: true,
        school: { select: { name: true } },
        student: {
          select: {
            id: true,
            fullName: true,
            studentProfile: { select: { level: true, schoolClass: { select: { name: true } } } },
          },
        },
      },
    });

    return {
      success: true,
      linked: true,
      alreadyLinked: Boolean(existing),
      child: this.childSummary(student),
      children: links.map((l) => ({
        linkId: l.id,
        id: l.student.id,
        fullName: l.student.fullName || 'Student',
        className: l.student.studentProfile?.schoolClass?.name || l.student.studentProfile?.level || null,
        schoolName: l.school?.name || null,
        relationship: l.relationship,
      })),
      message: existing
        ? `${student.user?.fullName || 'This child'} is already linked to your account.`
        : `${student.user?.fullName || 'Your child'} is now linked to your account.`,
    };
  }
}
