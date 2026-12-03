import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { MasteryService } from '../mastery.service.js';
import { addDays, currentWeekStart, lagosMidnight, weekRange } from '../drills/drill-utils.js';

export interface WeeklyAggregate {
  weekStart: string;
  focusMinutes: number;
  focusSessions: number;
  drillsCompleted: number;
  quizzesCompleted: number;
  /** Average readiness across practised subjects (null = nothing practised yet). */
  readinessAvg: number | null;
}

/** Only aggregates: never notes, answers or question content. */
@Injectable()
export class StudyStatsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mastery: MasteryService,
  ) {}

  thisWeek() {
    const weekStart = currentWeekStart();
    return { weekStart, ...weekRange(weekStart) };
  }

  async focusSecondsByUser(userIds: string[], start: Date, end: Date): Promise<Map<string, { seconds: number; sessions: number }>> {
    const out = new Map<string, { seconds: number; sessions: number }>();
    if (!userIds.length) return out;
    const rows = await this.prisma.focusSession.groupBy({
      by: ['userId'],
      where: { userId: { in: userIds }, startedAt: { gte: start, lt: end }, focusedSeconds: { gt: 0 } },
      _sum: { focusedSeconds: true },
      _count: { _all: true },
    });
    for (const r of rows) out.set(r.userId, { seconds: r._sum.focusedSeconds || 0, sessions: r._count._all });
    return out;
  }

  /** Focus minutes for each day (Mon..Sun) of the Lagos week starting `weekStart`. */
  async focusMinutesPerDay(userId: string, weekStart: string) {
    const { start, end } = weekRange(weekStart);
    const sessions = await this.prisma.focusSession.findMany({
      where: { userId, startedAt: { gte: start, lt: end }, focusedSeconds: { gt: 0 } },
      select: { startedAt: true, focusedSeconds: true },
    });
    const days = Array.from({ length: 7 }, (_, i) => ({ date: addDays(weekStart, i), minutes: 0 }));
    const seconds = new Array<number>(7).fill(0);
    for (const s of sessions) {
      for (let i = 6; i >= 0; i--) {
        if (s.startedAt >= lagosMidnight(days[i].date)) {
          seconds[i] += s.focusedSeconds;
          break;
        }
      }
    }
    days.forEach((d, i) => (d.minutes = Math.round(seconds[i] / 60)));
    return days;
  }

  async readinessAvg(userId: string): Promise<number | null> {
    const r = await this.mastery.readiness(userId);
    const practised = r.subjects.filter((s) => s.topicsPractised > 0);
    if (!practised.length) return null;
    return Math.round(practised.reduce((s, x) => s + x.readiness, 0) / practised.length);
  }

  /** This-week aggregates for several users at once. */
  async weeklyAggregates(userIds: string[]): Promise<Map<string, WeeklyAggregate>> {
    const { weekStart, start, end } = this.thisWeek();
    const [focus, drills, quizzes, readiness] = await Promise.all([
      this.focusSecondsByUser(userIds, start, end),
      userIds.length
        ? this.prisma.drillSession.groupBy({
            by: ['userId'],
            where: { userId: { in: userIds }, completedAt: { gte: start, lt: end } },
            _count: { _all: true },
          })
        : Promise.resolve([]),
      userIds.length
        ? this.prisma.quiz.groupBy({
            by: ['userId'],
            where: { userId: { in: userIds }, completed: true, completedAt: { gte: start, lt: end } },
            _count: { _all: true },
          })
        : Promise.resolve([]),
      Promise.all(userIds.map(async (id) => [id, await this.readinessAvg(id).catch(() => null)] as const)),
    ]);
    const drillMap = new Map(drills.map((d) => [d.userId, d._count._all]));
    const quizMap = new Map(quizzes.map((q) => [q.userId, q._count._all]));
    const readyMap = new Map(readiness);
    const out = new Map<string, WeeklyAggregate>();
    for (const id of userIds) {
      const f = focus.get(id);
      out.set(id, {
        weekStart,
        focusMinutes: Math.round((f?.seconds || 0) / 60),
        focusSessions: f?.sessions || 0,
        drillsCompleted: drillMap.get(id) || 0,
        quizzesCompleted: quizMap.get(id) || 0,
        readinessAvg: readyMap.get(id) ?? null,
      });
    }
    return out;
  }
}
