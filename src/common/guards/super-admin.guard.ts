import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { jwtVerify } from 'jose';
import { SchoolEntitlementsService } from '../../modules/entitlements/school-entitlements.service.js';

/**
 * Cryptographic + Live-DB Guard for ALL /super-admin/* endpoints.
 * Verifies HS256 JWT signature, ensures SUPER_ADMIN role, and checks live
 * database `isSuperAdminActive` flag so revoked operators lose access immediately.
 */
@Injectable()
export class SuperAdminGuard implements CanActivate {
  constructor(private readonly entitlements: SchoolEntitlementsService) {}

  private getJwtSecret(): Uint8Array {
    const secret =
      process.env.JWT_SECRET ||
      process.env.JWT_ACCESS_SECRET ||
      'studentspark-default-secret-key';
    return new TextEncoder().encode(secret);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const authHeader: string | undefined = request?.headers?.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('SuperAdmin Bearer token required');
    }

    const token = authHeader.substring(7).trim();
    let payload: any;
    try {
      const verified = await jwtVerify(token, this.getJwtSecret());
      payload = verified.payload;
    } catch {
      throw new UnauthorizedException(
        'Invalid or expired SuperAdmin session token',
      );
    }

    const userId = String(payload?.sub || payload?.id || '').trim();
    const tokenRole = String(payload?.role || '').toUpperCase();

    if (!userId || tokenRole !== 'SUPER_ADMIN') {
      throw new ForbiddenException(
        'Access denied: SuperAdmin privileges required.',
      );
    }

    const status = await this.entitlements.getSuperAdminActiveStatus(userId);
    if (!status.isActive || !status.user) {
      throw new ForbiddenException(
        'Access revoked or restricted to active SuperAdmin operators only.',
      );
    }

    request.user = {
      ...request.user,
      id: status.user.id,
      sub: status.user.id,
      email: status.user.email,
      fullName: status.user.fullName,
      role: 'SUPER_ADMIN',
      superAdminPermissionTier: status.permissionTier,
    };
    request.userId = status.user.id;
    request.superAdminTier = status.permissionTier;

    return true;
  }
}
