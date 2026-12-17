import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from '../../common/decorators/public.decorator.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { AuditAction } from '../../common/decorators/audit-action.decorator.js';
import { ParentCodeService } from './parent-code.service.js';

function clientIp(req: Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.ip || req.socket?.remoteAddress || 'unknown';
}

/** Parents join and link children with the parent code on the child's slip (no email needed). */
@Controller()
export class ParentCodeController {
  constructor(private readonly parentCode: ParentCodeService) {}

  /** Body { fullName, phone, password, code, email?, deviceId? }. Returns the same payload as auth/login. */
  @Public()
  @Post(['auth/parent/register-with-code', 'api/auth/parent/register-with-code'])
  @HttpCode(200)
  @AuditAction('PARENT_REGISTER_WITH_CODE', 'User')
  registerWithCode(
    @Body() body: { fullName?: string; phone?: string; password?: string; code?: string; email?: string; deviceId?: string },
    @Req() req: Request,
  ) {
    return this.parentCode.registerWithCode(body || {}, clientIp(req));
  }

  /** Signed-in parent links another child. Body { code }. */
  @Post(['parent/link-child-by-code', 'api/parent/link-child-by-code', 'portals/parent/link-child-by-code', 'api/portals/parent/link-child-by-code'])
  @HttpCode(200)
  @AuditAction('PARENT_LINK_CHILD_BY_CODE', 'ParentChildLink')
  linkChildByCode(@UserId() userId: string, @Body() body: { code?: string }, @Req() req: Request) {
    return this.parentCode.linkChildByCode(userId, body?.code, clientIp(req));
  }
}
