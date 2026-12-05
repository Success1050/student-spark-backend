import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Public } from '../../common/decorators/public.decorator.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { RequireAdminPermission } from '../../common/decorators/admin-permission.decorator.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { AdminPermissionGuard } from '../../common/guards/admin-permission.guard.js';
import { extractUserId } from '../../common/utils/user-extractor.util.js';
import { SupportService, type SupportRequestContext, type TicketListQuery } from './support.service.js';

function contextOf(req: any): SupportRequestContext {
  return {
    role: req?.user?.role ?? null,
    schoolId: req?.user?.activeTenantId || req?.user?.schoolId || null,
    membershipId: req?.user?.membershipId ?? null,
  };
}

function requireUser(userId: string) {
  if (!userId) throw new UnauthorizedException('Please sign in again');
  return userId;
}

type UploadFile = { buffer?: Buffer; mimetype?: string; size?: number; originalname?: string } | undefined;

/** Help & support for every signed-in user, plus the school admin ticket inbox. */
@Controller(['support', 'api/support'])
export class SupportController {
  constructor(private readonly support: SupportService) {}

  /** Contact to show in the apps. Signed-in school users get their school instead. */
  @Public()
  @Get('contact')
  getContact(@Req() req: any) {
    const userId = extractUserId(req);
    return this.support.getContactFor(userId || null, contextOf(req));
  }

  /** Upload one screenshot (multipart field "file"); returns its URL for the ticket. */
  @Post('uploads')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  upload(@UploadedFile() file: UploadFile, @UserId() userId: string) {
    return this.support.uploadScreenshot(requireUser(userId), file);
  }

  // ---------------- My tickets ----------------

  @Post('tickets')
  create(@UserId() userId: string, @Req() req: any, @Body() body: Record<string, unknown>) {
    return this.support.createTicket(requireUser(userId), contextOf(req), body || {});
  }

  @Get('tickets')
  listMine(@UserId() userId: string, @Query() query: TicketListQuery) {
    return this.support.listMyTickets(requireUser(userId), query || {});
  }

  @Get('tickets/:id')
  getMine(@UserId() userId: string, @Param('id') id: string) {
    return this.support.getMyTicket(requireUser(userId), id);
  }

  @Post('tickets/:id/messages')
  addMessage(@UserId() userId: string, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.support.addMyMessage(requireUser(userId), id, body || {});
  }

  @Post('tickets/:id/close')
  close(@UserId() userId: string, @Param('id') id: string) {
    return this.support.closeMyTicket(requireUser(userId), id);
  }

  // ---------------- School admin inbox ----------------

  @Get('school/tickets')
  @Roles('SCHOOL_ADMIN')
  @UseGuards(RolesGuard, AdminPermissionGuard)
  @RequireAdminPermission('SUPPORT_TICKETS')
  listSchool(@UserId() userId: string, @Req() req: any, @Query() query: TicketListQuery) {
    return this.support.listSchoolTickets(requireUser(userId), contextOf(req), query || {});
  }

  @Get('school/tickets/:id')
  @Roles('SCHOOL_ADMIN')
  @UseGuards(RolesGuard, AdminPermissionGuard)
  @RequireAdminPermission('SUPPORT_TICKETS')
  getSchool(@UserId() userId: string, @Req() req: any, @Param('id') id: string) {
    return this.support.getSchoolTicket(requireUser(userId), contextOf(req), id);
  }

  @Post('school/tickets/:id/messages')
  @Roles('SCHOOL_ADMIN')
  @UseGuards(RolesGuard, AdminPermissionGuard)
  @RequireAdminPermission('SUPPORT_TICKETS')
  replySchool(
    @UserId() userId: string,
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.support.replySchoolTicket(requireUser(userId), contextOf(req), id, body || {});
  }

  @Patch('school/tickets/:id/status')
  @Roles('SCHOOL_ADMIN')
  @UseGuards(RolesGuard, AdminPermissionGuard)
  @RequireAdminPermission('SUPPORT_TICKETS')
  setSchoolStatus(
    @UserId() userId: string,
    @Req() req: any,
    @Param('id') id: string,
    @Body('status') status: unknown,
  ) {
    return this.support.setSchoolTicketStatus(requireUser(userId), contextOf(req), id, status);
  }
}
