import {
  BadRequestException,
  ForbiddenException,
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuditAction } from '../../common/decorators/audit-action.decorator.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { RolesGuard } from '../../common/guards/roles.guard.js';
import { PrismaService } from '../../database/prisma.service.js';
import {
  ExecuteClassPromotionDto,
  ExecuteSchoolRolloverDto,
  TeacherConfirmPromotionDto,
} from './dto/promotions.dto.js';
import { PromotionsService } from './promotions.service.js';
import { RequireSchoolModule } from '../../common/decorators/school-module.decorator.js';
import { SchoolModuleGuard } from '../../common/guards/school-module.guard.js';
import { RequireAdminPermission } from '../../common/decorators/admin-permission.decorator.js';
import { AdminPermissionGuard } from '../../common/guards/admin-permission.guard.js';

@Controller(['promotions', 'api/promotions'])
@UseGuards(RolesGuard, SchoolModuleGuard, AdminPermissionGuard)
@RequireSchoolModule('PROMOTIONS_ENGINE')
export class PromotionsController {
  constructor(
    private readonly promotionsService: PromotionsService,
    private readonly prisma: PrismaService,
  ) {}

  private async resolveContext(
    userId: string,
    explicitSchoolId?: string,
  ): Promise<{ schoolId: string; role: string }> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { schoolId: true, role: true },
    });
    const schoolId = explicitSchoolId || user?.schoolId;
    if (!schoolId) {
      throw new BadRequestException('User is not assigned to an active institution.');
    }
    // A ?schoolId= other than the user's own school must be backed by an active membership
    // there (super admins excepted); otherwise anyone could run another school's promotions.
    if (explicitSchoolId && explicitSchoolId !== user?.schoolId && user?.role !== 'SUPER_ADMIN') {
      const membership = await this.prisma.membership.findFirst({
        where: {
          userId,
          schoolId: explicitSchoolId,
          status: 'ACTIVE',
          role: { in: ['SCHOOL_ADMIN', 'TEACHER'] },
        },
        select: { role: true },
      });
      if (!membership) {
        throw new ForbiddenException('You do not have access to this school.');
      }
      return { schoolId, role: membership.role };
    }
    return { schoolId, role: user?.role || 'STUDENT' };
  }

  @Get('overview')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN', 'TEACHER')
  @RequireAdminPermission('RESULTS')
  async getOverview(
    @UserId() userId: string,
    @Query('schoolId') schoolId?: string,
    @Query('sessionId') sessionId?: string,
    @Query('passMarkPercent') passMarkPercent?: string,
    @Query('trialMarkPercent') trialMarkPercent?: string,
  ) {
    const ctx = await this.resolveContext(userId, schoolId);
    return this.promotionsService.getPromotionOverview(ctx.schoolId, userId, ctx.role, {
      sessionId,
      passMarkPercent: passMarkPercent ? Number(passMarkPercent) : undefined,
      trialMarkPercent: trialMarkPercent ? Number(trialMarkPercent) : undefined,
    });
  }

  @Get('classes/:classId/preview')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN', 'TEACHER')
  @RequireAdminPermission('RESULTS')
  async getClassPreview(
    @UserId() userId: string,
    @Param('classId') classId: string,
    @Query('schoolId') schoolId?: string,
    @Query('sessionId') sessionId?: string,
    @Query('passMarkPercent') passMarkPercent?: string,
    @Query('trialMarkPercent') trialMarkPercent?: string,
  ) {
    const ctx = await this.resolveContext(userId, schoolId);
    return this.promotionsService.getClassPromotionPreview(ctx.schoolId, classId, {
      sessionId,
      passMarkPercent: passMarkPercent ? Number(passMarkPercent) : undefined,
      trialMarkPercent: trialMarkPercent ? Number(trialMarkPercent) : undefined,
    });
  }

  @Post('classes/:classId/teacher-confirm')
  @Roles('TEACHER', 'SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('PROMOTION_CLASS_CONFIRMED', 'PromotionClassReview')
  @RequireAdminPermission('RESULTS')
  async confirmClassByTeacher(
    @UserId() userId: string,
    @Param('classId') classId: string,
    @Body() dto: TeacherConfirmPromotionDto,
    @Query('schoolId') schoolId?: string,
  ) {
    const ctx = await this.resolveContext(userId, schoolId);
    return this.promotionsService.confirmClassByTeacher(
      ctx.schoolId,
      classId,
      userId,
      ctx.role,
      dto,
    );
  }

  @Post('execute-class')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('CLASS_PROMOTION_EXECUTED', 'PromotionBatch')
  @RequireAdminPermission('RESULTS')
  async executeClassPromotion(
    @UserId() userId: string,
    @Body() dto: ExecuteClassPromotionDto,
    @Query('schoolId') schoolId?: string,
  ) {
    const ctx = await this.resolveContext(userId, schoolId);
    return this.promotionsService.executeClassPromotion(ctx.schoolId, userId, ctx.role, dto);
  }

  @Post('execute-school-rollover')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('SCHOOL_WIDE_ROLLOVER_EXECUTED', 'PromotionBatch')
  @RequireAdminPermission('RESULTS')
  async executeSchoolRollover(
    @UserId() userId: string,
    @Body() dto: ExecuteSchoolRolloverDto,
    @Query('schoolId') schoolId?: string,
  ) {
    const ctx = await this.resolveContext(userId, schoolId);
    return this.promotionsService.executeSchoolWideRollover(ctx.schoolId, userId, ctx.role, dto);
  }

  @Get('batches')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @RequireAdminPermission('RESULTS')
  async getBatches(
    @UserId() userId: string,
    @Query('schoolId') schoolId?: string,
  ) {
    const ctx = await this.resolveContext(userId, schoolId);
    return this.promotionsService.getPromotionBatches(ctx.schoolId);
  }

  @Post('batches/:batchId/undo')
  @Roles('SCHOOL_ADMIN', 'SUPER_ADMIN')
  @AuditAction('PROMOTION_BATCH_UNDONE', 'PromotionBatch')
  @RequireAdminPermission('RESULTS')
  async undoBatch(
    @UserId() userId: string,
    @Param('batchId') batchId: string,
    @Query('schoolId') schoolId?: string,
  ) {
    const ctx = await this.resolveContext(userId, schoolId);
    return this.promotionsService.undoPromotionBatch(ctx.schoolId, batchId, userId, ctx.role);
  }
}
