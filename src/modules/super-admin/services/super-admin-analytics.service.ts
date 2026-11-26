import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InstitutionType, UserRole } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service.js';

export type AnalyticsRange = '30d' | '90d' | '12m';
export type OnboardingScope =
  | 'ALL'
  | 'TERTIARY'
  | 'NON_TERTIARY'
  | 'UNIVERSITY'
  | 'POLYTECHNIC'
  | 'SECONDARY'
  | 'OTHER';
export type UsersGrowthScope = OnboardingScope | 'INDEPENDENT';

const ONBOARDING_SCOPES: OnboardingScope[] = [
  'ALL',
  'TERTIARY',
  'NON_TERTIARY',
  'UNIVERSITY',
  'POLYTECHNIC',
  'SECONDARY',
  'OTHER',
];

const USERS_GROWTH_SCOPES: UsersGrowthScope[] = [
  ...ONBOARDING_SCOPES,
  'INDEPENDENT',
];

export interface SchoolsOnboardingSummary {
  total: number;
  active: number;
  suspended: number;
  newInRange: number;
  growthDeltaPercent: number;
}

export interface UsersGrowthSummary {
  total: number;
  newInRange: number;
  active30d: number;
  inactive30d: number;
  retentionRatePercent: number;
  growthDeltaPercent: number;
}

export interface UsersGrowthBucket {
  label: string;
  newUsers: number;
  activeUsers: number;
  inactiveUsers: number;
  totalUsers: number;
}

@Injectable()
export class SuperAdminAnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  private isTertiaryType(type: InstitutionType): boolean {
    return (
      type === InstitutionType.UNIVERSITY ||
      type === InstitutionType.POLYTECHNIC
    );
  }

  private matchesOnboardingScope(
    type: InstitutionType,
    scope: OnboardingScope,
  ): boolean {
    switch (scope) {
      case 'ALL':
        return true;
      case 'TERTIARY':
        return this.isTertiaryType(type);
      case 'NON_TERTIARY':
        return !this.isTertiaryType(type);
      default:
        return type === scope;
    }
  }

  private computeGrowthDeltaPercent(
    lastCount: number,
    prevCount: number | undefined,
  ): number {
    if (prevCount && prevCount > 0) {
      return Number((((lastCount - prevCount) / prevCount) * 100).toFixed(1));
    }
    return lastCount > 0 ? 100 : 0;
  }

  private buildTimeBuckets(range: AnalyticsRange) {
    const now = new Date();
    const bucketCount = range === '12m' ? 12 : 6;
    const stepDays = range === '12m' ? 30 : range === '90d' ? 15 : 5;

    const buckets: Array<{ startMs: number; endMs: number; label: string }> =
      [];
    for (let i = bucketCount - 1; i >= 0; i--) {
      const endMs = now.getTime() - i * stepDays * 86_400_000;
      const startMs = endMs - stepDays * 86_400_000;
      const endDate = new Date(endMs);
      const label =
        range === '12m'
          ? endDate.toLocaleDateString('en-US', {
              month: 'short',
              year: '2-digit',
            })
          : endDate.toLocaleDateString('en-US', {
              month: 'short',
              day: 'numeric',
            });
      buckets.push({ startMs, endMs, label });
    }
    return buckets;
  }

  async getDashboardAnalytics(range: AnalyticsRange = '30d') {
    const now = new Date();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86_400_000);

    const [
      schools,
      users,
      gradesBySchool,
      cbtSubmissions,
      attendanceBySchool,
      subHistoryRevenue,
      marketplacePurchases,
      verifiedPaystackFees,
      pendingWithdrawalsAgg,
      pendingOpportunities,
      pendingBooks,
      pendingWithdrawals,
      openWelfareTickets,
      recentAuditLogs,
      platformConfig,
      subscriptionPlans,
    ] = await Promise.all([
      this.prisma.school.findMany({
        include: {
          tier: {
            select: {
              id: true,
              code: true,
              name: true,
              isDefaultFree: true,
              monthlyPriceNaira: true,
              yearlyPriceNaira: true,
              institutionCategory: true,
            },
          },
          _count: {
            select: {
              users: true,
              studentProfiles: true,
              teacherProfiles: true,
              classes: true,
              departments: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.user.findMany({
        select: {
          id: true,
          email: true,
          fullName: true,
          avatarUrl: true,
          role: true,
          schoolId: true,
          plan: true,
          billingCycle: true,
          subscriptionEnd: true,
          isSuspended: true,
          xpPoints: true,
          streak: true,
          lastLoginAt: true,
          createdAt: true,
        },
      }),
      this.prisma.studentSubjectGrade.groupBy({
        by: ['schoolId'],
        _avg: { totalScore: true },
        _count: { id: true },
      }),
      this.prisma.cbtSubmission.findMany({
        select: {
          percentage: true,
          quiz: { select: { schoolId: true } },
        },
      }),
      this.prisma.attendanceRecord.findMany({
        select: {
          status: true,
          session: { select: { schoolId: true } },
        },
      }),
      this.prisma.schoolSubscriptionHistory.aggregate({
        _sum: { amountPaidNaira: true },
      }),
      this.prisma.marketplacePurchase.aggregate({
        _sum: {
          amountPaidKobo: true,
          platformCommissionKobo: true,
        },
        _count: { id: true },
      }),
      this.prisma.financePayment.findMany({
        where: { channel: 'PAYSTACK', status: 'VERIFIED' },
        select: { metadataJson: true },
      }),
      this.prisma.withdrawalRequest.aggregate({
        where: { status: { in: ['PENDING', 'APPROVED'] } },
        _sum: { amountKobo: true },
      }),
      this.prisma.curatedOpportunity.count({
        where: { status: 'PENDING_REVIEW' },
      }),
      this.prisma.marketplaceItem.count({
        where: { status: 'PENDING' },
      }),
      this.prisma.withdrawalRequest.count({
        where: { status: { in: ['PENDING', 'APPROVED'] } },
      }),
      this.prisma.sugWelfareTicket.count({
        where: { status: { in: ['OPEN', 'IN_REVIEW'] } },
      }),
      this.prisma.auditLog.findMany({
        orderBy: { createdAt: 'desc' },
        take: 15,
        include: {
          school: { select: { id: true, name: true, schoolCode: true, logoUrl: true } },
          user: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
        },
      }),
      this.prisma.platformConfig.findUnique({
        where: { key: 'GLOBAL' },
        select: {
          enforceInstitutionSubscriptions: true,
          enforceIndependentSubscriptions: true,
        },
      }),
      this.prisma.subscriptionPlan.findMany({
        orderBy: { price: 'asc' },
        select: {
          code: true,
          name: true,
          price: true,
          yearlyPriceNaira: true,
          isDefaultFree: true,
        },
      }),
    ]);

    // 1. Institution Breakdown
    let activeSchools = 0;
    let suspendedSchools = 0;
    let tertiaryCount = 0;
    let nonTertiaryCount = 0;
    let paidInstitutionsCount = 0;
    let freeInstitutionsCount = 0;
    let estimatedMrrNaira = 0;

    const tierAdoptionMap = new Map<
      string,
      {
        name: string;
        count: number;
        isFree: boolean;
        institutionCategory: 'ALL' | 'TERTIARY' | 'NON_TERTIARY';
      }
    >();

    for (const s of schools) {
      if (!s.isActive || s.subscriptionStatus === 'SUSPENDED') {
        suspendedSchools += 1;
      } else {
        activeSchools += 1;
      }

      if (
        s.institutionType === InstitutionType.UNIVERSITY ||
        s.institutionType === InstitutionType.POLYTECHNIC
      ) {
        tertiaryCount += 1;
      } else {
        nonTertiaryCount += 1;
      }

      const isPaid =
        s.isActive &&
        s.subscriptionStatus === 'ACTIVE' &&
        Boolean(s.tier && !s.tier.isDefaultFree) &&
        (!s.subscriptionEnd || new Date(s.subscriptionEnd).getTime() >= now.getTime());

      if (isPaid && s.tier) {
        paidInstitutionsCount += 1;
        estimatedMrrNaira +=
          s.billingCycle === 'yearly'
            ? Math.round(s.tier.yearlyPriceNaira / 12)
            : s.tier.monthlyPriceNaira;
      } else {
        freeInstitutionsCount += 1;
      }

      const tierLabel = s.tier?.name || 'Unassigned Free';
      const entry = tierAdoptionMap.get(tierLabel) || {
        name: tierLabel,
        count: 0,
        isFree: !s.tier || Boolean(s.tier.isDefaultFree),
        institutionCategory:
          s.tier?.institutionCategory ||
          (this.isTertiaryType(s.institutionType)
            ? 'TERTIARY'
            : 'NON_TERTIARY'),
      };
      entry.count += 1;
      tierAdoptionMap.set(tierLabel, entry);
    }

    // 2. Users & Growth/Decline KPIs + Dedicated Independents Telemetry
    let students = 0;
    let teachers = 0;
    let schoolAdmins = 0;
    let schoolFinance = 0;
    let parents = 0;
    let superAdmins = 0;
    let independentUsers = 0;
    let suspendedUsersCount = 0;
    let activeLast7d = 0;
    let activeLast30d = 0;
    let inactive30d = 0;

    let indActive7d = 0;
    let indActive30d = 0;
    let indInactive30d = 0;
    let indSuspended = 0;
    let indPaidCount = 0;
    let indFreeCount = 0;
    let independentMrrNaira = 0;

    const indPlanMeta = new Map<
      string,
      { code: string; name: string; price: number; yearlyPriceNaira: number; isFree: boolean; count: number }
    >();

    for (const sp of subscriptionPlans) {
      indPlanMeta.set(sp.code, {
        code: sp.code,
        name: sp.name,
        price: sp.price,
        yearlyPriceNaira: sp.yearlyPriceNaira > 0 ? sp.yearlyPriceNaira : sp.price * 9,
        isFree: Boolean(sp.isDefaultFree || sp.price === 0),
        count: 0,
      });
    }
    if (!indPlanMeta.has('free')) {
      indPlanMeta.set('free', { code: 'free', name: 'Free Starter', price: 0, yearlyPriceNaira: 0, isFree: true, count: 0 });
    }
    if (!indPlanMeta.has('premium')) {
      indPlanMeta.set('premium', { code: 'premium', name: 'Premium Scholar', price: 3000, yearlyPriceNaira: 27000, isFree: false, count: 0 });
    }
    if (!indPlanMeta.has('pro')) {
      indPlanMeta.set('pro', { code: 'pro', name: 'Unlimited Pro', price: 5000, yearlyPriceNaira: 45000, isFree: false, count: 0 });
    }

    const independentRows: typeof users = [];

    for (const u of users) {
      switch (u.role) {
        case UserRole.STUDENT:
          students += 1;
          break;
        case UserRole.TEACHER:
          teachers += 1;
          break;
        case UserRole.SCHOOL_ADMIN:
          schoolAdmins += 1;
          break;
        case UserRole.SCHOOL_FINANCE:
          schoolFinance += 1;
          break;
        case UserRole.PARENT:
          parents += 1;
          break;
        case UserRole.SUPER_ADMIN:
          superAdmins += 1;
          break;
      }

      if (u.isSuspended) {
        suspendedUsersCount += 1;
      }

      const refDate = u.lastLoginAt ? new Date(u.lastLoginAt) : new Date(u.createdAt);
      if (refDate >= sevenDaysAgo) {
        activeLast7d += 1;
      }
      if (refDate >= thirtyDaysAgo) {
        activeLast30d += 1;
      } else {
        inactive30d += 1;
      }

      if (
        !u.schoolId &&
        u.role !== UserRole.SUPER_ADMIN &&
        u.role !== UserRole.PARENT
      ) {
        independentUsers += 1;
        independentRows.push(u);

        if (u.isSuspended) indSuspended += 1;
        if (refDate >= sevenDaysAgo) indActive7d += 1;
        if (refDate >= thirtyDaysAgo) indActive30d += 1;
        else indInactive30d += 1;

        const planKey = String(u.plan || 'free').toLowerCase();
        const planInfo = indPlanMeta.get(planKey) || {
          code: planKey,
          name: planKey.toUpperCase(),
          price: 0,
          yearlyPriceNaira: 0,
          isFree: planKey === 'free',
          count: 0,
        };
        planInfo.count += 1;
        indPlanMeta.set(planKey, planInfo);

        const isIndPaidActive =
          !u.isSuspended &&
          !planInfo.isFree &&
          (!u.subscriptionEnd || new Date(u.subscriptionEnd).getTime() >= now.getTime());

        if (isIndPaidActive) {
          indPaidCount += 1;
          independentMrrNaira +=
            u.billingCycle === 'yearly'
              ? Math.round(planInfo.yearlyPriceNaira / 12)
              : planInfo.price;
        } else {
          indFreeCount += 1;
        }
      }
    }

    const independentGrowth = this.buildUserSeriesAndSummary(
      independentRows,
      range,
    );
    const topIndependentScholars = [...independentRows]
      .sort((a, b) => {
        if ((b.xpPoints || 0) !== (a.xpPoints || 0)) {
          return (b.xpPoints || 0) - (a.xpPoints || 0);
        }
        return (b.streak || 0) - (a.streak || 0);
      })
      .slice(0, 10)
      .map((u) => ({
        id: u.id,
        fullName: u.fullName || u.email.split('@')[0],
        email: u.email,
        avatarUrl: u.avatarUrl ?? null,
        plan: u.plan,
        xpPoints: u.xpPoints || 0,
        streak: u.streak || 0,
        isSuspended: Boolean(u.isSuspended),
        lastLoginAt: u.lastLoginAt,
        createdAt: u.createdAt,
      }));

    const independentPlanBreakdown = Array.from(indPlanMeta.values()).map((p) => ({
      code: p.code,
      name: p.name,
      count: p.count,
      isFree: p.isFree,
      price: p.price ?? 0,
    }));

    // 3. Paystack Convenience Fees Revenue
    let paystackConvenienceFeeKobo = 0;
    for (const p of verifiedPaystackFees) {
      const fee = Number((p.metadataJson as any)?.platformFeeKobo ?? 0);
      if (fee > 0) paystackConvenienceFeeKobo += fee;
    }

    // 4. Growth vs Decline Series + Scoped Analytics
    const series = this.buildGrowthDeclineSeries(users, schools, range);
    const schoolsOnboarding = this.buildSchoolsOnboardingAnalytics(
      schools,
      range,
    );
    const usersGrowth = this.buildUsersGrowthAnalytics(users, schools, range);

    // 5. Academic Performance Leaderboard per Institution
    const gradeMap = new Map<string, { avg: number; count: number }>();
    for (const g of gradesBySchool) {
      gradeMap.set(g.schoolId, {
        avg: Number(g._avg.totalScore || 0),
        count: g._count.id,
      });
    }

    const cbtMap = new Map<string, { sum: number; count: number }>();
    for (const c of cbtSubmissions) {
      const sid = c.quiz?.schoolId;
      if (!sid) continue;
      const cur = cbtMap.get(sid) || { sum: 0, count: 0 };
      cur.sum += Number(c.percentage || 0);
      cur.count += 1;
      cbtMap.set(sid, cur);
    }

    const attMap = new Map<string, { present: number; total: number }>();
    for (const a of attendanceBySchool) {
      const sid = a.session?.schoolId;
      if (!sid) continue;
      const cur = attMap.get(sid) || { present: 0, total: 0 };
      cur.total += 1;
      if (a.status === 'PRESENT' || a.status === 'LATE') {
        cur.present += 1;
      }
      attMap.set(sid, cur);
    }

    const activeUsersBySchool = new Map<string, { total: number; active: number }>();
    for (const u of users) {
      if (!u.schoolId) continue;
      const cur = activeUsersBySchool.get(u.schoolId) || { total: 0, active: 0 };
      cur.total += 1;
      const refDate = u.lastLoginAt ? new Date(u.lastLoginAt) : new Date(u.createdAt);
      if (refDate >= thirtyDaysAgo) cur.active += 1;
      activeUsersBySchool.set(u.schoolId, cur);
    }

    const schoolRankings = schools.map((s) => {
      const gradeStats = gradeMap.get(s.id);
      const cbtStats = cbtMap.get(s.id);
      const attStats = attMap.get(s.id);
      const userStats = activeUsersBySchool.get(s.id);

      const avgGrade = gradeStats ? gradeStats.avg : 0;
      const avgCbt = cbtStats && cbtStats.count > 0 ? cbtStats.sum / cbtStats.count : 0;
      const attendanceRate =
        attStats && attStats.total > 0 ? (attStats.present / attStats.total) * 100 : 0;
      const engagementRate =
        userStats && userStats.total > 0
          ? (userStats.active / userStats.total) * 100
          : s._count.users > 0
            ? 50
            : 0;

      // Weighted composite academic score (0-100)
      const signals: Array<{ value: number; weight: number }> = [];
      if (gradeStats && gradeStats.count > 0) signals.push({ value: avgGrade, weight: 0.45 });
      if (cbtStats && cbtStats.count > 0) signals.push({ value: avgCbt, weight: 0.25 });
      if (attStats && attStats.total > 0) signals.push({ value: attendanceRate, weight: 0.2 });
      if (userStats && userStats.total > 0) signals.push({ value: engagementRate, weight: 0.1 });

      const totalWeight = signals.reduce((acc, item) => acc + item.weight, 0);
      const academicScore =
        totalWeight > 0
          ? Number(
              (
                signals.reduce((acc, item) => acc + item.value * item.weight, 0) /
                totalWeight
              ).toFixed(1),
            )
          : Number((s.ratingScore ? s.ratingScore * 20 : 0).toFixed(1));

      const ratingScore = Number(Math.min(5, Math.max(0, academicScore / 20)).toFixed(2));

      return {
        id: s.id,
        name: s.name,
        schoolCode: s.schoolCode,
        logoUrl: s.logoUrl ?? null,
        institutionType: s.institutionType,
        tierName: s.tier?.name || 'Free Starter',
        isActive: s.isActive && s.subscriptionStatus !== 'SUSPENDED',
        studentsCount: s._count.studentProfiles,
        teachersCount: s._count.teacherProfiles,
        totalUsers: s._count.users,
        avgGrade: Number(avgGrade.toFixed(1)),
        avgCbt: Number(avgCbt.toFixed(1)),
        attendanceRate: Number(attendanceRate.toFixed(1)),
        engagementRate: Number(engagementRate.toFixed(1)),
        academicScore,
        ratingScore,
        joinedAt: s.createdAt,
      };
    });

    schoolRankings.sort((a, b) => {
      if (b.academicScore !== a.academicScore) return b.academicScore - a.academicScore;
      return b.totalUsers - a.totalUsers;
    });

    const topTertiaryInstitutions = schoolRankings
      .filter((s) => this.isTertiaryType(s.institutionType))
      .slice(0, 10);
    const topNonTertiaryInstitutions = schoolRankings
      .filter((s) => !this.isTertiaryType(s.institutionType))
      .slice(0, 10);
    const topInstitutions = schoolRankings.slice(0, 10);

    // Best-effort sync of computed ratingScore back to School rows without delaying response
    void Promise.allSettled(
      schoolRankings.map((inst) =>
        this.prisma.school.update({
          where: { id: inst.id },
          data: { ratingScore: inst.ratingScore },
        }),
      ),
    );

    const lastBucket = series[series.length - 1];
    const prevBucket = series[series.length - 2];
    const userGrowthDeltaPercent = this.computeGrowthDeltaPercent(
      lastBucket?.newUsers || 0,
      prevBucket?.newUsers,
    );

    const institutionMrrNaira = estimatedMrrNaira;
    const totalEstimatedMrrNaira = institutionMrrNaira + independentMrrNaira;

    return {
      success: true,
      range,
      kpis: {
        institutions: {
          total: schools.length,
          active: activeSchools,
          suspended: suspendedSchools,
          tertiaryCount,
          nonTertiaryCount,
          paidInstitutionsCount,
          freeInstitutionsCount,
        },
        users: {
          total: users.length,
          students,
          teachers,
          schoolAdmins,
          schoolFinance,
          parents,
          superAdmins,
          independentUsers,
          suspendedUsersCount,
          activeLast7d,
          activeLast30d,
          inactive30d,
          growthDeltaPercent: userGrowthDeltaPercent,
          retentionRatePercent:
            users.length > 0
              ? Number(((activeLast30d / users.length) * 100).toFixed(1))
              : 0,
        },
        independents: {
          total: independentUsers,
          activeLast7d: indActive7d,
          activeLast30d: indActive30d,
          inactive30d: indInactive30d,
          suspended: indSuspended,
          newInRange: independentGrowth.summary.newInRange,
          paidCount: indPaidCount,
          freeCount: indFreeCount,
          estimatedMrrNaira: independentMrrNaira,
          retentionRatePercent: independentGrowth.summary.retentionRatePercent,
          growthDeltaPercent: independentGrowth.summary.growthDeltaPercent,
          planBreakdown: independentPlanBreakdown,
        },
        billingEnforcement: {
          enforceInstitutionSubscriptions: Boolean(
            platformConfig?.enforceInstitutionSubscriptions,
          ),
          enforceIndependentSubscriptions: Boolean(
            platformConfig?.enforceIndependentSubscriptions,
          ),
        },
        financials: {
          estimatedMrrNaira: totalEstimatedMrrNaira,
          institutionMrrNaira,
          independentMrrNaira,
          subscriptionRevenueNaira:
            subHistoryRevenue._sum.amountPaidNaira || 0,
          marketplaceGmvKobo: marketplacePurchases._sum.amountPaidKobo || 0,
          marketplaceCommissionKobo:
            marketplacePurchases._sum.platformCommissionKobo || 0,
          marketplaceSalesCount: marketplacePurchases._count.id || 0,
          paystackConvenienceFeeKobo,
          pendingWithdrawalsKobo:
            pendingWithdrawalsAgg._sum.amountKobo || 0,
        },
        badges: {
          pendingOpportunities,
          pendingBooks,
          pendingWithdrawals,
          openWelfareTickets,
        },
      },
      growthAndDeclineSeries: series,
      schoolsOnboarding,
      usersGrowth,
      topInstitutions,
      topTertiaryInstitutions,
      topNonTertiaryInstitutions,
      topIndependentScholars,
      distributions: {
        institutionsByType: [
          { name: 'University', count: schools.filter((s) => s.institutionType === 'UNIVERSITY').length },
          { name: 'Polytechnic', count: schools.filter((s) => s.institutionType === 'POLYTECHNIC').length },
          { name: 'Secondary', count: schools.filter((s) => s.institutionType === 'SECONDARY').length },
          { name: 'Other', count: schools.filter((s) => s.institutionType === 'OTHER').length },
        ],
        usersByRole: [
          { role: 'STUDENT', label: 'Students', count: students },
          { role: 'TEACHER', label: 'Teachers & Lecturers', count: teachers },
          { role: 'PARENT', label: 'Parents & Guardians', count: parents },
          { role: 'SCHOOL_ADMIN', label: 'School Admins', count: schoolAdmins },
          { role: 'SCHOOL_FINANCE', label: 'Bursars / Finance', count: schoolFinance },
          { role: 'INDEPENDENT', label: 'Independent Learners', count: independentUsers },
        ],
        planAdoption: Array.from(tierAdoptionMap.values()),
        independentPlanAdoption: independentPlanBreakdown,
      },
      recentActivity: recentAuditLogs,
    };
  }

  async getUsersGrowthForSchool(
    schoolId: string,
    range: AnalyticsRange = '30d',
  ) {
    const cleanId = schoolId?.trim();
    if (!cleanId) {
      throw new BadRequestException('schoolId is required');
    }

    const school = await this.prisma.school.findUnique({
      where: { id: cleanId },
      select: {
        id: true,
        name: true,
        schoolCode: true,
        logoUrl: true,
        institutionType: true,
      },
    });
    if (!school) {
      throw new NotFoundException('Institution not found');
    }

    const users = await this.prisma.user.findMany({
      where: { schoolId: cleanId },
      select: { createdAt: true, lastLoginAt: true },
    });

    const { summary, series } = this.buildUserSeriesAndSummary(users, range);

    return {
      success: true,
      range,
      school,
      summary,
      series,
    };
  }

  private buildSchoolsOnboardingAnalytics(
    schools: Array<{
      institutionType: InstitutionType;
      isActive: boolean;
      subscriptionStatus: string;
      createdAt: Date;
      suspendedAt: Date | null;
    }>,
    range: AnalyticsRange,
  ) {
    const buckets = this.buildTimeBuckets(range);
    const firstStartMs = buckets[0]?.startMs ?? Date.now();
    const lastEndMs = buckets[buckets.length - 1]?.endMs ?? Date.now();
    const lastBucket = buckets[buckets.length - 1];
    const prevBucket = buckets[buckets.length - 2];

    const series = buckets.map(({ startMs, endMs, label }) => {
      let totalNew = 0;
      let cumulativeTotal = 0;
      let tertiaryNew = 0;
      let tertiaryCumulative = 0;
      let nonTertiaryNew = 0;
      let nonTertiaryCumulative = 0;
      let universityNew = 0;
      let universityCumulative = 0;
      let polytechnicNew = 0;
      let polytechnicCumulative = 0;
      let secondaryNew = 0;
      let secondaryCumulative = 0;
      let otherNew = 0;
      let otherCumulative = 0;
      let suspended = 0;

      for (const s of schools) {
        const created = new Date(s.createdAt).getTime();
        const isNew = created >= startMs && created <= endMs;
        const isCum = created <= endMs;
        const isTert = this.isTertiaryType(s.institutionType);

        if (isNew) {
          totalNew += 1;
          if (isTert) tertiaryNew += 1;
          else nonTertiaryNew += 1;

          if (s.institutionType === InstitutionType.UNIVERSITY) universityNew += 1;
          else if (s.institutionType === InstitutionType.POLYTECHNIC) polytechnicNew += 1;
          else if (s.institutionType === InstitutionType.SECONDARY) secondaryNew += 1;
          else otherNew += 1;
        }

        if (isCum) {
          cumulativeTotal += 1;
          if (isTert) tertiaryCumulative += 1;
          else nonTertiaryCumulative += 1;

          if (s.institutionType === InstitutionType.UNIVERSITY) universityCumulative += 1;
          else if (s.institutionType === InstitutionType.POLYTECHNIC) polytechnicCumulative += 1;
          else if (s.institutionType === InstitutionType.SECONDARY) secondaryCumulative += 1;
          else otherCumulative += 1;
        }

        if (s.suspendedAt) {
          const susp = new Date(s.suspendedAt).getTime();
          if (susp >= startMs && susp <= endMs) {
            suspended += 1;
          }
        }
      }

      return {
        label,
        totalNew,
        cumulativeTotal,
        tertiaryNew,
        tertiaryCumulative,
        nonTertiaryNew,
        nonTertiaryCumulative,
        universityNew,
        universityCumulative,
        polytechnicNew,
        polytechnicCumulative,
        secondaryNew,
        secondaryCumulative,
        otherNew,
        otherCumulative,
        suspended,
      };
    });

    const summaryByScope = {} as Record<OnboardingScope, SchoolsOnboardingSummary>;

    for (const scope of ONBOARDING_SCOPES) {
      const scoped = schools.filter((s) =>
        this.matchesOnboardingScope(s.institutionType, scope),
      );
      let active = 0;
      let suspended = 0;
      let newInRange = 0;
      let lastBucketNew = 0;
      let prevBucketNew = 0;

      for (const s of scoped) {
        if (!s.isActive || s.subscriptionStatus === 'SUSPENDED') suspended += 1;
        else active += 1;

        const created = new Date(s.createdAt).getTime();
        if (created >= firstStartMs && created <= lastEndMs) {
          newInRange += 1;
        }
        if (
          lastBucket &&
          created >= lastBucket.startMs &&
          created <= lastBucket.endMs
        ) {
          lastBucketNew += 1;
        }
        if (
          prevBucket &&
          created >= prevBucket.startMs &&
          created <= prevBucket.endMs
        ) {
          prevBucketNew += 1;
        }
      }

      summaryByScope[scope] = {
        total: scoped.length,
        active,
        suspended,
        newInRange,
        growthDeltaPercent: this.computeGrowthDeltaPercent(
          lastBucketNew,
          prevBucket ? prevBucketNew : undefined,
        ),
      };
    }

    return { summaryByScope, series };
  }

  private buildUserSeriesAndSummary(
    scopedUsers: Array<{ createdAt: Date; lastLoginAt: Date | null }>,
    range: AnalyticsRange,
  ): { summary: UsersGrowthSummary; series: UsersGrowthBucket[] } {
    const buckets = this.buildTimeBuckets(range);
    const now = Date.now();
    const thirtyDaysAgoMs = now - 30 * 86_400_000;
    const firstStartMs = buckets[0]?.startMs ?? now;
    const lastEndMs = buckets[buckets.length - 1]?.endMs ?? now;

    const series: UsersGrowthBucket[] = buckets.map(
      ({ startMs, endMs, label }) => {
        let newUsers = 0;
        let activeUsers = 0;
        let inactiveUsers = 0;
        let totalUsers = 0;

        for (const u of scopedUsers) {
          const created = new Date(u.createdAt).getTime();
          if (created >= startMs && created <= endMs) {
            newUsers += 1;
          }
          if (created <= endMs) {
            totalUsers += 1;
            const lastSeen = u.lastLoginAt
              ? new Date(u.lastLoginAt).getTime()
              : created;
            if (endMs - lastSeen <= 30 * 86_400_000) {
              activeUsers += 1;
            } else {
              inactiveUsers += 1;
            }
          }
        }

        return {
          label,
          newUsers,
          activeUsers,
          inactiveUsers,
          totalUsers,
        };
      },
    );

    let newInRange = 0;
    let active30d = 0;
    let inactive30d = 0;

    for (const u of scopedUsers) {
      const created = new Date(u.createdAt).getTime();
      if (created >= firstStartMs && created <= lastEndMs) {
        newInRange += 1;
      }
      const refMs = u.lastLoginAt ? new Date(u.lastLoginAt).getTime() : created;
      if (refMs >= thirtyDaysAgoMs) {
        active30d += 1;
      } else {
        inactive30d += 1;
      }
    }

    const total = scopedUsers.length;
    const lastBucket = series[series.length - 1];
    const prevBucket = series[series.length - 2];

    const summary: UsersGrowthSummary = {
      total,
      newInRange,
      active30d,
      inactive30d,
      retentionRatePercent:
        total > 0 ? Number(((active30d / total) * 100).toFixed(1)) : 0,
      growthDeltaPercent: this.computeGrowthDeltaPercent(
        lastBucket?.newUsers || 0,
        prevBucket?.newUsers,
      ),
    };

    return { summary, series };
  }

  private buildUsersGrowthAnalytics(
    users: Array<{
      role: UserRole;
      schoolId: string | null;
      createdAt: Date;
      lastLoginAt: Date | null;
    }>,
    schools: Array<{
      id: string;
      name: string;
      schoolCode: string;
      logoUrl?: string | null;
      institutionType: InstitutionType;
      _count: { users: number };
    }>,
    range: AnalyticsRange,
  ) {
    const schoolTypeMap = new Map<string, InstitutionType>();
    for (const s of schools) {
      schoolTypeMap.set(s.id, s.institutionType);
    }

    const summaryByScope = {} as Record<UsersGrowthScope, UsersGrowthSummary>;
    const seriesByScope = {} as Record<UsersGrowthScope, UsersGrowthBucket[]>;

    for (const scope of USERS_GROWTH_SCOPES) {
      const scopedUsers = users.filter((u) => {
        if (scope === 'ALL') return true;
        if (scope === 'INDEPENDENT') {
          return !u.schoolId && u.role !== UserRole.SUPER_ADMIN;
        }
        if (!u.schoolId) return false;
        const type = schoolTypeMap.get(u.schoolId);
        if (!type) return false;
        return this.matchesOnboardingScope(type, scope);
      });

      const { summary, series } = this.buildUserSeriesAndSummary(
        scopedUsers,
        range,
      );
      summaryByScope[scope] = summary;
      seriesByScope[scope] = series;
    }

    const schoolsList = schools
      .map((s) => ({
        id: s.id,
        name: s.name,
        schoolCode: s.schoolCode,
        logoUrl: s.logoUrl ?? null,
        institutionType: s.institutionType,
        isTertiary: this.isTertiaryType(s.institutionType),
        totalUsers: s._count.users,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      summaryByScope,
      seriesByScope,
      schoolsList,
    };
  }

  private buildGrowthDeclineSeries(
    users: Array<{ createdAt: Date; lastLoginAt: Date | null }>,
    schools: Array<{ createdAt: Date; suspendedAt: Date | null }>,
    range: AnalyticsRange,
  ) {
    const buckets = this.buildTimeBuckets(range);

    return buckets.map(({ startMs, endMs, label }) => {
      let newUsers = 0;
      let activeUsers = 0;
      let inactiveUsers = 0;

      for (const u of users) {
        const created = new Date(u.createdAt).getTime();
        if (created >= startMs && created <= endMs) {
          newUsers += 1;
        }
        if (created <= endMs) {
          const lastSeen = u.lastLoginAt
            ? new Date(u.lastLoginAt).getTime()
            : created;
          if (endMs - lastSeen <= 30 * 86_400_000) {
            activeUsers += 1;
          } else {
            inactiveUsers += 1;
          }
        }
      }

      let newSchools = 0;
      let suspendedSchools = 0;
      for (const s of schools) {
        const created = new Date(s.createdAt).getTime();
        if (created >= startMs && created <= endMs) newSchools += 1;
        if (s.suspendedAt) {
          const susp = new Date(s.suspendedAt).getTime();
          if (susp >= startMs && susp <= endMs) {
            suspendedSchools += 1;
          }
        }
      }

      return {
        label,
        newUsers,
        activeUsers,
        inactiveUsers,
        newSchools,
        suspendedSchools,
      };
    });
  }
}
