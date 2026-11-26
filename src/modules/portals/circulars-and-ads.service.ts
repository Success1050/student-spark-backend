import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  BroadcastPriority,
  CircularTargetAudience,
  MembershipStatus,
  SchoolAdStatus,
  UserRole,
} from '@prisma/client';
import axios from 'axios';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { OpenAiService } from '../ai/services/openai.service.js';
import { AuditLogService } from '../audit-log/audit-log.service.js';
import { EmailNotificationProvider } from '../notifications/providers/email-notification.provider.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { StorageService } from '../storage/storage.service.js';

@Injectable()
export class CircularsAndAdsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly emailProvider: EmailNotificationProvider,
    private readonly auditLog: AuditLogService,
    private readonly storage: StorageService,
    private readonly openAi: OpenAiService,
  ) {}

  private async resolveBannerImage(
    bannerImageBase64?: string,
    bannerImageUrl?: string,
  ): Promise<string | null> {
    if (bannerImageBase64?.trim()) {
      const raw = bannerImageBase64.trim();
      const clean = raw.includes('base64,') ? raw.split('base64,')[1] : raw;
      const buf = Buffer.from(clean, 'base64');
      if (buf.byteLength > 0) {
        try {
          const uploaded = await this.storage.uploadImageBuffer(
            buf,
            `school_ad_${randomUUID().slice(0, 10)}.jpg`,
            'community-images',
          );
          return uploaded.publicUrl;
        } catch {
          return raw.startsWith('data:image/')
            ? raw
            : `data:image/jpeg;base64,${clean}`;
        }
      }
    }
    return bannerImageUrl?.trim() || null;
  }

  private async resolveCaller(userId: string) {
    if (!userId) throw new UnauthorizedException('Authentication required');
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        school: true,
        memberships: {
          where: { status: { not: MembershipStatus.SUSPENDED } },
          include: { school: true },
          orderBy: { isDefault: 'desc' },
        },
      },
    });
    if (!user) throw new UnauthorizedException('User account not found');
    const activeMembership = user.memberships?.[0] || null;
    const school = activeMembership?.school || user.school || null;
    const role = activeMembership?.role || user.role;
    const schoolId = school?.id || user.schoolId || null;

    return {
      user,
      userId: user.id,
      role,
      schoolId,
      schoolName: school?.name || null,
      schoolCode: school?.schoolCode || null,
      isIndependent:
        !schoolId &&
        role !== UserRole.SUPER_ADMIN &&
        role !== UserRole.PARENT,
    };
  }

  private generateCircularRef(schoolCode?: string | null): string {
    const prefix = (schoolCode || 'SCH').replace(/[^A-Z0-9]/gi, '').slice(0, 5).toUpperCase();
    const num = Math.floor(1000 + Math.random() * 9000);
    return `CIR-${prefix}-${new Date().getFullYear()}-${num}`;
  }

  // =========================================================================
  // MULTI-CHANNEL ANNOUNCEMENTS & PRINTABLE CIRCULARS
  // =========================================================================
  async listSchoolCirculars(
    userId: string,
    query: { category?: string; schoolId?: string } = {},
  ) {
    const caller = await this.resolveCaller(userId);

    // Resolve which schools this user can view circulars for
    let targetSchoolIds: string[] = [];
    if (caller.schoolId) {
      targetSchoolIds.push(caller.schoolId);
    }
    if (caller.role === UserRole.PARENT) {
      const links = await this.prisma.parentChildLink.findMany({
        where: { parentId: userId },
        select: { schoolId: true },
      });
      for (const l of links) {
        if (!targetSchoolIds.includes(l.schoolId)) {
          targetSchoolIds.push(l.schoolId);
        }
      }
    }
    if (caller.role === UserRole.SUPER_ADMIN && query.schoolId) {
      targetSchoolIds = [query.schoolId];
    }

    if (targetSchoolIds.length === 0 && caller.role !== UserRole.SUPER_ADMIN) {
      return { success: true, circulars: [] };
    }

    const where: any = {};
    if (targetSchoolIds.length > 0) {
      where.schoolId = { in: targetSchoolIds };
    }
    if (query.category && query.category !== 'ALL') {
      where.category = query.category;
    }

    if (caller.role === UserRole.STUDENT) {
      where.targetAudience = {
        in: [
          CircularTargetAudience.ALL_PARENTS_AND_STUDENTS,
          CircularTargetAudience.STUDENTS_ONLY,
          CircularTargetAudience.SPECIFIC_CLASSES,
        ],
      };
    } else if (caller.role === UserRole.PARENT) {
      where.targetAudience = {
        in: [
          CircularTargetAudience.ALL_PARENTS_AND_STUDENTS,
          CircularTargetAudience.PARENTS_ONLY,
          CircularTargetAudience.SPECIFIC_CLASSES,
        ],
      };
    }

    const circulars = await this.prisma.schoolCircular.findMany({
      where,
      include: {
        school: {
          select: {
            id: true,
            name: true,
            schoolCode: true,
            logoUrl: true,
            address: true,
            contactEmail: true,
            contactPhone: true,
          },
        },
        author: { select: { id: true, fullName: true, role: true, avatarUrl: true } },
      },
      orderBy: [{ isPinned: 'desc' }, { publishedAt: 'desc' }],
      take: 40,
    });

    return {
      success: true,
      circulars,
    };
  }

  async createSchoolCircular(
    userId: string,
    dto: {
      title: string;
      body: string;
      category?: string;
      priority?: BroadcastPriority;
      targetAudience?: CircularTargetAudience;
      targetClassIds?: string[];
      channels?: string[];
      isPinned?: boolean;
    },
  ) {
    const caller = await this.resolveCaller(userId);
    if (
      !caller.schoolId ||
      (caller.role !== UserRole.SCHOOL_ADMIN &&
        caller.role !== UserRole.SUPER_ADMIN &&
        caller.role !== UserRole.TEACHER)
    ) {
      throw new ForbiddenException(
        'Only School Administrators or authorized Educators can publish school circulars.',
      );
    }

    if (!dto.title?.trim() || !dto.body?.trim()) {
      throw new BadRequestException('Circular title and body are required.');
    }

    const targetAudience =
      dto.targetAudience || CircularTargetAudience.ALL_PARENTS_AND_STUDENTS;
    const channels =
      Array.isArray(dto.channels) && dto.channels.length > 0
        ? dto.channels
        : ['IN_APP', 'PUSH', 'EMAIL', 'WHATSAPP_SMS', 'PRINTABLE'];

    const referenceNo = this.generateCircularRef(caller.schoolCode);

    // 1. Gather in-app recipient userIds (Parents, Students, Staff)
    const inAppUserIds = new Set<string>();
    const emailAddresses = new Map<string, string>(); // email -> recipientName
    const smsWhatsappQueue: Array<{
      guardianName: string;
      studentName: string;
      phone: string;
      whatsappUrl: string;
      smsText: string;
    }> = [];

    const includeParents =
      targetAudience === CircularTargetAudience.ALL_PARENTS_AND_STUDENTS ||
      targetAudience === CircularTargetAudience.PARENTS_ONLY ||
      targetAudience === CircularTargetAudience.SPECIFIC_CLASSES;

    const includeStudents =
      targetAudience === CircularTargetAudience.ALL_PARENTS_AND_STUDENTS ||
      targetAudience === CircularTargetAudience.STUDENTS_ONLY ||
      targetAudience === CircularTargetAudience.SPECIFIC_CLASSES;

    const includeStaff =
      targetAudience === CircularTargetAudience.STAFF_ONLY;

    const classFilter =
      targetAudience === CircularTargetAudience.SPECIFIC_CLASSES &&
      Array.isArray(dto.targetClassIds) &&
      dto.targetClassIds.length > 0
        ? { classId: { in: dto.targetClassIds } }
        : {};

    // Query student profiles for both student users and offline guardian contacts
    if (includeParents || includeStudents) {
      const studentProfiles = await this.prisma.studentProfile.findMany({
        where: {
          schoolId: caller.schoolId,
          ...classFilter,
        },
        include: {
          user: { select: { id: true, fullName: true, email: true } },
        },
        take: 400,
      });

      const studentIdSet = new Set(studentProfiles.map((sp) => sp.userId));

      if (includeStudents) {
        for (const sp of studentProfiles) {
          inAppUserIds.add(sp.userId);
          if (sp.user.email) {
            emailAddresses.set(
              sp.user.email.toLowerCase(),
              sp.user.fullName || 'Student',
            );
          }
        }
      }

      if (includeParents) {
        // Registered ParentChildLinks
        const parentLinks = await this.prisma.parentChildLink.findMany({
          where: {
            schoolId: caller.schoolId,
            ...(studentIdSet.size > 0
              ? { studentId: { in: Array.from(studentIdSet) } }
              : {}),
          },
          include: {
            parent: { select: { id: true, fullName: true, email: true } },
          },
        });

        for (const pl of parentLinks) {
          inAppUserIds.add(pl.parentId);
          if (pl.parent.email) {
            emailAddresses.set(
              pl.parent.email.toLowerCase(),
              pl.parent.fullName || 'Parent / Guardian',
            );
          }
        }

        // Offline / Non-Tech-Savvy Guardians from StudentProfile
        const shortText = `[${caller.schoolName} Circular ${referenceNo}] ${dto.title.trim()}: ${dto.body.trim().slice(0, 260)}`;
        const seenPhones = new Set<string>();

        for (const sp of studentProfiles) {
          if (sp.guardianEmail?.trim()) {
            const gEmail = sp.guardianEmail.trim().toLowerCase();
            if (!emailAddresses.has(gEmail)) {
              emailAddresses.set(
                gEmail,
                sp.guardianName || `Parent of ${sp.user.fullName}`,
              );
            }
          }
          if (sp.guardianPhone?.trim()) {
            const cleanDigits = sp.guardianPhone.replace(/\D/g, '');
            if (cleanDigits.length >= 7 && !seenPhones.has(cleanDigits)) {
              seenPhones.add(cleanDigits);
              const intlPhone = cleanDigits.startsWith('0')
                ? `234${cleanDigits.slice(1)}`
                : cleanDigits;
              smsWhatsappQueue.push({
                guardianName:
                  sp.guardianName || `Guardian of ${sp.user.fullName}`,
                studentName: sp.user.fullName || 'Student',
                phone: sp.guardianPhone.trim(),
                whatsappUrl: `https://wa.me/${intlPhone}?text=${encodeURIComponent(shortText)}`,
                smsText: shortText,
              });
            }
          }
        }
      }
    }

    if (includeStaff) {
      const staffMembers = await this.prisma.membership.findMany({
        where: {
          schoolId: caller.schoolId,
          role: { in: [UserRole.TEACHER, UserRole.SCHOOL_FINANCE, UserRole.SCHOOL_ADMIN] },
          status: MembershipStatus.ACTIVE,
        },
        include: {
          user: { select: { id: true, fullName: true, email: true } },
        },
        take: 200,
      });
      for (const sm of staffMembers) {
        inAppUserIds.add(sm.userId);
        if (sm.user.email) {
          emailAddresses.set(
            sm.user.email.toLowerCase(),
            sm.user.fullName || 'Staff Member',
          );
        }
      }
    }

    const totalRecipients = Math.max(
      inAppUserIds.size,
      emailAddresses.size,
      smsWhatsappQueue.length,
    );

    const circular = await this.prisma.schoolCircular.create({
      data: {
        schoolId: caller.schoolId,
        authorId: userId,
        referenceNo,
        title: dto.title.trim(),
        body: dto.body.trim(),
        category: dto.category?.trim() || 'GENERAL',
        priority: dto.priority || BroadcastPriority.NORMAL,
        targetAudience,
        targetClassIds: Array.isArray(dto.targetClassIds) ? dto.targetClassIds : [],
        channels,
        recipientCount: totalRecipients,
        emailSentCount: channels.includes('EMAIL') ? emailAddresses.size : 0,
        smsWhatsappQueueJson: smsWhatsappQueue.slice(0, 150) as any,
        isPinned: Boolean(dto.isPinned),
      },
      include: {
        school: {
          select: {
            id: true,
            name: true,
            schoolCode: true,
            logoUrl: true,
            address: true,
            contactEmail: true,
            contactPhone: true,
          },
        },
        author: { select: { id: true, fullName: true, role: true, avatarUrl: true } },
      },
    });

    // Dispatch In-App & Push
    const useInApp = channels.includes('IN_APP');
    const usePush = channels.includes('PUSH');
    if (useInApp || usePush) {
      for (const uid of inAppUserIds) {
        void this.notifications.dispatchNotification({
          userId: uid,
          schoolId: caller.schoolId,
          title: `📢 ${caller.schoolName}: ${circular.title}`,
          body: circular.body.slice(0, 180),
          category: 'SCHOOL',
          deepLink: '/parent',
          channels: { inApp: useInApp, push: usePush, email: false },
        });
      }
    }

    // Dispatch Branded HTML Emails (includes offline parents with guardianEmail!)
    if (channels.includes('EMAIL')) {
      for (const [emailAddr, recipientName] of Array.from(emailAddresses.entries()).slice(0, 120)) {
        const html = this.emailProvider.buildBrandedEmailHtml({
          recipientName,
          title: circular.title,
          category: `${caller.schoolName?.toUpperCase()} • OFFICIAL CIRCULAR (${referenceNo})`,
          body: circular.body,
        });
        void this.emailProvider
          .sendEmail({
            to: emailAddr,
            subject: `📢 [${caller.schoolName}] ${circular.title} (${referenceNo})`,
            html,
          })
          .catch(() => undefined);
      }
    }

    void this.auditLog.record({
      schoolId: caller.schoolId,
      userId,
      actorRole: String(caller.role),
      action: 'SCHOOL_PUBLISH_CIRCULAR',
      entityType: 'SchoolCircular',
      entityId: circular.id,
      metadata: {
        referenceNo,
        title: circular.title,
        targetAudience,
        channels,
        recipientCount: totalRecipients,
      },
    });

    return {
      success: true,
      circular,
      smsWhatsappQueue: smsWhatsappQueue.slice(0, 100),
      message: `Circular ${referenceNo} dispatched across ${channels.length} channel(s) to ${totalRecipients} recipient(s).`,
    };
  }

  async deleteSchoolCircular(userId: string, circularId: string) {
    const caller = await this.resolveCaller(userId);
    const existing = await this.prisma.schoolCircular.findUnique({
      where: { id: circularId },
    });
    if (!existing) throw new NotFoundException('Circular not found');

    if (
      caller.role !== UserRole.SUPER_ADMIN &&
      existing.schoolId !== caller.schoolId
    ) {
      throw new ForbiddenException('Cannot delete another institution circular');
    }

    await this.prisma.schoolCircular.delete({ where: { id: circularId } });
    return { success: true, message: 'Circular deleted.' };
  }

  // =========================================================================
  // INDEPENDENT-ONLY SCHOOL ADS (Strictly excluded from Institutional Tenants)
  // =========================================================================
  async getIndependentSchoolAdsFeed(userId: string) {
    const caller = await this.resolveCaller(userId);

    // STRICT GUARDRAIL: Institutional users (students/staff/admins enrolled in a school)
    // must NEVER be served competitor school ads on their campus portal.
    if (!caller.isIndependent && caller.role !== UserRole.SUPER_ADMIN) {
      return {
        success: true,
        isEligibleForAds: false,
        data: [],
      };
    }

    const now = new Date();
    const ads = await this.prisma.schoolAdCampaign.findMany({
      where: {
        status: SchoolAdStatus.ACTIVE,
        school: { isActive: true },
        OR: [{ endsAt: null }, { endsAt: { gt: now } }],
      },
      include: {
        school: {
          select: {
            id: true,
            name: true,
            schoolCode: true,
            institutionType: true,
            logoUrl: true,
            bannerUrl: true,
            tagline: true,
            stateOrRegion: true,
            address: true,
            admissionsOpen: true,
            admissionsSessionLabel: true,
            tuitionRangeLabel: true,
            ratingScore: true,
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }],
      take: 12,
    });

    if (ads.length > 0) {
      void this.prisma.schoolAdCampaign
        .updateMany({
          where: { id: { in: ads.map((a) => a.id) } },
          data: { impressionsCount: { increment: 1 } },
        })
        .catch(() => undefined);
    }

    return {
      success: true,
      isEligibleForAds: true,
      data: ads,
    };
  }

  async trackSchoolAdClick(userId: string, adId: string) {
    await this.resolveCaller(userId);
    const updated = await this.prisma.schoolAdCampaign.update({
      where: { id: adId },
      data: { clicksCount: { increment: 1 } },
      select: { id: true, schoolId: true, clicksCount: true, ctaUrlOrAction: true },
    });
    return { success: true, ...updated };
  }

  async listMySchoolAds(userId: string) {
    const caller = await this.resolveCaller(userId);
    if (!caller.schoolId) {
      throw new ForbiddenException('Institution context required');
    }

    const ads = await this.prisma.schoolAdCampaign.findMany({
      where: { schoolId: caller.schoolId },
      orderBy: { createdAt: 'desc' },
    });

    return {
      success: true,
      ads,
    };
  }

  async createSchoolAd(
    userId: string,
    dto: {
      headline: string;
      subheadline?: string;
      description: string;
      bannerImageUrl?: string;
      bannerImageBase64?: string;
      ctaLabel?: string;
      ctaUrlOrAction?: string;
      targetStates?: string[];
      highlightTags?: string[];
      endsAt?: string;
    },
  ) {
    const caller = await this.resolveCaller(userId);
    if (
      !caller.schoolId ||
      (caller.role !== UserRole.SCHOOL_ADMIN &&
        caller.role !== UserRole.SUPER_ADMIN)
    ) {
      throw new ForbiddenException(
        'Only School Administrators can create school ad campaigns.',
      );
    }

    if (!dto.headline?.trim() || !dto.description?.trim()) {
      throw new BadRequestException('Ad headline and description are required.');
    }

    const resolvedBannerUrl = await this.resolveBannerImage(
      dto.bannerImageBase64,
      dto.bannerImageUrl,
    );

    const ad = await this.prisma.schoolAdCampaign.create({
      data: {
        schoolId: caller.schoolId,
        createdById: userId,
        headline: dto.headline.trim(),
        subheadline: dto.subheadline?.trim() || null,
        description: dto.description.trim(),
        bannerImageUrl: resolvedBannerUrl,
        ctaLabel: dto.ctaLabel?.trim() || 'Explore & Apply',
        ctaUrlOrAction: dto.ctaUrlOrAction?.trim() || null,
        targetStates: Array.isArray(dto.targetStates) ? dto.targetStates : [],
        highlightTags: Array.isArray(dto.highlightTags) ? dto.highlightTags : [],
        status: SchoolAdStatus.ACTIVE,
        endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
      },
    });

    void this.auditLog.record({
      schoolId: caller.schoolId,
      userId,
      actorRole: String(caller.role),
      action: 'SCHOOL_ADMIN_CREATE_AD_CAMPAIGN',
      entityType: 'SchoolAdCampaign',
      entityId: ad.id,
      metadata: { headline: ad.headline },
    });

    return {
      success: true,
      ad,
      message: 'Ad campaign published to Independent Learner portals.',
    };
  }

  async generateSchoolAdBannerWithAi(
    userId: string,
    dto: {
      headline?: string;
      subheadline?: string;
      description?: string;
      prompt?: string;
    },
  ) {
    const caller = await this.resolveCaller(userId);
    if (
      !caller.schoolId ||
      (caller.role !== UserRole.SCHOOL_ADMIN &&
        caller.role !== UserRole.SUPER_ADMIN)
    ) {
      throw new ForbiddenException(
        'Only School Administrators can generate school ad banners.',
      );
    }

    const school = await this.prisma.school.findUnique({
      where: { id: caller.schoolId },
      select: {
        name: true,
        institutionType: true,
        tagline: true,
        bannerUrl: true,
      },
    });

    const rawText = [
      dto.prompt?.trim(),
      dto.headline?.trim(),
      dto.subheadline?.trim(),
      dto.description?.trim(),
      school?.name,
      school?.tagline,
    ]
      .filter(Boolean)
      .join(' — ');

    if (!rawText) {
      throw new BadRequestException(
        'Please enter a headline or description first so AI can generate a matching banner.',
      );
    }

    const instLabel =
      school?.institutionType === 'UNIVERSITY' ||
      school?.institutionType === 'POLYTECHNIC'
        ? 'modern African university campus with vibrant students in lecture hall and library'
        : 'prestigious modern African college and secondary school campus with happy students in smart uniforms and STEM laboratory';

    let visualPrompt = `High resolution editorial photography of a ${instLabel}, inspired by: ${rawText.slice(0, 220)}. Bright natural lighting, inspiring academic atmosphere, cinematic wide banner composition, photorealistic, no text watermark`;
    let suggestedHeadline = dto.headline?.trim() || `${school?.name || 'Our School'} Admissions Open!`;
    let suggestedSubheadline =
      dto.subheadline?.trim() ||
      school?.tagline ||
      'Excellence in Academics, Character & Innovation';
    let suggestedDescription =
      dto.description?.trim() ||
      `Apply now to join ${school?.name || 'our institution'} for the upcoming academic session. World-class facilities, dedicated educators, and scholarship opportunities await.`;

    // 1. If SuperAdmin-configured LLM (OpenAI / Gemini) is available, refine prompt & ad copy
    try {
      const hasAi = await this.openAi.hasConfiguredKey('DEFAULT');
      if (hasAi) {
        const rawAi = await this.openAi.chatCompletion({
          taskType: 'DEFAULT',
          temperature: 0.7,
          maxTokens: 350,
          systemPrompt:
            'You are an educational marketing creative director. Given a school name and ad text, return strictly JSON with keys: visualPrompt (vivid 35-word photography prompt for an inspiring school ad banner without text overlays), suggestedHeadline, suggestedSubheadline, suggestedDescription.',
          userPrompt: `School: ${school?.name || 'Institution'} (${school?.institutionType || 'SCHOOL'})\nInput Text: ${rawText}`,
        });
        const aiJson = this.openAi.cleanJsonOutput<{
          visualPrompt?: string;
          suggestedHeadline?: string;
          suggestedSubheadline?: string;
          suggestedDescription?: string;
        }>(rawAi, {});
        if (aiJson?.visualPrompt) visualPrompt = aiJson.visualPrompt;
        if (!dto.headline?.trim() && aiJson?.suggestedHeadline) {
          suggestedHeadline = aiJson.suggestedHeadline;
        }
        if (!dto.subheadline?.trim() && aiJson?.suggestedSubheadline) {
          suggestedSubheadline = aiJson.suggestedSubheadline;
        }
        if (!dto.description?.trim() && aiJson?.suggestedDescription) {
          suggestedDescription = aiJson.suggestedDescription;
        }
      }
    } catch {
      // Continue with deterministic prompt
    }

    // 2. Generate image from visualPrompt and persist/verify
    const seed = Math.floor(10000 + Math.random() * 89999);
    const pollinationsUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(
      visualPrompt,
    )}?width=1200&height=630&nologo=true&seed=${seed}`;

    let bannerImageUrl = pollinationsUrl;

    try {
      const imgRes = await axios.get(pollinationsUrl, {
        responseType: 'arraybuffer',
        timeout: 8500,
      });
      const buf = Buffer.from(imgRes.data);
      if (buf.byteLength > 1024) {
        try {
          const uploaded = await this.storage.uploadImageBuffer(
            buf,
            `ai_ad_banner_${randomUUID().slice(0, 10)}.jpg`,
            'community-images',
          );
          bannerImageUrl = uploaded.publicUrl;
        } catch {
          bannerImageUrl = `data:image/jpeg;base64,${buf.toString('base64')}`;
        }
      }
    } catch {
      // Fast reliable curated fallback matched to the text theme if image generator is unreachable
      const lower = rawText.toLowerCase();
      if (lower.includes('stem') || lower.includes('lab') || lower.includes('science') || lower.includes('tech')) {
        bannerImageUrl = 'https://images.unsplash.com/photo-1581092160607-ee22621dd758?auto=format&fit=crop&w=1200&q=80';
      } else if (lower.includes('scholarship') || lower.includes('graduat') || lower.includes('excellence')) {
        bannerImageUrl = 'https://images.unsplash.com/photo-1523240795612-9a054b0db644?auto=format&fit=crop&w=1200&q=80';
      } else if (lower.includes('library') || lower.includes('study') || lower.includes('exam')) {
        bannerImageUrl = 'https://images.unsplash.com/photo-1524995997946-a1c2e315a42f?auto=format&fit=crop&w=1200&q=80';
      } else {
        bannerImageUrl = 'https://images.unsplash.com/photo-1541339907198-e08756dedf3f?auto=format&fit=crop&w=1200&q=80';
      }
    }

    return {
      success: true,
      bannerImageUrl,
      visualPrompt,
      suggestedHeadline,
      suggestedSubheadline,
      suggestedDescription,
      message: 'AI promotional banner generated from your campaign text!',
    };
  }

  async updateSchoolAd(userId: string, adId: string, dto: Record<string, any>) {
    const caller = await this.resolveCaller(userId);
    const existing = await this.prisma.schoolAdCampaign.findUnique({
      where: { id: adId },
    });
    if (!existing) throw new NotFoundException('School ad campaign not found');

    if (
      caller.role !== UserRole.SUPER_ADMIN &&
      existing.schoolId !== caller.schoolId
    ) {
      throw new ForbiddenException('Cannot modify another institution ad');
    }

    let resolvedBannerUrl = dto.bannerImageUrl;
    if (dto.bannerImageBase64) {
      resolvedBannerUrl = await this.resolveBannerImage(
        dto.bannerImageBase64,
        dto.bannerImageUrl,
      );
    }

    const updated = await this.prisma.schoolAdCampaign.update({
      where: { id: adId },
      data: {
        ...(dto.headline !== undefined ? { headline: String(dto.headline).trim() } : {}),
        ...(dto.subheadline !== undefined ? { subheadline: dto.subheadline } : {}),
        ...(dto.description !== undefined
          ? { description: String(dto.description).trim() }
          : {}),
        ...(resolvedBannerUrl !== undefined
          ? { bannerImageUrl: resolvedBannerUrl }
          : {}),
        ...(dto.ctaLabel !== undefined ? { ctaLabel: dto.ctaLabel } : {}),
        ...(dto.highlightTags !== undefined
          ? { highlightTags: dto.highlightTags }
          : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
      },
    });

    return { success: true, ad: updated };
  }

  async deleteSchoolAd(userId: string, adId: string) {
    const caller = await this.resolveCaller(userId);
    const existing = await this.prisma.schoolAdCampaign.findUnique({
      where: { id: adId },
    });
    if (!existing) throw new NotFoundException('School ad campaign not found');

    if (
      caller.role !== UserRole.SUPER_ADMIN &&
      existing.schoolId !== caller.schoolId
    ) {
      throw new ForbiddenException('Cannot delete another institution ad');
    }

    await this.prisma.schoolAdCampaign.delete({ where: { id: adId } });
    return { success: true, message: 'Ad campaign removed.' };
  }
}
