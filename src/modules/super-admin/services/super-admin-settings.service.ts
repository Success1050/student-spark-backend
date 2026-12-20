import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  OpenAiService,
  SUPPORTED_AI_MODELS,
} from '../../ai/services/openai.service.js';
import { AuditLogService } from '../../audit-log/audit-log.service.js';
import { SchoolEntitlementsService } from '../../entitlements/school-entitlements.service.js';
import { EmailNotificationProvider } from '../../notifications/providers/email-notification.provider.js';
import { normalizeGameAccess } from '../../games/game-access.service.js';
import {
  normalizeSupportContactInput,
  readSupportContact,
} from '../../support/support-contact.util.js';

@Injectable()
export class SuperAdminSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly openAi: OpenAiService,
    private readonly entitlements: SchoolEntitlementsService,
    private readonly auditLog: AuditLogService,
    private readonly emailProvider: EmailNotificationProvider,
  ) {}

  private generateTempPassword(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
    let out = '';
    for (let i = 0; i < 8; i++) {
      out += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return `SA!${out}`;
  }

  async getPlatformSettings() {
    let config = await this.prisma.platformConfig.findUnique({
      where: { key: 'GLOBAL' },
    });
    if (!config) {
      config = await this.prisma.platformConfig.create({
        data: { key: 'GLOBAL' },
      });
    }

    const { geminiApiKeyOverride, ...safeConfig } = config;

    return {
      success: true,
      config: {
        ...safeConfig,
        hasGeminiKeyOverride: Boolean(geminiApiKeyOverride),
        hasEnvOpenAiKey: Boolean(
          process.env.OPENAI_API_KEY &&
            !process.env.OPENAI_API_KEY.includes('missing'),
        ),
        hasEnvGeminiKey: Boolean(process.env.GEMINI_API_KEY),
      },
      supportedAiModels: SUPPORTED_AI_MODELS,
    };
  }

  async updatePlatformSettings(actorId: string, dto: Record<string, any>) {
    const updateData: Record<string, any> = {};

    const numFields = [
      'marketplacePlatformPercent',
      'studentReferralCommissionPercent',
      'schoolReferralBountyPercent',
      'schoolFeeTransactionFeePercent',
      'minimumWithdrawalKobo',
      'paystackConvenienceFeeKobo',
      'aiResearchIntervalHours',
      'largeNotePageThreshold',
      'groupBattleMinPlayers',
      'groupBattleMaxPlayers',
      'groupBattleDailyHosts',
      'groupBattleDailyPlays',
      'groupBattleFreeDailyHosts',
      'groupBattleFreeDailyPlays',
      'groupBattleFreeMaxPlayers',
    ];
    for (const f of numFields) {
      if (dto[f] !== undefined && !Number.isNaN(Number(dto[f]))) {
        updateData[f] = Number(dto[f]);
      }
    }

    if (dto.aiProvider !== undefined) {
      const normalized = String(dto.aiProvider).toUpperCase();
      if (normalized !== 'OPENAI' && normalized !== 'GEMINI') {
        throw new BadRequestException('aiProvider must be OPENAI or GEMINI');
      }
      updateData.aiProvider = normalized;
    }

    const strFields = [
      'aiTutorModel',
      'aiSummarizerModel',
      'aiQuizModel',
      'aiResearchModel',
      'maintenanceMessage',
    ];
    for (const f of strFields) {
      if (dto[f] !== undefined) {
        updateData[f] = dto[f] === null ? null : String(dto[f]).trim();
      }
    }

    if (dto.geminiApiKeyOverride !== undefined) {
      const trimmed = String(dto.geminiApiKeyOverride || '').trim();
      updateData.geminiApiKeyOverride = trimmed || null;
    }

    const boolFields = [
      'aiResearchAutoEnabled',
      'maintenanceMode',
      'allowPublicSignups',
      'requireSuperAdminOtp',
      'enforceInstitutionSubscriptions',
      'enforceIndependentSubscriptions',
      'requireSubscriptionForLargeNotes',
      'requireSubscriptionForOcr',
      'groupBattleEnabled',
      'groupBattleTieToSubscription',
      'groupBattleFreeCanHost',
      'groupBattleJoinRequiresSubscription',
    ];
    for (const f of boolFields) {
      if (dto[f] !== undefined) {
        updateData[f] = Boolean(dto[f]);
      }
    }

    if (dto.aiResearchSourcesJson !== undefined) {
      updateData.aiResearchSourcesJson = dto.aiResearchSourcesJson;
    }
    if (dto.gameAccessJson !== undefined) {
      if (dto.gameAccessJson !== null && typeof dto.gameAccessJson !== 'object') {
        throw new BadRequestException('gameAccessJson must be an object of game rules');
      }
      // Stored fully normalised: every game key, booleans and a 0-100 free plays number.
      updateData.gameAccessJson = normalizeGameAccess(dto.gameAccessJson) as any;
    }
    if (dto.aiBookSourcesJson !== undefined) {
      updateData.aiBookSourcesJson = dto.aiBookSourcesJson;
    }

    if (updateData.largeNotePageThreshold !== undefined) {
      const n = Math.round(Number(updateData.largeNotePageThreshold));
      if (!Number.isFinite(n) || n < 1 || n > 5000) {
        throw new BadRequestException('largeNotePageThreshold must be between 1 and 5000 pages');
      }
      updateData.largeNotePageThreshold = n;
    }

    const intRange = (key: string, min: number, max: number, label: string) => {
      if (updateData[key] === undefined) return;
      const n = Math.round(Number(updateData[key]));
      if (!Number.isFinite(n) || n < min || n > max) {
        throw new BadRequestException(`${label} must be between ${min} and ${max}`);
      }
      updateData[key] = n;
    };
    intRange('groupBattleMinPlayers', 2, 100, 'Minimum players to start');
    intRange('groupBattleMaxPlayers', 2, 100, 'Max players (standard)');
    intRange('groupBattleFreeMaxPlayers', 2, 100, 'Max players (free plan)');
    intRange('groupBattleDailyHosts', 0, 1000, 'Games hosted per day (standard)');
    intRange('groupBattleDailyPlays', 0, 1000, 'Games played per day (standard)');
    intRange('groupBattleFreeDailyHosts', 0, 1000, 'Games hosted per day (free plan)');
    intRange('groupBattleFreeDailyPlays', 0, 1000, 'Games played per day (free plan)');
    const roomKeys = ['groupBattleMinPlayers', 'groupBattleMaxPlayers', 'groupBattleFreeMaxPlayers'];
    if (roomKeys.some((k) => updateData[k] !== undefined)) {
      const current = await this.prisma.platformConfig.findUnique({
        where: { key: 'GLOBAL' },
        select: { groupBattleMinPlayers: true, groupBattleMaxPlayers: true, groupBattleFreeMaxPlayers: true },
      });
      const minP = updateData.groupBattleMinPlayers ?? current?.groupBattleMinPlayers ?? 2;
      const maxP = updateData.groupBattleMaxPlayers ?? current?.groupBattleMaxPlayers ?? 20;
      const freeMaxP = updateData.groupBattleFreeMaxPlayers ?? current?.groupBattleFreeMaxPlayers ?? 4;
      if (minP > maxP) throw new BadRequestException('Minimum players cannot be more than the standard max players');
      if (freeMaxP > maxP) throw new BadRequestException('Free-plan rooms cannot be bigger than standard rooms');
      if (minP > freeMaxP) throw new BadRequestException('Minimum players cannot be more than the free-plan max players');
    }

    const saved = await this.prisma.platformConfig.upsert({
      where: { key: 'GLOBAL' },
      create: { key: 'GLOBAL', ...updateData },
      update: updateData,
    });

    this.openAi.invalidateConfigCache();
    if (
      dto.enforceInstitutionSubscriptions !== undefined ||
      dto.enforceIndependentSubscriptions !== undefined
    ) {
      this.entitlements.invalidateAll();
    }

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_PLATFORM_SETTINGS',
      entityType: 'PlatformConfig',
      entityId: saved.id,
      metadata: {
        updatedKeys: Object.keys(updateData).filter(
          (k) => k !== 'geminiApiKeyOverride',
        ),
        aiProvider: saved.aiProvider,
      },
    });

    return this.getPlatformSettings();
  }

  async listOperators() {
    const operators = await this.prisma.user.findMany({
      where: { role: UserRole.SUPER_ADMIN },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        email: true,
        fullName: true,
        username: true,
        avatarUrl: true,
        isSuperAdminActive: true,
        superAdminPermissionTier: true,
        invitedBySuperAdminId: true,
        lastLoginAt: true,
        createdAt: true,
      },
    });
    return { success: true, operators };
  }

  async inviteOperator(
    actorId: string,
    dto: {
      fullName: string;
      email: string;
      password?: string;
      permissionTier?: 'ROOT' | 'OPERATIONS' | 'FINANCE' | 'CONTENT';
    },
  ) {
    const email = dto.email?.trim().toLowerCase();
    const fullName = dto.fullName?.trim();
    if (!email || !fullName) {
      throw new BadRequestException('Operator full name and email are required');
    }

    // Platform operators must use an email no other account uses.
    const existing = await this.prisma.user.findFirst({ where: { email } });
    if (existing) {
      throw new ConflictException(`Email "${email}" is already registered`);
    }

    const tempPassword = dto.password?.trim() || this.generateTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    const tier = dto.permissionTier || 'OPERATIONS';

    const operator = await this.prisma.user.create({
      data: {
        email,
        passwordHash,
        fullName,
        username: fullName.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
        role: UserRole.SUPER_ADMIN,
        isSuperAdminActive: true,
        superAdminPermissionTier: tier,
        invitedBySuperAdminId: actorId,
        mustChangePassword: true,
        referralCode: `SPARK-SA-${randomUUID().slice(0, 6).toUpperCase()}`,
        wallet: {
          create: {
            availableBalanceKobo: 0,
            pendingBalanceKobo: 0,
            totalWithdrawnKobo: 0,
          },
        },
      },
      select: {
        id: true,
        email: true,
        fullName: true,
        isSuperAdminActive: true,
        superAdminPermissionTier: true,
        invitedBySuperAdminId: true,
        createdAt: true,
      },
    });

    const html = this.emailProvider.buildBrandedEmailHtml({
      recipientName: fullName,
      title: 'You Have Been Invited to StudentSpark SuperAdmin',
      category: `SUPERADMIN ACCESS • ${tier}`,
      body: [
        `An administrator has granted you ${tier} access to the StudentSpark SuperAdmin Command Center.`,
        ``,
        `Login Email: ${email}`,
        `Temporary Password: ${tempPassword}`,
        `Note: Email OTP verification is enforced on sign-in.`,
      ].join('\n'),
    });

    void this.emailProvider
      .sendEmail({
        to: email,
        subject: '🔐 Your StudentSpark SuperAdmin Console Credentials',
        html,
      })
      .catch(() => undefined);

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_INVITE_OPERATOR',
      entityType: 'User',
      entityId: operator.id,
      metadata: { email, permissionTier: tier },
    });

    return {
      success: true,
      operator,
      temporaryPassword: tempPassword,
      message: `SuperAdmin operator "${fullName}" invited successfully.`,
    };
  }

  async updateOperator(
    operatorId: string,
    actorId: string,
    dto: {
      isSuperAdminActive?: boolean;
      superAdminPermissionTier?: string;
      resetPassword?: boolean;
    },
  ) {
    const op = await this.prisma.user.findUnique({ where: { id: operatorId } });
    if (!op || op.role !== UserRole.SUPER_ADMIN) {
      throw new NotFoundException('SuperAdmin operator not found');
    }

    if (operatorId === actorId && dto.isSuperAdminActive === false) {
      throw new BadRequestException(
        'You cannot revoke your own active SuperAdmin access.',
      );
    }

    let temporaryPassword: string | null = null;
    const data: Record<string, any> = {};

    if (dto.isSuperAdminActive !== undefined) {
      data.isSuperAdminActive = Boolean(dto.isSuperAdminActive);
    }
    if (dto.superAdminPermissionTier !== undefined) {
      data.superAdminPermissionTier = String(
        dto.superAdminPermissionTier,
      ).toUpperCase();
    }
    if (dto.resetPassword) {
      temporaryPassword = this.generateTempPassword();
      data.passwordHash = await bcrypt.hash(temporaryPassword, 10);
      data.mustChangePassword = true;
    }

    const updated = await this.prisma.user.update({
      where: { id: operatorId },
      data,
      select: {
        id: true,
        email: true,
        fullName: true,
        isSuperAdminActive: true,
        superAdminPermissionTier: true,
        lastLoginAt: true,
        createdAt: true,
      },
    });

    this.entitlements.invalidateSuperAdmin(operatorId);

    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_OPERATOR',
      entityType: 'User',
      entityId: operatorId,
      metadata: {
        isSuperAdminActive: dto.isSuperAdminActive,
        superAdminPermissionTier: dto.superAdminPermissionTier,
        resetPassword: Boolean(dto.resetPassword),
      },
    });

    return {
      success: true,
      operator: updated,
      temporaryPassword,
      message: 'SuperAdmin operator updated successfully.',
    };
  }

  /** Support contact shown in the apps and where platform tickets are emailed. */
  async getSupportContact() {
    return { success: true, contact: await readSupportContact(this.prisma) };
  }

  async updateSupportContact(actorId: string, dto: Record<string, unknown>) {
    const data = normalizeSupportContactInput(dto || {});
    if (Object.keys(data).length === 0) {
      throw new BadRequestException('Nothing to update.');
    }
    const saved = await this.prisma.platformConfig.upsert({
      where: { key: 'GLOBAL' },
      create: { key: 'GLOBAL', ...data },
      update: data,
    });
    void this.auditLog.record({
      userId: actorId,
      actorRole: 'SUPER_ADMIN',
      action: 'SUPERADMIN_UPDATE_SUPPORT_CONTACT',
      entityType: 'PlatformConfig',
      entityId: saved.id,
      metadata: { updatedKeys: Object.keys(data) },
    });
    return { success: true, contact: await readSupportContact(this.prisma), message: 'Support contact saved.' };
  }
}
