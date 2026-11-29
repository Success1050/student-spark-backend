import { Body, Controller, Get, Global, Module, Post, Put, Query, UseGuards, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { UserId } from '../../common/decorators/user-id.decorator.js';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard.js';
import { AuditLogService } from '../audit-log/audit-log.service.js';
import {
  CREDIT_ACTIONS,
  CREDIT_ACTION_LABELS,
  SparkCreditsService,
  normalizeCreditCosts,
  normalizeCreditPacks,
} from './spark-credits.service.js';

/** Student / teacher wallet. */
@Controller('credits')
export class CreditsController {
  constructor(private readonly credits: SparkCreditsService) {}

  @Get('wallet')
  wallet(@UserId() userId: string) {
    return this.credits.getWallet(userId);
  }

  @Post('purchase/verify')
  verify(@UserId() userId: string, @Body() dto: { reference?: string; packId?: string }) {
    return this.credits.verifyPurchase(userId, dto);
  }

  /** On: credits are used automatically when a daily limit is reached. Off: always ask/stop. */
  @Post('auto-use')
  autoUse(@UserId() userId: string, @Body('enabled') enabled: boolean) {
    if (!userId) throw new BadRequestException('Sign in first');
    return this.credits.setAutoUse(userId, Boolean(enabled));
  }
}

/** Super admin: packs, costs, sales, gifts. */
@Controller(['super-admin/credits', 'api/super-admin/credits'])
@UseGuards(SuperAdminGuard)
export class SuperAdminCreditsController {
  constructor(
    private readonly credits: SparkCreditsService,
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Get('settings')
  async settings() {
    const s = await this.credits.getSettings();
    return {
      success: true,
      enabled: s.enabled,
      packs: s.packs,
      costs: s.costs,
      actions: CREDIT_ACTIONS.map((key) => ({ key, label: CREDIT_ACTION_LABELS[key] })),
    };
  }

  @Put('settings')
  async update(
    @UserId() actorId: string,
    @Body() dto: { enabled?: boolean; packs?: unknown; costs?: unknown },
  ) {
    const data: Record<string, unknown> = {};
    if (dto.enabled !== undefined) data.creditsEnabled = Boolean(dto.enabled);
    if (dto.packs !== undefined) {
      if (!Array.isArray(dto.packs) || dto.packs.length === 0) throw new BadRequestException('Add at least one credit pack.');
      data.creditPacksJson = normalizeCreditPacks(dto.packs) as any;
    }
    if (dto.costs !== undefined) data.creditCostsJson = normalizeCreditCosts(dto.costs) as any;
    await this.prisma.platformConfig.upsert({
      where: { key: 'GLOBAL' },
      update: data,
      create: { key: 'GLOBAL', ...data },
    });
    this.credits.invalidate();
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_CREDITS',
      entityType: 'PlatformConfig',
      entityId: 'GLOBAL',
      metadata: data as any,
    });
    return this.settings();
  }

  @Get('summary')
  summary(@Query('days') days?: string) {
    return this.credits.summary(Number(days) || 30);
  }

  /** Gift or remove credits for one user (by id or email). */
  @Post('grant')
  async grant(
    @UserId() actorId: string,
    @Body() dto: { userId?: string; email?: string; credits?: number; note?: string },
  ) {
    let userId = String(dto?.userId || '').trim();
    if (!userId && dto?.email) {
      const u = await this.prisma.user.findFirst({
        where: { email: { equals: String(dto.email).trim(), mode: 'insensitive' } },
        select: { id: true },
      });
      if (!u) throw new BadRequestException('No user with that email.');
      userId = u.id;
    }
    if (!userId) throw new BadRequestException('Provide a userId or email.');
    const res = await this.credits.grant(userId, Number(dto?.credits), actorId, dto?.note);
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_GRANT_CREDITS',
      entityType: 'User',
      entityId: userId,
      metadata: { credits: res.delta, note: dto?.note || null },
    });
    return res;
  }
}

@Global()
@Module({
  controllers: [CreditsController, SuperAdminCreditsController],
  providers: [SparkCreditsService],
  exports: [SparkCreditsService],
})
export class SparkCreditsModule {}
