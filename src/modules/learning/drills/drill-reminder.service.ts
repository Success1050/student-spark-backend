import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../../database/prisma.service.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import { lagosDate } from '../mastery.service.js';
import { addDays, liveStreak } from './drill-utils.js';

const PAGE = 500;
/** Marker row in usage_tracking: at most one reminder per student per Lagos day. */
const MARKER = 'notify:drill_reminder';
/** Students with due items but no streak are only nudged if they practised recently. */
const RECENT_DAYS = 14;

/** Daily 18:00 Lagos: gentle push when today's Spark Drill is waiting. */
@Injectable()
export class DrillReminderService {
  private readonly logger = new Logger(DrillReminderService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron('0 18 * * *', { timeZone: 'Africa/Lagos', name: 'spark-drill-reminder' })
  async sendReminders() {
    if (this.running) return { sent: 0 };
    this.running = true;
    const today = lagosDate();
    const yesterday = addDays(today, -1);
    const now = new Date();
    const recent = new Date(now.getTime() - RECENT_DAYS * 86_400_000);
    let sent = 0;
    try {
      // A: live streaks that haven't done today's drill yet (last drill was yesterday).
      // B: due review items + practised in the last two weeks.
      const seen = new Set<string>();
      const handleBatch = async (ids: string[]) => {
        const fresh = ids.filter((id) => !seen.has(id));
        fresh.forEach((id) => seen.add(id));
        if (!fresh.length) return;
        const [users, doneToday, reminded, due] = await Promise.all([
          this.prisma.user.findMany({
            where: { id: { in: fresh }, role: 'STUDENT', notifyPush: true, devicePushTokens: { some: {} } },
            select: { id: true, drillStreak: true, lastDrillDate: true },
          }),
          this.prisma.drillSession.findMany({
            where: { userId: { in: fresh }, date: today, kind: 'DAILY', completedAt: { not: null } },
            select: { userId: true },
          }),
          this.prisma.usageTracking.findMany({
            where: { userId: { in: fresh }, actionType: MARKER, actionDate: today },
            select: { userId: true },
          }),
          this.prisma.reviewItem.groupBy({
            by: ['userId'],
            where: { userId: { in: fresh }, dueAt: { lte: now } },
            _count: { _all: true },
          }),
        ]);
        const skip = new Set([...doneToday, ...reminded].map((r) => r.userId));
        const dueOf = new Map(due.map((d) => [d.userId, d._count._all]));
        for (const u of users) {
          if (skip.has(u.id) || u.lastDrillDate === today) continue;
          const streak = liveStreak(u, today);
          const dueCount = dueOf.get(u.id) || 0;
          if (streak < 1 && dueCount < 1) continue;
          // Claim first so overlapping runs never double-send.
          await this.prisma.usageTracking.create({ data: { userId: u.id, actionType: MARKER, actionDate: today, count: 1 } });
          const body =
            streak >= 1
              ? `Your 5-minute Spark Drill is ready 🔥 (streak ${streak}). Keep it going!`
              : `Your 5-minute Spark Drill is ready 🔥 ${dueCount} question${dueCount === 1 ? '' : 's'} due for review.`;
          await this.notifications.dispatchNotification({
            userId: u.id,
            title: 'Spark Drill time ⚡',
            body,
            category: 'STUDY',
            deepLink: '/drill',
            dataJson: { kind: 'SPARK_DRILL_REMINDER', date: today },
            channels: { inApp: false, push: true, email: false },
          });
          sent++;
        }
      };

      let cursor: string | undefined;
      for (;;) {
        const page = await this.prisma.user.findMany({
          where: { role: 'STUDENT', drillStreak: { gte: 1 }, lastDrillDate: yesterday },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: PAGE,
          ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        });
        if (!page.length) break;
        await handleBatch(page.map((p) => p.id));
        cursor = page[page.length - 1].id;
        if (page.length < PAGE) break;
      }

      cursor = undefined;
      for (;;) {
        const page: { userId: string }[] = await this.prisma.topicMastery.findMany({
          where: { lastPracticedAt: { gte: recent }, ...(cursor ? { userId: { gt: cursor } } : {}) },
          distinct: ['userId'],
          select: { userId: true },
          orderBy: { userId: 'asc' },
          take: PAGE,
        });
        if (!page.length) break;
        await handleBatch(page.map((p) => p.userId));
        cursor = page[page.length - 1].userId;
        if (page.length < PAGE) break;
      }
      this.logger.log(`Spark Drill reminders ${today}: ${sent} sent`);
    } catch (err: any) {
      this.logger.warn(`Spark Drill reminders failed: ${err?.message}`);
    } finally {
      this.running = false;
    }
    return { sent };
  }
}
