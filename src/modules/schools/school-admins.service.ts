import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { randomBytes, randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { AuthSessionsService } from '../auth/auth-sessions.service.js';
import { SchoolsService } from './schools.service.js';
import { generateInitialPassword, requireDeliverableEmail } from '../../common/utils/credentials.util.js';
import {
  ADMIN_PERMISSIONS,
  ADMIN_PERMISSION_LABELS,
  type AdminPermission,
} from '../../common/decorators/admin-permission.decorator.js';
import { findAdminMembership } from '../../common/guards/admin-permission.guard.js';

export interface AdminActor {
  userId: string;
  role?: string | null;
  membershipId?: string | null;
}

export interface CreateSchoolAdminDto {
  fullName: string;
  email: string;
  password?: string;
  fullAccess?: boolean;
  permissions?: string[];
  mustChangePassword?: boolean;
}

export interface UpdateSchoolAdminDto {
  fullName?: string;
  fullAccess?: boolean;
  permissions?: string[];
}

const ADMIN_SELECT = {
  id: true,
  userId: true,
  schoolId: true,
  loginId: true,
  status: true,
  isRestrictedAdmin: true,
  adminPermissions: true,
  createdById: true,
  createdAt: true,
  mustChangePassword: true,
  user: { select: { id: true, fullName: true, email: true, avatarUrl: true, lastLoginAt: true, schoolId: true } },
} as const;

/**
 * Extra school admins. Only an unrestricted (main) admin of the school can add, change, reset,
 * suspend or remove admins. Restricted admins only get the areas they were given.
 */
@Injectable()
export class SchoolAdminsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: AuthSessionsService,
    private readonly schools: SchoolsService,
  ) {}

  /** The list of areas (for forms). */
  permissionCatalog() {
    return ADMIN_PERMISSIONS.map((key) => ({ key, ...ADMIN_PERMISSION_LABELS[key] }));
  }

  private async assertMainAdmin(schoolId: string, actor: AdminActor) {
    if (String(actor.role || '').toUpperCase() === 'SUPER_ADMIN') return null;
    const membership = await this.prisma.membership.findFirst({
      where: { schoolId, userId: actor.userId, role: 'SCHOOL_ADMIN' },
      select: { id: true, isRestrictedAdmin: true, status: true },
    });
    if (!membership || membership.isRestrictedAdmin || membership.status === 'SUSPENDED') {
      throw new ForbiddenException({
        code: 'ADMIN_PERMISSION_DENIED',
        requiredPermission: 'MANAGE_ADMINS',
        message: 'Only the main school admin can manage admins.',
      });
    }
    return membership;
  }

  private cleanPermissions(fullAccess: boolean, permissions?: string[]): AdminPermission[] {
    if (fullAccess) return [];
    const allowed = new Set<string>(ADMIN_PERMISSIONS);
    const clean = Array.from(
      new Set((permissions || []).map((p) => String(p || '').trim().toUpperCase()).filter((p) => allowed.has(p))),
    ) as AdminPermission[];
    if (!clean.length) {
      throw new BadRequestException('Pick at least one area, or give full access.');
    }
    return clean;
  }

  private cleanPassword(password?: string) {
    const p = String(password || '').trim();
    if (!p) return generateInitialPassword();
    if (p.length < 8) throw new BadRequestException('Password must be at least 8 characters.');
    return p;
  }

  private async findAdmin(schoolId: string, membershipId: string) {
    const admin = await this.prisma.membership.findFirst({
      where: { id: membershipId, schoolId, role: 'SCHOOL_ADMIN' },
      select: ADMIN_SELECT,
    });
    if (!admin) throw new NotFoundException('Admin not found in this school.');
    return admin;
  }

  /** Unrestricted, active admins left if `excludeMembershipId` lost full access. */
  private async countOtherMainAdmins(schoolId: string, excludeMembershipId: string) {
    return this.prisma.membership.count({
      where: {
        schoolId,
        role: 'SCHOOL_ADMIN',
        isRestrictedAdmin: false,
        status: { not: 'SUSPENDED' },
        id: { not: excludeMembershipId },
      },
    });
  }

  private async assertNotLastMainAdmin(schoolId: string, admin: { id: string; isRestrictedAdmin: boolean }) {
    if (admin.isRestrictedAdmin) return;
    const others = await this.countOtherMainAdmins(schoolId, admin.id);
    if (others < 1) {
      throw new BadRequestException('This is the only admin with full access. Give someone else full access first.');
    }
  }

  private assertNotSelf(admin: { userId: string }, actor: AdminActor, message: string) {
    if (admin.userId === actor.userId) throw new BadRequestException(message);
  }

  private async generateLoginId(schoolCode: string | null | undefined) {
    const code = String(schoolCode || 'SCH').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'SCH';
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const bytes = randomBytes(4);
      let suffix = '';
      for (let i = 0; i < 4; i += 1) suffix += alphabet[bytes[i] % alphabet.length];
      const candidate = `ADM-${code}-${suffix}`;
      const [m, u] = await Promise.all([
        this.prisma.membership.findFirst({ where: { loginId: { equals: candidate, mode: 'insensitive' } }, select: { id: true } }),
        this.prisma.user.findFirst({
          where: {
            OR: [
              { loginId: { equals: candidate, mode: 'insensitive' } },
              { studentCode: { equals: candidate, mode: 'insensitive' } },
            ],
          },
          select: { id: true },
        }),
      ]);
      if (!m && !u) return candidate;
    }
    throw new BadRequestException('Could not make a login ID. Please try again.');
  }

  private shape(admin: any, createdByNames: Map<string, string | null>, actor?: AdminActor) {
    return {
      membershipId: admin.id,
      userId: admin.userId,
      fullName: admin.user?.fullName || null,
      email: admin.user?.email || null,
      avatarUrl: admin.user?.avatarUrl || null,
      loginId: admin.loginId,
      status: admin.status,
      fullAccess: !admin.isRestrictedAdmin,
      isRestrictedAdmin: admin.isRestrictedAdmin,
      permissions: admin.isRestrictedAdmin ? admin.adminPermissions || [] : [],
      createdById: admin.createdById,
      createdByName: admin.createdById ? createdByNames.get(admin.createdById) || null : null,
      createdAt: admin.createdAt,
      lastLoginAt: admin.user?.lastLoginAt || null,
      mustChangePassword: admin.mustChangePassword,
      isYou: actor ? admin.userId === actor.userId : false,
    };
  }

  private async creatorNames(ids: Array<string | null | undefined>) {
    const unique = Array.from(new Set(ids.filter(Boolean) as string[]));
    if (!unique.length) return new Map<string, string | null>();
    const users = await this.prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, fullName: true, email: true } });
    return new Map(users.map((u) => [u.id, u.fullName || u.email]));
  }

  private credentialSlip(
    school: { name: string; schoolCode: string | null },
    admin: { fullName: string | null; email: string; loginId: string | null },
    password: string,
    access: { fullAccess: boolean; permissions: string[] },
  ) {
    return {
      fullName: admin.fullName,
      role: 'SCHOOL_ADMIN',
      email: admin.email,
      loginId: admin.loginId,
      initialPassword: password,
      schoolName: school.name,
      schoolCode: school.schoolCode,
      fullAccess: access.fullAccess,
      permissions: access.permissions,
      permissionLabels: access.permissions.map((p) => ADMIN_PERMISSION_LABELS[p as AdminPermission]?.label || p),
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * For endpoints that act on any member (reset password, photo): a restricted admin needs
   * Students & parents for students/parents and Teachers & staff for everyone else.
   * Only the main admin can act on another admin.
   */
  async assertCanManageMember(schoolId: string, actor: AdminActor, memberUserId: string) {
    if (String(actor.role || '').toUpperCase() !== 'SCHOOL_ADMIN') return;
    const mine = await findAdminMembership(this.prisma, actor.userId, actor.membershipId || undefined, schoolId);
    if (!mine?.isRestrictedAdmin) return;
    const target = await this.prisma.membership.findFirst({ where: { schoolId, userId: memberUserId }, select: { role: true } });
    const role = String(target?.role || '').toUpperCase();
    if (role === 'SCHOOL_ADMIN') {
      await this.assertMainAdmin(schoolId, actor);
      return;
    }
    const needed: AdminPermission = role === 'STUDENT' || role === 'PARENT' ? 'STUDENTS' : 'STAFF';
    this.assertHas(mine, needed);
  }

  /** Adding a staff member with the admin role is the same as adding an admin: main admin only. */
  async assertCanCreateStaffRole(schoolId: string, actor: AdminActor, role?: string) {
    const r = String(role || '').toUpperCase();
    if (r === 'SCHOOL_ADMIN' || r === 'ADMIN') await this.assertMainAdmin(schoolId, actor);
  }

  private assertHas(m: { isRestrictedAdmin: boolean; adminPermissions: string[] }, permission: AdminPermission) {
    if (!m.isRestrictedAdmin || (m.adminPermissions || []).includes(permission)) return;
    throw new ForbiddenException({
      code: 'ADMIN_PERMISSION_DENIED',
      requiredPermission: permission,
      message: `You don't have access to ${ADMIN_PERMISSION_LABELS[permission].label}. Ask the main school admin to give you access.`,
    });
  }

  async listAdmins(schoolId: string, actor: AdminActor) {
    await this.assertMainAdmin(schoolId, actor);
    const admins = await this.prisma.membership.findMany({
      where: { schoolId, role: 'SCHOOL_ADMIN' },
      select: ADMIN_SELECT,
      orderBy: { createdAt: 'asc' },
    });
    const names = await this.creatorNames(admins.map((a) => a.createdById));
    return {
      success: true,
      admins: admins.map((a) => this.shape(a, names, actor)),
      permissions: this.permissionCatalog(),
    };
  }

  async createAdmin(schoolId: string, actor: AdminActor, dto: CreateSchoolAdminDto) {
    await this.assertMainAdmin(schoolId, actor);
    const fullName = String(dto?.fullName || '').trim();
    if (!fullName) throw new BadRequestException('Full name is required.');
    const email = requireDeliverableEmail(dto?.email, 'Email');
    const fullAccess = Boolean(dto?.fullAccess);
    const permissions = this.cleanPermissions(fullAccess, dto?.permissions);
    const password = this.cleanPassword(dto?.password);
    const mustChangePassword = dto?.mustChangePassword !== false;

    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { id: true, name: true, schoolCode: true } });
    if (!school) throw new NotFoundException('School not found');

    // The same email may have a personal account or accounts at other schools; only this
    // school must not already use it.
    const existing = await this.prisma.user.findFirst({
      where: { email, OR: [{ schoolId }, { memberships: { some: { schoolId } } }] },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException(
        `"${email}" is already used by someone in this school. Use a different email for the new admin.`,
      );
    }
    // Admins take a staff seat on the school's plan.
    await this.schools.assertSeatsAvailable(schoolId, 'staff');

    const loginId = await this.generateLoginId(school.schoolCode);
    const passwordHash = await bcrypt.hash(password, 10);
    const created = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email,
          fullName,
          passwordHash,
          role: 'SCHOOL_ADMIN',
          schoolId,
          loginId,
          mustChangePassword,
          referralCode: `SPARK-ADM-${randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`,
        },
      });
      return tx.membership.create({
        data: {
          userId: user.id,
          schoolId,
          role: 'SCHOOL_ADMIN',
          loginId,
          status: 'ACTIVE',
          isDefault: true,
          mustChangePassword,
          isRestrictedAdmin: !fullAccess,
          adminPermissions: permissions,
          createdById: actor.userId,
        },
        select: ADMIN_SELECT,
      });
    });

    const names = await this.creatorNames([created.createdById]);
    return {
      success: true,
      admin: this.shape(created, names, actor),
      credentialSlip: this.credentialSlip(school, { fullName, email, loginId }, password, { fullAccess, permissions }),
    };
  }

  async updateAdmin(schoolId: string, membershipId: string, actor: AdminActor, dto: UpdateSchoolAdminDto) {
    await this.assertMainAdmin(schoolId, actor);
    const admin = await this.findAdmin(schoolId, membershipId);
    const data: Record<string, any> = {};
    if (dto?.fullAccess !== undefined || dto?.permissions !== undefined) {
      this.assertNotSelf(admin, actor, "You can't change your own access.");
      const fullAccess = dto.fullAccess !== undefined ? Boolean(dto.fullAccess) : !admin.isRestrictedAdmin;
      const permissions = this.cleanPermissions(fullAccess, dto.permissions ?? admin.adminPermissions);
      if (!fullAccess) await this.assertNotLastMainAdmin(schoolId, admin);
      data.isRestrictedAdmin = !fullAccess;
      data.adminPermissions = permissions;
    }
    const fullName = dto?.fullName !== undefined ? String(dto.fullName || '').trim() : undefined;
    if (fullName !== undefined && !fullName) throw new BadRequestException('Full name is required.');
    if (fullName && fullName !== admin.user?.fullName) {
      await this.prisma.user.update({ where: { id: admin.userId }, data: { fullName } });
    }
    const updated = Object.keys(data).length
      ? await this.prisma.membership.update({ where: { id: admin.id }, data, select: ADMIN_SELECT })
      : await this.findAdmin(schoolId, membershipId);
    const names = await this.creatorNames([updated.createdById]);
    return { success: true, admin: this.shape(updated, names, actor) };
  }

  async resetAdminPassword(schoolId: string, membershipId: string, actor: AdminActor, dto?: { password?: string }) {
    await this.assertMainAdmin(schoolId, actor);
    const admin = await this.findAdmin(schoolId, membershipId);
    this.assertNotSelf(admin, actor, 'To change your own password, use Change password in your profile.');
    const otherSchools = await this.prisma.membership.count({ where: { userId: admin.userId, schoolId: { not: schoolId } } });
    if (admin.user?.schoolId !== schoolId || otherSchools > 0) {
      throw new ForbiddenException(
        `${admin.user?.fullName || 'This admin'} also belongs to another school, so they keep their own password. Ask them to use "Forgot password".`,
      );
    }
    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true, schoolCode: true } });
    if (!school) throw new NotFoundException('School not found');
    const password = this.cleanPassword(dto?.password);
    await this.prisma.user.update({
      where: { id: admin.userId },
      data: { passwordHash: await bcrypt.hash(password, 10), mustChangePassword: true },
    });
    await this.prisma.membership.update({ where: { id: admin.id }, data: { mustChangePassword: true } });
    await this.prisma.refreshToken.deleteMany({ where: { userId: admin.userId } }).catch(() => undefined);
    await this.sessions.revokeAll(admin.userId, 'RESET').catch(() => undefined);
    return {
      success: true,
      credentialSlip: this.credentialSlip(
        school,
        { fullName: admin.user?.fullName || null, email: admin.user?.email || '', loginId: admin.loginId },
        password,
        { fullAccess: !admin.isRestrictedAdmin, permissions: admin.isRestrictedAdmin ? admin.adminPermissions : [] },
      ),
    };
  }

  async setAdminStatus(schoolId: string, membershipId: string, actor: AdminActor, suspend: boolean) {
    await this.assertMainAdmin(schoolId, actor);
    const admin = await this.findAdmin(schoolId, membershipId);
    if (suspend) {
      this.assertNotSelf(admin, actor, "You can't suspend yourself.");
      await this.assertNotLastMainAdmin(schoolId, admin);
    }
    const updated = await this.prisma.membership.update({
      where: { id: admin.id },
      data: { status: suspend ? 'SUSPENDED' : 'ACTIVE' },
      select: ADMIN_SELECT,
    });
    if (suspend) {
      await this.prisma.refreshToken.deleteMany({ where: { userId: admin.userId } }).catch(() => undefined);
      await this.sessions.revokeAll(admin.userId, 'SUSPENDED').catch(() => undefined);
    }
    const names = await this.creatorNames([updated.createdById]);
    return { success: true, admin: this.shape(updated, names, actor) };
  }

  async removeAdmin(schoolId: string, membershipId: string, actor: AdminActor) {
    await this.assertMainAdmin(schoolId, actor);
    const admin = await this.findAdmin(schoolId, membershipId);
    this.assertNotSelf(admin, actor, "You can't remove yourself.");
    await this.assertNotLastMainAdmin(schoolId, admin);

    await this.prisma.refreshToken.deleteMany({ where: { userId: admin.userId } }).catch(() => undefined);
    await this.sessions.revokeAll(admin.userId, 'REMOVED').catch(() => undefined);
    await this.prisma.membership.delete({ where: { id: admin.id } });

    // An account made only to be an admin here goes away with the membership.
    const otherMemberships = await this.prisma.membership.count({ where: { userId: admin.userId } });
    let accountDeleted = false;
    if (!otherMemberships && admin.user?.schoolId === schoolId) {
      if (admin.createdById) {
        accountDeleted = await this.prisma.user
          .delete({ where: { id: admin.userId } })
          .then(() => true)
          .catch(() => false);
      }
      if (!accountDeleted) {
        // Keep the account but take it out of the school so it can't act as an admin here.
        await this.prisma.user
          .update({ where: { id: admin.userId }, data: { schoolId: null, role: 'STUDENT', loginId: null } })
          .catch(() => undefined);
      }
    }
    return { success: true, removed: true, accountDeleted };
  }
}
