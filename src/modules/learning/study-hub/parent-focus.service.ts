import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { PremiumStudyService } from '../premium-study.service.js';
import { MasteryService } from '../mastery.service.js';
import { StudyStatsService } from './study-stats.service.js';

/** Parent account: weekly focus time, drills and readiness for each linked child (personal-plan perk). */
@Injectable()
export class ParentFocusService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly premium: PremiumStudyService,
    private readonly mastery: MasteryService,
    private readonly stats: StudyStatsService,
  ) {}

  async childrenFocus(userId: string) {
    const [user, links] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { role: true } }),
      this.prisma.parentChildLink.findMany({
        where: { parentId: userId },
        include: { student: { select: { id: true, fullName: true, avatarUrl: true, schoolId: true } } },
        orderBy: { createdAt: 'asc' },
        take: 20,
      }),
    ]);
    if (!user) throw new ForbiddenException('Please sign in.');
    if (String(user.role) !== 'PARENT' && !links.length) {
      throw new ForbiddenException('This view is for parent accounts with linked children.');
    }

    const { weekStart } = this.stats.thisWeek();
    const children = await Promise.all(
      links.map(async (link) => {
        const child = link.student;
        const base = { studentId: child.id, name: child.fullName || 'Your child', avatarUrl: child.avatarUrl, relationship: link.relationship };
        const tier = await this.premium.tierOf(child.id).catch(() => null);
        const unlocked = Boolean(tier && (tier.unlimited || tier.tier === 'premium' || tier.tier === 'pro'));
        if (!unlocked) {
          return {
            ...base,
            locked: true as const,
            reason: tier?.isSchoolStudent
              ? "Study focus tracking is a personal-plan perk. School plans don't include it. Your child can upgrade to a personal Premium or Pro plan in the app."
              : 'Study focus tracking is a personal-plan perk. It unlocks when your child is on a Premium or Pro plan.',
          };
        }
        const [days, agg, readiness] = await Promise.all([
          this.stats.focusMinutesPerDay(child.id, weekStart),
          this.stats.weeklyAggregates([child.id]),
          this.mastery.readiness(child.id),
        ]);
        const week = agg.get(child.id);
        const practised = readiness.subjects.filter((s) => s.topicsPractised > 0);
        return {
          ...base,
          locked: false as const,
          focusMinutesTotal: days.reduce((t, d) => t + d.minutes, 0),
          focusByDay: days,
          focusSessions: week?.focusSessions ?? 0,
          drillsCompleted: week?.drillsCompleted ?? 0,
          quizzesCompleted: week?.quizzesCompleted ?? 0,
          readinessAvg: week?.readinessAvg ?? null,
          subjects: practised.slice(0, 6).map((s) => ({ subject: s.subject, examCode: s.examCode, readiness: s.readiness })),
        };
      }),
    );
    return { success: true, weekStart, children };
  }
}
