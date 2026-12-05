import { Controller, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { TermSnapshotService } from './term-snapshot.service.js';

/**
 * Fees + new intake snapshot for the "Session & Term" stats screen.
 * Restricted admins get each section only with the matching area (FINANCE; STUDENTS or STAFF);
 * otherwise that section is null and listed in `hidden`.
 */
@Controller(['assessments-grading', 'api/assessments-grading'])
@UseGuards(RolesGuard)
export class TermSnapshotController {
  constructor(private readonly snapshotService: TermSnapshotService) {}

  @Get('schools/:schoolId/analytics/term-snapshot')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  getTermSnapshot(
    @Req() req: any,
    @UserId() userId: string,
    @Param('schoolId') schoolId: string,
    @Query('sessionId') sessionId?: string,
    @Query('termId') termId?: string,
    @Query('details') details?: string,
  ) {
    return this.snapshotService.getSnapshot(
      { userId, role: req?.user?.role, membershipId: req?.user?.membershipId },
      schoolId,
      {
        sessionId: sessionId || undefined,
        termId: termId || undefined,
        details: details === '1' || details === 'true',
      },
    );
  }
}
