import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../database/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SchoolEntitlementsService, schoolPlanCovers } from '../entitlements/school-entitlements.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Students may ask their school to renew once a day; admins get at most one alert per school every 6 h. */
const STUDENT_REQUEST_COOLDOWN_MS = DAY_MS;
const ADMIN_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
/** Days before a school's plan ends when students get a heads-up. */
const REMINDER_DAYS = [7, 1];

export interface CoverageResponse {
  /** Who pays for this student's personal learning features right now. */
  effective: 'SCHOOL' | 'PERSONAL' | 'BOTH' | 'NONE';
  /** Billing isn't enforced yet (launch): everything is free. */
  launchFree: boolean;
  school: null | {
    schoolId: string;
    name: string;
    tierName: string;
    /** The school plan currently covers AI tools & other personal learning features. */
    coversPersonalFeatures: boolean;
    planEnded: boolean;
    expiresAt: string | null;
    daysLeft: number | null;
    /** Show "Ask my school to renew" (plan ended / ending soon, or features not included). */
    canRequestRenewal: boolean;
  };
  personal: null | {
    planCode: string;
    planName: string;
    active: boolean;
    expiresAt: string | null;
    daysLeft: number | null;
  };
  /** Short sentence for the Plans screen banner. */
  headline: string;
}

/**
 * "Whichever covers you wins": a student's personal learning features are unlocked by their
 * school's plan OR their own plan. This service explains coverage to the app, lets students ask
 * their school to renew, and warns students before a school plan ends.
 */
@Injectable()
export class SubscriptionCoverageService {
  private readonly logger = new Logger(SubscriptionCoverageService.name);
  private readonly lastStudentRequest = new Map<string, number>();
  private readonly lastAdminAlert = new Map<string, { at: number; pending: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly entitlements?: SchoolEntitlementsService,
  ) {}

  private daysLeft(date: Date | null | undefined): number | null {
    if (!date) return null;
    return Math.max(0, Math.ceil((new Date(date).getTime() - Date.now()) / DAY_MS));
  }

  private async resolveSchoolId(userId: string): Promise<{ schoolId: string | null; role: string; plan: string }> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        plan: true,
        schoolId: true,
        memberships: { orderBy: { isDefault: 'desc' }, take: 1, select: { schoolId: true } },
      },
    });
    if (!user) throw new NotFoundException('User not found');
    return {
      schoolId: user.memberships?.[0]?.schoolId || user.schoolId || null,
      role: String(user.role),
      plan: String(user.plan || 'free'),
    };
  }

  async getCoverage(userId: string): Promise<CoverageResponse> {
    const { schoolId } = await this.resolveSchoolId(userId);
    const flags = this.entitlements
      ? await this.entitlements.getBillingEnforcementFlags()
      : { enforceInstitutionSubscriptions: false, enforceIndependentSubscriptions: false };

    let school: CoverageResponse['school'] = null;
    if (schoolId && this.entitlements) {
      const snap = await this.entitlements.getSchoolEntitlementSnapshot(schoolId);
      if (snap) {
        const enforced = flags.enforceInstitutionSubscriptions;
        const covers = schoolPlanCovers(snap, 'AI_STUDY_TOOLS');
        const daysLeft = this.daysLeft(snap.subscriptionEnd);
        const planEnded = enforced && Boolean(snap.isPlanExpired);
        school = {
          schoolId,
          name: snap.schoolName,
          tierName: snap.tierName,
          coversPersonalFeatures: covers,
          planEnded,
          expiresAt: snap.subscriptionEnd ? new Date(snap.subscriptionEnd).toISOString() : null,
          daysLeft,
          canRequestRenewal: enforced && (planEnded || !covers || (daysLeft !== null && daysLeft <= 14)),
        };
      }
    }

    let personal: CoverageResponse['personal'] = null;
    if (this.entitlements) {
      const ind = await this.entitlements.getIndependentEntitlementSnapshot(userId);
      if (ind && ind.planCode !== 'free') {
        personal = {
          planCode: ind.planCode,
          planName: ind.planName,
          active: !ind.isFreeTier && !ind.isPlanExpired,
          expiresAt: ind.subscriptionEnd ? new Date(ind.subscriptionEnd).toISOString() : null,
          daysLeft: this.daysLeft(ind.subscriptionEnd),
        };
      }
    }

    const schoolCovers = Boolean(school?.coversPersonalFeatures);
    const personalActive = Boolean(personal?.active);
    const effective: CoverageResponse['effective'] =
      schoolCovers && personalActive ? 'BOTH' : schoolCovers ? 'SCHOOL' : personalActive ? 'PERSONAL' : 'NONE';
    const launchFree = schoolId ? !flags.enforceInstitutionSubscriptions : !flags.enforceIndependentSubscriptions;

    const fmt = (iso: string | null) =>
      iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : null;
    let headline: string;
    if (launchFree) headline = 'Everything is free during our launch. Enjoy!';
    else if (effective === 'BOTH')
      headline = `Covered by ${school!.name}${school!.expiresAt ? ` until ${fmt(school!.expiresAt)}` : ''}, and your own ${personal!.planName} plan${personal!.expiresAt ? ` until ${fmt(personal!.expiresAt)}` : ''}.`;
    else if (effective === 'SCHOOL')
      headline = `Your school (${school!.name}) covers your plan${school!.expiresAt ? ` until ${fmt(school!.expiresAt)}` : ''}. No need to pay.`;
    else if (effective === 'PERSONAL')
      headline = `Your ${personal!.planName} plan is active${personal!.expiresAt ? ` until ${fmt(personal!.expiresAt)}` : ''}.`;
    else if (school?.planEnded)
      headline = `Your school's plan has ended. Ask ${school.name} to renew, or continue with your own plan.`;
    else if (school && !school.coversPersonalFeatures)
      headline = `Your school's plan doesn't include AI study tools, so you're on your free plan's daily limits. Upgrade your own plan for more, or ask ${school.name} to add them.`;
    else headline = 'You are on the free plan.';

    return { effective, launchFree, school, personal, headline };
  }

  /** A student asks their school admins to renew/upgrade. Throttled for students and admins. */
  async requestSchoolRenewal(userId: string) {
    const { schoolId } = await this.resolveSchoolId(userId);
    if (!schoolId) throw new NotFoundException('You are not linked to a school.');

    const now = Date.now();
    const last = this.lastStudentRequest.get(userId) || 0;
    if (now - last < STUDENT_REQUEST_COOLDOWN_MS) {
      return { success: true, alreadyRequested: true, message: "You've already asked your school today. Thanks!" };
    }
    this.lastStudentRequest.set(userId, now);

    const school = await this.prisma.school.findUnique({ where: { id: schoolId }, select: { name: true } });
    const alert = this.lastAdminAlert.get(schoolId) || { at: 0, pending: 0 };
    alert.pending += 1;
    if (now - alert.at < ADMIN_ALERT_COOLDOWN_MS) {
      this.lastAdminAlert.set(schoolId, alert);
      return { success: true, message: 'Your school has been asked to renew. Thank you!' };
    }

    const admins = await this.prisma.user.findMany({
      where: {
        isSuspended: false,
        OR: [
          { schoolId, role: 'SCHOOL_ADMIN' },
          { memberships: { some: { schoolId, role: 'SCHOOL_ADMIN' } } },
        ],
      },
      select: { id: true },
      take: 10,
    });
    const count = alert.pending;
    for (const a of admins) {
      void this.notifications
        .dispatchNotification({
          userId: a.id,
          schoolId,
          title: '📣 Students want StudentSpark renewed',
          body: `${count} student${count === 1 ? '' : 's'} at ${school?.name || 'your school'} asked you to renew or upgrade your StudentSpark plan so they keep their study tools.`,
          category: 'SCHOOL',
          deepLink: '/schoolAdmin/settings',
          dataJson: { type: 'SCHOOL_RENEWAL_REQUEST', schoolId, count },
          channels: { inApp: true, push: true, email: true },
          emailSubject: 'Your students asked you to renew StudentSpark',
        })
        .catch(() => {});
    }
    this.lastAdminAlert.set(schoolId, { at: now, pending: 0 });
    return { success: true, message: 'Your school has been asked to renew. Thank you!' };
  }

  /** Daily: warn students 7 days and 1 day before their school's plan ends (only if they rely on it). */
  @Cron('0 9 * * *', { timeZone: 'Africa/Lagos' })
  async remindStudentsBeforeSchoolPlanEnds() {
    if (!this.entitlements) return;
    const flags = await this.entitlements.getBillingEnforcementFlags().catch(() => null);
    if (!flags?.enforceInstitutionSubscriptions) return; // nothing to warn about during launch

    for (const days of REMINDER_DAYS) {
      const from = new Date(Date.now() + (days - 1) * DAY_MS);
      const to = new Date(Date.now() + days * DAY_MS);
      const schools = await this.prisma.school
        .findMany({
          where: { subscriptionEnd: { gt: from, lte: to }, isActive: true },
          select: { id: true, name: true, subscriptionEnd: true },
          take: 200,
        })
        .catch(() => []);
      for (const school of schools) {
        const students = await this.prisma.user.findMany({
          where: {
            role: 'STUDENT',
            isSuspended: false,
            OR: [{ schoolId: school.id }, { memberships: { some: { schoolId: school.id } } }],
            // Students with their own active paid plan keep everything; don't nag them.
            NOT: { AND: [{ plan: { not: 'free' } }, { subscriptionEnd: { gt: new Date() } }] },
          },
          select: { id: true },
          take: 2000,
        });
        const dateText = school.subscriptionEnd
          ? new Date(school.subscriptionEnd).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
          : 'soon';
        for (const s of students) {
          void this.notifications
            .dispatchNotification({
              userId: s.id,
              schoolId: school.id,
              title: days === 1 ? "⏰ Your school's plan ends tomorrow" : `Your school's plan ends in ${days} days`,
              body: `${school.name}'s StudentSpark plan ends on ${dateText}. Ask your school to renew, or get your own plan so your AI study tools keep working.`,
              category: 'FINANCE',
              deepLink: '/Plans',
              dataJson: { type: 'SCHOOL_PLAN_ENDING', schoolId: school.id, days },
              channels: { inApp: true, push: true, email: false },
            })
            .catch(() => {});
        }
        this.logger.log(`Plan-ending reminder (${days}d) sent to ${students.length} students of ${school.name}`);
      }
    }
  }
}
