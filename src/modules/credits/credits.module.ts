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
import {
  DEFAULT_FEATURE_GATES,
  FeatureGatesService,
  GATED_FEATURES,
  GATED_FEATURE_LABELS,
  GATE_AUDIENCES,
  GATE_MODES,
  type GatedFeature,
} from './feature-gates.service.js';
import {
  DEFAULT_PERSONAL_COVERAGE,
  INDEPENDENT_FEATURE_CATALOG,
  PERSONAL_COVERAGE_FEATURES,
  SchoolEntitlementsService,
  normalizePersonalCoverage,
} from '../entitlements/school-entitlements.service.js';

/** Student / teacher wallet. */
@Controller('credits')
export class CreditsController {
  constructor(
    private readonly credits: SparkCreditsService,
    private readonly gates: FeatureGatesService,
  ) {}

  /** Access status for gated features (e.g. "2 free applies left today"). `features` = comma list. */
  @Get('gates')
  async gateStatus(@UserId() userId: string, @Query('features') features?: string, @Query('ref') ref?: string) {
    if (!userId) throw new BadRequestException('Sign in first');
    const wanted = String(features || '')
      .split(',')
      .map((f) => f.trim())
      .filter((f): f is GatedFeature => (GATED_FEATURES as readonly string[]).includes(f));
    const list = wanted.length ? wanted : [...GATED_FEATURES];
    const checks = await Promise.all(list.map((f) => this.gates.check(userId, f, ref || undefined)));
    return { success: true, gates: Object.fromEntries(checks.map((c) => [c.feature, c])) };
  }

  @Get('wallet')
  async wallet(@UserId() userId: string) {
    const [w, gateRows] = await Promise.all([
      this.credits.getWallet(userId),
      this.gates.creditPriceRows(userId).catch(() => []),
    ]);
    return { ...w, costs: [...w.costs, ...gateRows] };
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
    private readonly gates: FeatureGatesService,
    private readonly entitlements: SchoolEntitlementsService,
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

  /** Feature access rules: plan / credits / free uses per day, per audience. */
  @Get('gates')
  async getGates() {
    return {
      success: true,
      config: await this.gates.getConfig(),
      defaults: DEFAULT_FEATURE_GATES,
      features: GATED_FEATURES.map((key) => ({ key, label: GATED_FEATURE_LABELS[key] })),
      audiences: GATE_AUDIENCES,
      modes: GATE_MODES,
    };
  }

  @Put('gates')
  async saveGates(@UserId() actorId: string, @Body() dto: { config?: unknown }) {
    if (!dto?.config || typeof dto.config !== 'object') throw new BadRequestException('config is required');
    const config = await this.gates.saveConfig(dto.config);
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_FEATURE_GATES',
      entityType: 'PlatformConfig',
      entityId: 'GLOBAL',
      metadata: config as any,
    });
    return this.getGates();
  }

  /**
   * Who unlocks each personal feature (chats, e-library, games, AI tools, olympiads) for school
   * users: the school's plan as a bonus (or their own plan), or personal plans only.
   */
  @Get('coverage')
  async getCoverage() {
    const flags = await this.entitlements.getBillingEnforcementFlags();
    return {
      success: true,
      config: flags.personalCoverage,
      defaults: DEFAULT_PERSONAL_COVERAGE,
      features: PERSONAL_COVERAGE_FEATURES.map((key) => ({
        key,
        label: INDEPENDENT_FEATURE_CATALOG.find((f) => f.key === key)?.label || key,
      })),
    };
  }

  @Put('coverage')
  async saveCoverage(@UserId() actorId: string, @Body() dto: { config?: unknown }) {
    if (!dto?.config || typeof dto.config !== 'object') throw new BadRequestException('config is required');
    const config = normalizePersonalCoverage(dto.config);
    await this.prisma.platformConfig.upsert({
      where: { key: 'GLOBAL' },
      update: { personalFeatureCoverageJson: config as any },
      create: { key: 'GLOBAL', personalFeatureCoverageJson: config as any },
    });
    this.entitlements.invalidateAll();
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_PERSONAL_COVERAGE',
      entityType: 'PlatformConfig',
      entityId: 'GLOBAL',
      metadata: config as any,
    });
    return this.getCoverage();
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
        // One email can have several accounts: prefer the personal one (no school).
        orderBy: [{ schoolId: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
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
  providers: [SparkCreditsService, FeatureGatesService],
  exports: [SparkCreditsService, FeatureGatesService],
})
export class SparkCreditsModule {}
