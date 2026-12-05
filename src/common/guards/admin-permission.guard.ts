import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../database/prisma.service.js';
import {
  ADMIN_PERMISSION_KEY,
  ADMIN_PERMISSION_LABELS,
  type AdminPermission,
} from '../decorators/admin-permission.decorator.js';

/**
 * Blocks restricted school admins from areas they weren't given. Only applies to SCHOOL_ADMIN
 * users; role checks for everyone else stay with RolesGuard. Use with @RequireAdminPermission().
 */
@Injectable()
export class AdminPermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const permission = this.reflector.getAllAndOverride<AdminPermission | undefined>(ADMIN_PERMISSION_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!permission) return true;
    const req = context.switchToHttp().getRequest();
    const user = req.user;
    if (String(user?.role || '').toUpperCase() !== 'SCHOOL_ADMIN') return true;
    const membership = await findAdminMembership(this.prisma, req.userId || user?.id, user?.membershipId, user?.schoolId);
    if (!membership || !membership.isRestrictedAdmin) return true;
    if ((membership.adminPermissions || []).includes(permission)) return true;
    throw new ForbiddenException({
      code: 'ADMIN_PERMISSION_DENIED',
      requiredPermission: permission,
      message: `You don't have access to ${ADMIN_PERMISSION_LABELS[permission].label}. Ask the main school admin to give you access.`,
    });
  }
}

/** The SCHOOL_ADMIN membership this request acts as (token membership, else the active school). */
export async function findAdminMembership(
  prisma: PrismaService,
  userId?: string,
  membershipId?: string,
  schoolId?: string,
) {
  if (!userId) return null;
  const select = { id: true, schoolId: true, isRestrictedAdmin: true, adminPermissions: true } as const;
  if (membershipId) {
    const m = await prisma.membership.findFirst({ where: { id: membershipId, userId, role: 'SCHOOL_ADMIN' }, select });
    if (m) return m;
  }
  return prisma.membership.findFirst({
    where: { userId, role: 'SCHOOL_ADMIN', ...(schoolId ? { schoolId } : {}) },
    orderBy: { isDefault: 'desc' },
    select,
  });
}
