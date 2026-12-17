import { ForbiddenException, Injectable } from '@nestjs/common';
import {
  InstitutionType,
  SchoolModule,
  SchoolSubscriptionStatus,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service.js';

export type SchoolModuleCategory =
  | 'SHARED'
  | 'TERTIARY_ONLY'
  | 'NON_TERTIARY_ONLY';

export interface SchoolModuleMeta {
  key: SchoolModule;
  label: string;
  description: string;
  category: SchoolModuleCategory;
}

export type IndependentFeatureKey =
  | 'AI_STUDY_TOOLS'
  | 'STUDY_PLANNER'
  | 'PQ_PREDICTOR'
  | 'VISION_OCR'
  | 'STUDY_COMMUNITIES'
  | 'ELIBRARY_MARKETPLACE'
  | 'GAMES_ARCADE'
  | 'INTER_SCHOOL_OLYMPIADS';

export interface IndependentFeatureMeta {
  key: IndependentFeatureKey;
  label: string;
  description: string;
}

export const INDEPENDENT_FEATURE_CATALOG: IndependentFeatureMeta[] = [
  {
    key: 'AI_STUDY_TOOLS',
    label: 'AI Tutor & Note Summarizer',
    description: 'AI study chat assistant, note summarization, flashcards, and explanations.',
  },
  {
    key: 'STUDY_PLANNER',
    label: 'AI Study Planner & Reminders',
    description: 'Automated daily study schedules, exam countdowns, and focus tracker.',
  },
  {
    key: 'PQ_PREDICTOR',
    label: 'AI Quizzes & PQ Predictor',
    description: 'Past question topic probability analyzer and Bloom’s taxonomy quiz builder.',
  },
  {
    key: 'VISION_OCR',
    label: 'Scanned PDF Vision OCR',
    description: 'Optical text extraction for scanned handouts and handwritten study notes.',
  },
  {
    key: 'STUDY_COMMUNITIES',
    label: 'National Study Lounges & DMs',
    description: 'Cross-school lounges, peer discovery, and 1v1 academic study chats.',
  },
  {
    key: 'ELIBRARY_MARKETPLACE',
    label: 'Public E-Library & Bookstore',
    description: 'DRM-protected digital textbooks, open-access books, and offline shelves.',
  },
  {
    key: 'GAMES_ARCADE',
    label: 'Educational Games Arcade',
    description: '1v1 Quiz Battles, Concept Scramble, Speed Math, and Scholar Ladder.',
  },
  {
    key: 'INTER_SCHOOL_OLYMPIADS',
    label: 'Open National Olympiads',
    description: 'Eligible national open academic competitions and live spectator streams.',
  },
];

export const ALL_INDEPENDENT_FEATURE_KEYS: IndependentFeatureKey[] =
  INDEPENDENT_FEATURE_CATALOG.map((item) => item.key);

export const SCHOOL_MODULE_CATALOG: SchoolModuleMeta[] = [
  // Shared Modules (Tertiary + Non-Tertiary)
  {
    key: SchoolModule.CLASS_NOTES,
    label: 'Class & Lecture Notes',
    description: 'Course/subject notes, syllabus outlines, and study handouts.',
    category: 'SHARED',
  },
  {
    key: SchoolModule.ATTENDANCE,
    label: 'Smart Attendance',
    description: 'Daily roll call, attendance analytics, and clearance thresholds.',
    category: 'SHARED',
  },
  {
    key: SchoolModule.CBT_ASSESSMENTS,
    label: 'CBT Assessments & Quizzes',
    description: 'Timed online quizzes, anti-tab-switch tests, and objective exams.',
    category: 'SHARED',
  },
  {
    key: SchoolModule.EXAM_PAPER_GENERATOR,
    label: 'AI Exam Paper Generator',
    description: 'Teachers turn their notes into printable exam/test papers (objectives + theory); admins review and approve.',
    category: 'SHARED',
  },
  {
    key: SchoolModule.AUTO_GRADING_REPORT_CARDS,
    label: 'Grading & Result Broadsheets',
    description: 'Weighted CA/exam grading, GPA/average engine, and official transcripts.',
    category: 'SHARED',
  },
  {
    key: SchoolModule.FEE_COLLECTION,
    label: 'School Finance & Fee Collection',
    description: 'Invoicing, Paystack fee checkouts, receipt verification, and reconciliation.',
    category: 'SHARED',
  },
  {
    key: SchoolModule.STUDY_COMMUNITIES,
    label: 'Communities & Study Chats',
    description: 'Verified campus forums, channels, and moderated academic group chats.',
    category: 'SHARED',
  },
  {
    key: SchoolModule.ELIBRARY_MARKETPLACE,
    label: 'E-Library & Bookstore',
    description: 'Institutional textbook shelves, DRM reading, and digital library.',
    category: 'SHARED',
  },
  {
    key: SchoolModule.AI_STUDY_TOOLS,
    label: 'AI Tutor, Summarizer & PQ Predictor',
    description: 'AI study assistant, note summarization, flashcards, and exam predictions.',
    category: 'SHARED',
  },
  {
    key: SchoolModule.GAMES_ARCADE,
    label: 'Educational Games Arcade',
    description: 'Live Quiz Battles, Concept Scramble, Speed Math, and Scholar Ladder.',
    category: 'SHARED',
  },
  {
    key: SchoolModule.INTER_SCHOOL_OLYMPIADS,
    label: 'Inter-School Olympiads',
    description: 'Inter-institutional competitions, squad nominations, and live spectator streams.',
    category: 'SHARED',
  },
  {
    key: SchoolModule.INSTITUTION_VACANCIES,
    label: 'Institution Vacancies Board',
    description: 'School-admin published staff, teaching, internship, and campus job vacancies.',
    category: 'SHARED',
  },

  // Tertiary-Only Modules (Universities & Polytechnics)
  {
    key: SchoolModule.SUG_GOVERNANCE,
    label: 'SUG & Student Union Hub',
    description: 'Student union elections, leadership directory, welfare tickets, and broadcasts.',
    category: 'TERTIARY_ONLY',
  },
  {
    key: SchoolModule.COURSE_REP_PORTAL,
    label: 'Course Rep & Attendance Slips',
    description: 'Course representative delegations, class broadcasts, and departmental PQs.',
    category: 'TERTIARY_ONLY',
  },
  {
    key: SchoolModule.LECTURER_ROYALTIES,
    label: 'Lecturer Royalties & Payouts',
    description: 'Paid course handout publishing with automated NUBAN Paystack splits.',
    category: 'TERTIARY_ONLY',
  },

  // Non-Tertiary-Only Modules (Secondary & Other Schools)
  {
    key: SchoolModule.PROMOTIONS_ENGINE,
    label: 'Class Promotions & Rollover',
    description: 'Session-end class promotion reviews, batch advancement, and alumni rollover.',
    category: 'NON_TERTIARY_ONLY',
  },
  {
    key: SchoolModule.PARENT_TERMINAL_REPORTS,
    label: 'Terminal Report Cards',
    description: 'Cumulative 1st/2nd/3rd term report cards with teacher/principal remarks.',
    category: 'NON_TERTIARY_ONLY',
  },
];

/**
 * Student features that don't need the school to do anything (chats, e-library, games, AI tools,
 * olympiads). The super admin picks, per feature, who can unlock it for a school user:
 *  - school_or_personal: the school's plan can include it as a bonus for its students; if it
 *    doesn't, the user can still unlock it with their own plan / credits.
 *  - personal_only: school plans never cover it; every user unlocks it with their own plan / credits.
 */
export const PERSONAL_COVERAGE_FEATURES = [
  'AI_STUDY_TOOLS',
  'STUDY_COMMUNITIES',
  'ELIBRARY_MARKETPLACE',
  'GAMES_ARCADE',
  'INTER_SCHOOL_OLYMPIADS',
] as const;
export type PersonalCoverageFeature = (typeof PERSONAL_COVERAGE_FEATURES)[number];
export const PERSONAL_COVERAGE_MODES = ['school_or_personal', 'personal_only'] as const;
export type PersonalCoverageMode = (typeof PERSONAL_COVERAGE_MODES)[number];
export type PersonalCoverageConfig = Record<PersonalCoverageFeature, PersonalCoverageMode>;

export const DEFAULT_PERSONAL_COVERAGE: PersonalCoverageConfig = {
  AI_STUDY_TOOLS: 'school_or_personal',
  STUDY_COMMUNITIES: 'school_or_personal',
  ELIBRARY_MARKETPLACE: 'school_or_personal',
  GAMES_ARCADE: 'school_or_personal',
  INTER_SCHOOL_OLYMPIADS: 'school_or_personal',
};

export function normalizePersonalCoverage(raw: unknown): PersonalCoverageConfig {
  const out = { ...DEFAULT_PERSONAL_COVERAGE };
  if (raw && typeof raw === 'object') {
    for (const f of PERSONAL_COVERAGE_FEATURES) {
      const v = (raw as any)[f];
      if ((PERSONAL_COVERAGE_MODES as readonly string[]).includes(v)) out[f] = v;
    }
  }
  return out;
}

export const isPersonalCoverageFeature = (m: string): m is PersonalCoverageFeature =>
  (PERSONAL_COVERAGE_FEATURES as readonly string[]).includes(m);

/** True when the school's plan unlocks this module for its users (respects "personal only"). */
export function schoolPlanCovers(
  snap: Pick<SchoolEntitlementSnapshot, 'billingEnforced' | 'enabledModules' | 'personalCoverage'> | null | undefined,
  module: string,
): boolean {
  if (!snap) return false;
  if (isPersonalCoverageFeature(module) && snap.personalCoverage?.[module] === 'personal_only') return false;
  return !snap.billingEnforced || (snap.enabledModules as string[]).includes(module);
}

/** True when the user's own plan (free plan included) unlocks this module. */
export function personalPlanCovers(
  ind: Pick<IndependentEntitlementSnapshot, 'billingEnforced' | 'enabledModules'> | null | undefined,
  module: string,
): boolean {
  if (!(ALL_INDEPENDENT_FEATURE_KEYS as string[]).includes(module)) return false;
  return !ind || !ind.billingEnforced || (ind.enabledModules as string[]).includes(module);
}

/**
 * Who unlocks a module for a school user: their school's plan, or (for personal features) their
 * own plan. 'none' means locked.
 */
export function schoolUserModuleAccess(
  snap: SchoolEntitlementSnapshot,
  ind: IndependentEntitlementSnapshot | null | undefined,
  module: string,
): 'school' | 'personal' | 'none' {
  if (schoolPlanCovers(snap, module)) return 'school';
  if (isPersonalCoverageFeature(module) && personalPlanCovers(ind, module)) return 'personal';
  return 'none';
}

export interface BillingEnforcementFlags {
  enforceInstitutionSubscriptions: boolean;
  enforceIndependentSubscriptions: boolean;
  personalCoverage: PersonalCoverageConfig;
  fetchedAt: number;
}

export interface UserSuspensionStatus {
  isSuspended: boolean;
  suspensionReason: string | null;
  role: string;
  schoolId: string | null;
  fetchedAt: number;
}

export interface SchoolEntitlementSnapshot {
  schoolId: string;
  schoolName: string;
  institutionType: InstitutionType;
  isTertiary: boolean;
  isSuspended: boolean;
  suspensionReason: string | null;
  suspendedAt: Date | null;
  subscriptionStatus: SchoolSubscriptionStatus;
  billingCycle: string;
  isPlanExpired: boolean;
  isFreeTier: boolean;
  billingEnforced: boolean;
  launchFreeMode: boolean;
  tierId: string | null;
  tierCode: string | null;
  tierName: string;
  maxSeats: number;
  subscriptionStart: Date | null;
  subscriptionEnd: Date | null;
  customFreeModules: SchoolModule[];
  customFreeModulesExpiresAt: Date | null;
  enabledModules: SchoolModule[];
  lockedModules: SchoolModule[];
  /** Super-admin rule per personal feature (school plan can cover it, or personal plans only). */
  personalCoverage: PersonalCoverageConfig;
  fetchedAt: number;
}

export interface IndependentEntitlementSnapshot {
  userId: string;
  planCode: string;
  planName: string;
  isFreeTier: boolean;
  billingCycle: string | null;
  subscriptionStart: Date | null;
  subscriptionEnd: Date | null;
  isPlanExpired: boolean;
  billingEnforced: boolean;
  launchFreeMode: boolean;
  customFreeFeatures: string[];
  customFreeFeaturesExpiresAt: Date | null;
  enabledModules: string[];
  lockedModules: string[];
  dailyLimits: {
    noteUpload: number;
    studyPlan: number;
    quizGenerate: number;
    pqGenerate: number;
    aiTutor: number;
  };
  fetchedAt: number;
}

export interface SuperAdminActiveStatus {
  isActive: boolean;
  permissionTier: string;
  user: {
    id: string;
    email: string;
    fullName: string | null;
    role: string;
    isSuperAdminActive: boolean;
    superAdminPermissionTier: string | null;
    lastLoginAt: Date | null;
    createdAt: Date;
  } | null;
  fetchedAt: number;
}

@Injectable()
export class SchoolEntitlementsService {
  private readonly schoolCache = new Map<string, SchoolEntitlementSnapshot>();
  private readonly independentCache = new Map<
    string,
    IndependentEntitlementSnapshot
  >();
  private readonly userSuspensionCache = new Map<string, UserSuspensionStatus>();
  private readonly superAdminCache = new Map<string, SuperAdminActiveStatus>();
  private enforcementCache: BillingEnforcementFlags | null = null;
  // The plan catalog is identical for every user; plan edits call invalidateAll().
  private planCatalogCache: {
    plans: Awaited<ReturnType<PrismaService['subscriptionPlan']['findMany']>>;
    fetchedAt: number;
  } | null = null;

  private static readonly SNAPSHOT_TTL_MS = 60_000; // cleared by invalidateSchool/invalidateUser on plan changes
  private static readonly SUSPENSION_TTL_MS = 30_000;
  private static readonly SUPERADMIN_TTL_MS = 30_000;

  constructor(private readonly prisma: PrismaService) {}

  invalidateSchool(schoolId: string) {
    if (schoolId) {
      this.schoolCache.delete(schoolId);
    }
  }

  invalidateUser(userId: string) {
    if (userId) {
      this.userSuspensionCache.delete(userId);
      this.independentCache.delete(userId);
    }
  }

  invalidateAll() {
    this.schoolCache.clear();
    this.independentCache.clear();
    this.userSuspensionCache.clear();
    this.superAdminCache.clear();
    this.enforcementCache = null;
    this.planCatalogCache = null;
  }

  private async getPlanCatalog() {
    const cached = this.planCatalogCache;
    if (
      cached &&
      Date.now() - cached.fetchedAt < SchoolEntitlementsService.SNAPSHOT_TTL_MS
    ) {
      return cached.plans;
    }
    const plans = await this.prisma.subscriptionPlan.findMany({
      orderBy: { price: 'asc' },
    });
    this.planCatalogCache = { plans, fetchedAt: Date.now() };
    return plans;
  }

  invalidateSuperAdmin(userId: string) {
    if (userId) {
      this.superAdminCache.delete(userId);
    }
  }

  async getBillingEnforcementFlags(): Promise<BillingEnforcementFlags> {
    const now = Date.now();
    if (
      this.enforcementCache &&
      now - this.enforcementCache.fetchedAt <
        SchoolEntitlementsService.SNAPSHOT_TTL_MS
    ) {
      return this.enforcementCache;
    }

    const cfg = await this.prisma.platformConfig.findUnique({
      where: { key: 'GLOBAL' },
      select: {
        enforceInstitutionSubscriptions: true,
        enforceIndependentSubscriptions: true,
        personalFeatureCoverageJson: true,
      },
    });

    const flags: BillingEnforcementFlags = {
      enforceInstitutionSubscriptions: Boolean(
        cfg?.enforceInstitutionSubscriptions,
      ),
      enforceIndependentSubscriptions: Boolean(
        cfg?.enforceIndependentSubscriptions,
      ),
      personalCoverage: normalizePersonalCoverage(cfg?.personalFeatureCoverageJson),
      fetchedAt: now,
    };

    this.enforcementCache = flags;
    return flags;
  }

  async getUserSuspensionStatus(userId: string): Promise<UserSuspensionStatus> {
    if (!userId) {
      return {
        isSuspended: false,
        suspensionReason: null,
        role: 'STUDENT',
        schoolId: null,
        fetchedAt: Date.now(),
      };
    }

    const cached = this.userSuspensionCache.get(userId);
    if (
      cached &&
      Date.now() - cached.fetchedAt <
        SchoolEntitlementsService.SUSPENSION_TTL_MS
    ) {
      return cached;
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        schoolId: true,
        isSuspended: true,
        suspensionReason: true,
        memberships: {
          orderBy: { isDefault: 'desc' },
          take: 1,
          select: { status: true, schoolId: true },
        },
      },
    });

    const role = String(user?.role || 'STUDENT').toUpperCase();
    const schoolId = user?.memberships?.[0]?.schoolId || user?.schoolId || null;
    const isSuspended = Boolean(
      user &&
        role !== 'SUPER_ADMIN' &&
        (user.isSuspended || user.memberships?.[0]?.status === 'SUSPENDED'),
    );

    const status: UserSuspensionStatus = {
      isSuspended,
      suspensionReason: user?.suspensionReason || null,
      role,
      schoolId,
      fetchedAt: Date.now(),
    };

    if (this.userSuspensionCache.size > 20_000) this.userSuspensionCache.clear();

    this.userSuspensionCache.set(userId, status);
    return status;
  }

  /**
   * The school's seat limits: its plan, or (no plan assigned) the default free tier for its
   * category, so an unassigned school isn't unlimited once subscriptions are enforced.
   * null = no limit configured at all.
   */
  async getSeatLimits(schoolId: string): Promise<{ planName: string | null; students: number | null; staff: number | null }> {
    const school = await this.prisma.school.findUnique({
      where: { id: schoolId },
      select: {
        maxSeats: true,
        institutionType: true,
        tier: { select: { name: true, maxStudentSeats: true, maxStaffSeats: true } },
      },
    });
    if (!school) return { planName: null, students: null, staff: null };
    if (school.tier) {
      return {
        planName: school.tier.name,
        // The plan's number. school.maxSeats is an old per-school copy (DB default 200) that can go stale.
        students: school.tier.maxStudentSeats,
        staff: school.tier.maxStaffSeats,
      };
    }
    const isTertiary =
      school.institutionType === InstitutionType.UNIVERSITY || school.institutionType === InstitutionType.POLYTECHNIC;
    const free = await this.prisma.schoolSubscriptionTier.findFirst({
      where: { isDefaultFree: true, isActive: true, institutionCategory: { in: [isTertiary ? 'TERTIARY' : 'NON_TERTIARY', 'ALL'] } },
      orderBy: { createdAt: 'asc' },
      select: { name: true, maxStudentSeats: true, maxStaffSeats: true },
    });
    if (!free) return { planName: null, students: null, staff: null };
    return { planName: free.name, students: free.maxStudentSeats, staff: free.maxStaffSeats };
  }

  async getSchoolEntitlementSnapshot(
    schoolId: string,
  ): Promise<SchoolEntitlementSnapshot | null> {
    if (!schoolId) return null;

    const cached = this.schoolCache.get(schoolId);
    if (
      cached &&
      Date.now() - cached.fetchedAt < SchoolEntitlementsService.SNAPSHOT_TTL_MS
    ) {
      return cached;
    }

    const [school, enforcement] = await Promise.all([
      this.prisma.school.findUnique({
        where: { id: schoolId },
        include: { tier: true },
      }),
      this.getBillingEnforcementFlags(),
    ]);

    if (!school) return null;

    const isTertiary =
      school.institutionType === InstitutionType.UNIVERSITY ||
      school.institutionType === InstitutionType.POLYTECHNIC;

    const isSuspended =
      !school.isActive ||
      school.subscriptionStatus === SchoolSubscriptionStatus.SUSPENDED;

    const now = Date.now();
    const billingEnforced = enforcement.enforceInstitutionSubscriptions;

    const rawPlanExpired = Boolean(
      (school.subscriptionEnd &&
        new Date(school.subscriptionEnd).getTime() < now) ||
        (school.tier && !school.tier.isActive) ||
        school.subscriptionStatus === SchoolSubscriptionStatus.EXPIRED ||
        school.subscriptionStatus === SchoolSubscriptionStatus.CANCELLED,
    );

    let resolvedTierName = school.tier?.name || 'Free Starter';
    let resolvedTierCode = school.tier?.code || null;
    let isFreeTier =
      !school.tier ||
      Boolean(school.tier.isDefaultFree) ||
      school.billingCycle === 'free';

    const customModulesActive =
      school.customFreeModules.length > 0 &&
      (!school.customFreeModulesExpiresAt ||
        new Date(school.customFreeModulesExpiresAt).getTime() > now);

    const activeCustomModules = customModulesActive
      ? school.customFreeModules
      : [];

    const applicableModules = SCHOOL_MODULE_CATALOG.filter(
      (m) =>
        m.category === 'SHARED' ||
        (isTertiary
          ? m.category === 'TERTIARY_ONLY'
          : m.category === 'NON_TERTIARY_ONLY'),
    ).map((m) => m.key);

    let enabledModules: SchoolModule[];
    let lockedModules: SchoolModule[];
    let isPlanExpired = rawPlanExpired;

    if (!billingEnforced) {
      // Launch Free Mode: everything unlocked free while keeping configured tier metadata visible
      isPlanExpired = false;
      enabledModules = applicableModules;
      lockedModules = [];
    } else {
      let baseModules: SchoolModule[] = [];

      if (
        !rawPlanExpired &&
        school.tier &&
        school.tier.enabledModules.length > 0
      ) {
        baseModules = [...school.tier.enabledModules];
      } else if (!rawPlanExpired && school.tier && school.enabledModules.length > 0) {
        // The school's own copy only counts when a plan is assigned. Schools with no plan
        // always follow the live Default Free plan (an old copy saved at creation is ignored).
        baseModules = [...school.enabledModules];
      } else {
        const freeTier = await this.prisma.schoolSubscriptionTier.findFirst({
          where: {
            isDefaultFree: true,
            isActive: true,
            institutionCategory: {
              in: [isTertiary ? 'TERTIARY' : 'NON_TERTIARY', 'ALL'],
            },
          },
          orderBy: { createdAt: 'asc' },
        });

        if (freeTier) {
          baseModules = [...freeTier.enabledModules];
          if (rawPlanExpired) {
            resolvedTierName = `${freeTier.name} (Plan Expired)`;
            resolvedTierCode = freeTier.code;
          } else if (!school.tier) {
            // No plan assigned: the school is on the default free plan, so show its real name.
            resolvedTierName = freeTier.name;
            resolvedTierCode = freeTier.code;
          }
        } else {
          baseModules = isTertiary
            ? [
                SchoolModule.CLASS_NOTES,
                SchoolModule.ATTENDANCE,
                SchoolModule.COURSE_REP_PORTAL,
              ]
            : [
                SchoolModule.CLASS_NOTES,
                SchoolModule.ATTENDANCE,
                SchoolModule.AUTO_GRADING_REPORT_CARDS,
              ];
        }
        isFreeTier = true;
      }

      const enabledSet = new Set<SchoolModule>([
        ...baseModules,
        ...activeCustomModules,
      ]);

      enabledModules = applicableModules.filter((m) => enabledSet.has(m));
      lockedModules = applicableModules.filter((m) => !enabledSet.has(m));
    }

    const snapshot: SchoolEntitlementSnapshot = {
      schoolId: school.id,
      schoolName: school.name,
      institutionType: school.institutionType,
      isTertiary,
      isSuspended,
      suspensionReason: school.suspensionReason || null,
      suspendedAt: school.suspendedAt || null,
      subscriptionStatus: school.subscriptionStatus,
      billingCycle: school.billingCycle,
      isPlanExpired,
      isFreeTier,
      billingEnforced,
      launchFreeMode: !billingEnforced,
      tierId: school.tierId || null,
      tierCode: resolvedTierCode,
      tierName: resolvedTierName,
      maxSeats: school.maxSeats,
      subscriptionStart: school.subscriptionStart || null,
      subscriptionEnd: school.subscriptionEnd || null,
      customFreeModules: activeCustomModules,
      customFreeModulesExpiresAt: school.customFreeModulesExpiresAt || null,
      enabledModules,
      lockedModules,
      personalCoverage: enforcement.personalCoverage,
      fetchedAt: now,
    };

    if (this.schoolCache.size > 20_000) this.schoolCache.clear();

    this.schoolCache.set(schoolId, snapshot);
    return snapshot;
  }

  /**
   * Same rule as SchoolModuleGuard, for code paths the HTTP guard can't reach (websockets etc.).
   * School users: their school's plan when institution billing is enforced. Independent learners:
   * their own plan when independent billing is enforced (only for modules plans can include).
   * Throws 403 MODULE_LOCKED.
   */
  async assertModuleForUser(userId: string | undefined, module: string): Promise<void> {
    if (!userId) return;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        schoolId: true,
        memberships: { orderBy: { isDefault: 'desc' }, take: 1, select: { schoolId: true } },
      },
    });
    if (!user || String(user.role || '').toUpperCase() === 'SUPER_ADMIN') return;
    const schoolId = user.memberships?.[0]?.schoolId || user.schoolId || null;
    if (schoolId) {
      const snap = await this.getSchoolEntitlementSnapshot(schoolId);
      if (!snap) return;
      if (schoolPlanCovers(snap, module)) return;
      if (isPersonalCoverageFeature(module)) {
        const ind = await this.getIndependentEntitlementSnapshot(userId);
        if (personalPlanCovers(ind, module)) return;
        throw new ForbiddenException(this.personalLockBody(snap, ind, module));
      }
      throw new ForbiddenException({
        code: 'MODULE_LOCKED',
        requiredModules: [module],
        isPlanExpired: Boolean(snap.isPlanExpired),
        tierName: snap.tierName,
        message: snap.isPlanExpired
          ? `Your institution's plan (${snap.tierName}) has expired. Please contact your School Administrator to renew.`
          : `Your institution's plan (${snap.tierName}) doesn't include this feature. Please contact your School Administrator to upgrade.`,
      });
    }
    if (!(ALL_INDEPENDENT_FEATURE_KEYS as string[]).includes(module)) return;
    const ind = await this.getIndependentEntitlementSnapshot(userId);
    if (!ind || !ind.billingEnforced || ind.enabledModules.includes(module as IndependentFeatureKey)) return;
    throw new ForbiddenException({
      code: 'MODULE_LOCKED',
      requiredModules: [module],
      isPlanExpired: Boolean(ind.isPlanExpired),
      tierName: ind.planName,
      message: `Your current plan (${ind.planName}) doesn't include this feature. Upgrade your plan to unlock it.`,
    });
  }

  /** School snapshot as this user sees it (their own plan can unlock personal features). */
  async getUserSchoolView(schoolId: string, userId: string) {
    const snap = await this.getSchoolEntitlementSnapshot(schoolId);
    if (!snap) return null;
    const ind = userId ? await this.getIndependentEntitlementSnapshot(userId).catch(() => null) : null;
    return this.userViewOfSchoolSnapshot(snap, ind);
  }

  /** 403 body for a personal feature neither the school's plan nor the user's own plan unlocks. */
  personalLockBody(
    snap: SchoolEntitlementSnapshot,
    ind: IndependentEntitlementSnapshot | null,
    module: string,
  ) {
    const personalOnly = isPersonalCoverageFeature(module) && snap.personalCoverage?.[module] === 'personal_only';
    return {
      code: 'MODULE_LOCKED',
      requiredModules: [module],
      personalUnlock: true,
      isIndependent: personalOnly,
      canSubscribePersonally: !personalOnly,
      isPlanExpired: false,
      tierName: ind?.planName || snap.tierName,
      message: personalOnly
        ? `This feature comes with a personal plan. Upgrade your own plan to unlock it.`
        : `Your school's plan (${snap.tierName}) doesn't include this feature. Unlock it with your own plan, or ask your school to add it.`,
    };
  }

  /**
   * The school snapshot as one user sees it: personal features their own plan unlocks are
   * added to enabledModules, and moduleCoverage says who unlocks each module.
   */
  userViewOfSchoolSnapshot(
    snap: SchoolEntitlementSnapshot,
    ind: IndependentEntitlementSnapshot | null,
  ) {
    const moduleCoverage: Record<string, 'school' | 'personal' | 'none'> = {};
    for (const m of [...snap.enabledModules, ...snap.lockedModules]) {
      moduleCoverage[m] = schoolUserModuleAccess(snap, ind, m);
    }
    const enabledModules = Object.keys(moduleCoverage).filter((m) => moduleCoverage[m] !== 'none') as SchoolModule[];
    const lockedModules = Object.keys(moduleCoverage).filter((m) => moduleCoverage[m] === 'none') as SchoolModule[];
    return {
      ...snap,
      schoolEnabledModules: snap.enabledModules,
      enabledModules,
      lockedModules,
      moduleCoverage,
      personalFeatures: [...PERSONAL_COVERAGE_FEATURES],
    };
  }

  async getIndependentEntitlementSnapshot(
    userId: string,
  ): Promise<IndependentEntitlementSnapshot | null> {
    if (!userId) return null;

    const cached = this.independentCache.get(userId);
    if (
      cached &&
      Date.now() - cached.fetchedAt < SchoolEntitlementsService.SNAPSHOT_TTL_MS
    ) {
      return cached;
    }

    const [user, plans, enforcement] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          plan: true,
          billingCycle: true,
          subscriptionStart: true,
          subscriptionEnd: true,
          customFreeFeatures: true,
          customFreeFeaturesExpiresAt: true,
        },
      }),
      this.getPlanCatalog(),
      this.getBillingEnforcementFlags(),
    ]);

    if (!user) return null;

    const now = Date.now();
    const userPlanCode = String(user.plan || 'free').toLowerCase();
    const configuredPlan = plans.find((p) => p.code === userPlanCode) || null;
    const freePlan =
      plans.find((p) => p.isDefaultFree) ||
      plans.find((p) => p.code === 'free') ||
      null;

    const billingEnforced = enforcement.enforceIndependentSubscriptions;
    const rawExpired = Boolean(
      userPlanCode !== 'free' &&
        ((user.subscriptionEnd &&
          new Date(user.subscriptionEnd).getTime() < now) ||
          (configuredPlan && !configuredPlan.isActive)),
    );

    const customActive =
      (user.customFreeFeatures?.length || 0) > 0 &&
      (!user.customFreeFeaturesExpiresAt ||
        new Date(user.customFreeFeaturesExpiresAt).getTime() > now);
    const activeCustomFeatures = customActive
      ? user.customFreeFeatures || []
      : [];

    const fallbackPlanName =
      configuredPlan?.name ||
      (userPlanCode === 'pro'
        ? 'Unlimited Pro'
        : userPlanCode === 'premium'
          ? 'Premium Scholar'
          : 'Free Starter');

    if (!billingEnforced) {
      const snapshot: IndependentEntitlementSnapshot = {
        userId: user.id,
        planCode: userPlanCode,
        planName: fallbackPlanName,
        isFreeTier: userPlanCode === 'free' || Boolean(configuredPlan?.isDefaultFree),
        billingCycle: user.billingCycle || null,
        subscriptionStart: user.subscriptionStart || null,
        subscriptionEnd: user.subscriptionEnd || null,
        isPlanExpired: false,
        billingEnforced: false,
        launchFreeMode: true,
        customFreeFeatures: activeCustomFeatures,
        customFreeFeaturesExpiresAt: user.customFreeFeaturesExpiresAt || null,
        enabledModules: [...ALL_INDEPENDENT_FEATURE_KEYS],
        lockedModules: [],
        dailyLimits: {
          noteUpload: -1,
          studyPlan: -1,
          quizGenerate: -1,
          pqGenerate: -1,
          aiTutor: -1,
        },
        fetchedAt: now,
      };
      if (this.independentCache.size > 20_000) this.independentCache.clear();
      this.independentCache.set(userId, snapshot);
      return snapshot;
    }

    const effectivePlan = rawExpired ? freePlan : configuredPlan || freePlan;
    const baseModules =
      effectivePlan?.enabledModules && effectivePlan.enabledModules.length > 0
        ? effectivePlan.enabledModules
        : userPlanCode === 'free' || rawExpired
          ? [
              'AI_STUDY_TOOLS',
              'STUDY_PLANNER',
              'STUDY_COMMUNITIES',
              'ELIBRARY_MARKETPLACE',
              'GAMES_ARCADE',
            ]
          : [...ALL_INDEPENDENT_FEATURE_KEYS];

    const enabledSet = new Set<string>([
      ...baseModules,
      ...activeCustomFeatures,
    ]);

    const enabledModules = ALL_INDEPENDENT_FEATURE_KEYS.filter((k) =>
      enabledSet.has(k),
    );
    const lockedModules = ALL_INDEPENDENT_FEATURE_KEYS.filter(
      (k) => !enabledSet.has(k),
    );

    const snapshot: IndependentEntitlementSnapshot = {
      userId: user.id,
      planCode: rawExpired ? 'free' : userPlanCode,
      planName: rawExpired
        ? `${freePlan?.name || 'Free Starter'} (Plan Expired)`
        : fallbackPlanName,
      isFreeTier:
        rawExpired ||
        userPlanCode === 'free' ||
        Boolean(effectivePlan?.isDefaultFree),
      billingCycle: user.billingCycle || null,
      subscriptionStart: user.subscriptionStart || null,
      subscriptionEnd: user.subscriptionEnd || null,
      isPlanExpired: rawExpired,
      billingEnforced: true,
      launchFreeMode: false,
      customFreeFeatures: activeCustomFeatures,
      customFreeFeaturesExpiresAt: user.customFreeFeaturesExpiresAt || null,
      enabledModules,
      lockedModules,
      dailyLimits: {
        noteUpload: effectivePlan?.dailyNoteLimit ?? 2,
        studyPlan: effectivePlan?.dailyStudyPlanLimit ?? 1,
        quizGenerate: effectivePlan?.dailyQuizLimit ?? 2,
        pqGenerate: effectivePlan?.dailyPqLimit ?? 2,
        aiTutor: effectivePlan?.dailyAiTutorLimit ?? 15,
      },
      fetchedAt: now,
    };

    if (this.independentCache.size > 20_000) this.independentCache.clear();

    this.independentCache.set(userId, snapshot);
    return snapshot;
  }

  async getSuperAdminActiveStatus(
    userId: string,
  ): Promise<SuperAdminActiveStatus> {
    if (!userId) {
      return {
        isActive: false,
        permissionTier: 'NONE',
        user: null,
        fetchedAt: Date.now(),
      };
    }

    const cached = this.superAdminCache.get(userId);
    if (
      cached &&
      Date.now() - cached.fetchedAt <
        SchoolEntitlementsService.SUPERADMIN_TTL_MS
    ) {
      return cached;
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        isSuperAdminActive: true,
        superAdminPermissionTier: true,
        lastLoginAt: true,
        createdAt: true,
      },
    });

    const isActive = Boolean(
      user && user.role === 'SUPER_ADMIN' && user.isSuperAdminActive,
    );

    const status: SuperAdminActiveStatus = {
      isActive,
      permissionTier: isActive
        ? user?.superAdminPermissionTier || 'ROOT'
        : 'NONE',
      user: user
        ? {
            ...user,
            role: String(user.role),
          }
        : null,
      fetchedAt: Date.now(),
    };

    if (this.superAdminCache.size > 20_000) this.superAdminCache.clear();

    this.superAdminCache.set(userId, status);
    return status;
  }
}
