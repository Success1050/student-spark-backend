import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard.js';
import { SupportService, type TicketListQuery } from './support.service.js';

/** StudentSpark support inbox: PLATFORM tickets (independents, unlinked parents, school admins). */
@Controller(['super-admin/support', 'api/super-admin/support'])
@UseGuards(SuperAdminGuard)
export class SuperAdminSupportController {
  constructor(private readonly support: SupportService) {}

  @Get('tickets')
  list(@Query() query: TicketListQuery) {
    return this.support.listPlatformTickets(query || {});
  }

  @Get('tickets/:id')
  get(@Param('id') id: string) {
    return this.support.getPlatformTicket(id);
  }

  @Post('tickets/:id/messages')
  reply(@UserId() actorId: string, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.support.replyPlatformTicket(actorId, id, body || {});
  }

  @Patch('tickets/:id/status')
  setStatus(@Param('id') id: string, @Body('status') status: unknown) {
    return this.support.setPlatformTicketStatus(id, status);
  }
}
