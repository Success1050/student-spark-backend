import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../../database/prisma.service.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import { EmailNotificationProvider } from '../../notifications/providers/email-notification.provider.js';
import { PremiumStudyService } from '../premium-study.service.js';
import { lagosDate } from '../mastery.service.js';
import {
  addDays,
  currentWeekStart,
  formatMinutes,
  isEmail,
  isYmd,
  lastCompletedWeekStart,
  liveStreak,
  mondayOf,
  weekRange,
} from './drill-utils.js';

export interface WeeklyStats {
  weekStart: string;
  weekEnd: string;
  studyMinutes: number;
  /** `focus` = focus-timer minutes (added later; older stored reports may not have it). */
  minutesBreakdown: { tasks: number; quizzes: number; drills: number; focus?: number };
  /** Focus-timer sessions this week (added later; older stored reports may not have it). */
  focusSessions?: number;
  tasksCompleted: number;
  quizzesTaken: number;
  quizAvg: number | null;
  drillsDone: number;
  drillAnswered: number;
  drillAccuracy: number | null;
  activeDays: number;
  streak: number;
  longestStreak: number;
  topicsPractised: number;
  topicsImproved: number;
  topicsMastered: number;
  biggestImprovement: { subject: string; topic: string; from: number; to: number } | null;
  weakest: { subjectKey: string; subject: string; topic: string; score: number }[];
  headline: string;
}

/** Internal snapshot of topic scores at report time, used to measure next week's improvement. */
type StoredStats = WeeklyStats & { topicScores?: Record<string, number> };

const BATCH = 100;
const MASTERED = 80;
/** One lucky answer isn't mastery. */
const MASTERED_MIN_ATTEMPTS = 3;

/**
 * Weekly study report: free for everyone in the app; the parent / guardian email copy is a
 * personal-plan perk. Monday 07:00 Lagos: reports for last week's active students.
 */
@Injectable()
export class WeeklyReportService {
  private readonly logger = new Logger(WeeklyReportService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly email: EmailNotificationProvider,
    private readonly premium: PremiumStudyService,
  ) {}

  /** Compute a week's stats from live data. */
  async compute(userId: string, weekStart: string): Promise<StoredStats> {
    const { start, end } = weekRange(weekStart);
    const [user, tasks, quizzes, drills, mastery, prev, focus] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { drillStreak: true, longestDrillStreak: true, lastDrillDate: true } }),
      this.prisma.studyTask.findMany({
        where: { userId, completed: true, completedAt: { gte: start, lt: end } },
        select: { durationMinutes: true, completedAt: true },
      }),
      this.prisma.quiz.findMany({
        where: { userId, completed: true, completedAt: { gte: start, lt: end } },
        select: { percentage: true, timeSpentSeconds: true, completedAt: true },
      }),
      this.prisma.drillSession.findMany({
        where: { userId, createdAt: { gte: start, lt: end }, answered: { gt: 0 } },
        select: { answered: true, correct: true, completedAt: true, createdAt: true },
      }),
      this.prisma.topicMastery.findMany({
        where: { userId },
        select: { subjectKey: true, subject: true, topic: true, score: true, attempts: true, lastPracticedAt: true, createdAt: true },
      }),
      this.prisma.weeklyStudyReport.findUnique({ where: { userId_weekStart: { userId, weekStart: addDays(weekStart, -7) } } }),
      this.prisma.focusSession.findMany({
        where: { userId, status: { not: 'RUNNING' }, startedAt: { gte: start, lt: end }, focusedSeconds: { gt: 0 } },
        select: { focusedSeconds: true, startedAt: true },
      }),
    ]);

    const taskMin = tasks.reduce((s, t) => s + (t.durationMinutes || 0), 0);
    const quizMin = quizzes.reduce((s, q) => s + (q.timeSpentSeconds || 0) / 60, 0);
    const drillMin = drills.reduce((s, d) => s + d.answered, 0); // ~1 minute a question
    const focusMin = focus.reduce((s, f) => s + f.focusedSeconds / 60, 0);
    const drillAnswered = drills.reduce((s, d) => s + d.answered, 0);
    const drillCorrect = drills.reduce((s, d) => s + d.correct, 0);
    const days = new Set<string>();
    for (const d of [...tasks.map((t) => t.completedAt), ...quizzes.map((q) => q.completedAt), ...drills.map((d) => d.createdAt), ...focus.map((f) => f.startedAt)]) {
      if (d) days.add(lagosDate(d));
    }

    const prevScores = ((prev?.statsJson as StoredStats | null)?.topicScores || {}) as Record<string, number>;
    const practised = mastery.filter((m) => m.attempts > 0 && m.lastPracticedAt >= start && m.lastPracticedAt < end);
    let improved = 0;
    let best: WeeklyStats['biggestImprovement'] = null;
    for (const m of practised) {
      const key = `${m.subjectKey}|${m.topic}`;
      // Topic first seen this week started from 0; otherwise compare with last week's snapshot.
      const from = key in prevScores ? prevScores[key] : m.createdAt >= start ? 0 : null;
      if (from === null) continue;
      const delta = m.score - from;
      if (delta >= 1) {
        improved += 1;
        if (!best || delta > best.to - best.from) best = { subject: m.subject, topic: m.topic, from: Math.round(from), to: Math.round(m.score) };
      }
    }
    const weakSource = practised.length ? practised : mastery.filter((m) => m.attempts > 0);
    const weakest = weakSource
      .filter((m) => m.score < 70)
      .sort((a, b) => a.score - b.score)
      .slice(0, 3)
      .map((m) => ({ subjectKey: m.subjectKey, subject: m.subject, topic: m.topic, score: Math.round(m.score) }));

    const topicScores: Record<string, number> = {};
    for (const m of [...mastery].sort((a, b) => b.lastPracticedAt.getTime() - a.lastPracticedAt.getTime()).slice(0, 400)) {
      topicScores[`${m.subjectKey}|${m.topic}`] = Math.round(m.score * 10) / 10;
    }

    const studyMinutes = Math.round(taskMin + quizMin + drillMin + focusMin);
    const quizAvg = quizzes.length ? Math.round(quizzes.reduce((s, q) => s + (q.percentage || 0), 0) / quizzes.length) : null;
    const isCurrent = weekStart === currentWeekStart();
    const stats: StoredStats = {
      weekStart,
      weekEnd: addDays(weekStart, 6),
      studyMinutes,
      minutesBreakdown: { tasks: Math.round(taskMin), quizzes: Math.round(quizMin), drills: Math.round(drillMin), focus: Math.round(focusMin) },
      focusSessions: focus.length,
      tasksCompleted: tasks.length,
      quizzesTaken: quizzes.length,
      quizAvg,
      drillsDone: drills.filter((d) => d.completedAt).length,
      drillAnswered,
      drillAccuracy: drillAnswered ? Math.round((drillCorrect / drillAnswered) * 100) : null,
      activeDays: days.size,
      // Past weeks: the streak as it stood when the week ended (the last drill fell inside it).
      streak: isCurrent ? liveStreak(user) : user?.lastDrillDate && user.lastDrillDate >= addDays(weekStart, 5) ? user.drillStreak : liveStreak(user),
      longestStreak: user?.longestDrillStreak ?? 0,
      topicsPractised: practised.length,
      topicsImproved: improved,
      topicsMastered: practised.filter((m) => m.score >= MASTERED && m.attempts >= MASTERED_MIN_ATTEMPTS).length,
      biggestImprovement: best,
      weakest,
      headline: '',
      topicScores,
    };
    stats.headline = this.headline(stats);
    return stats;
  }

  private headline(s: WeeklyStats): string {
    const parts: string[] = [];
    if (s.studyMinutes > 0) parts.push(`${formatMinutes(s.studyMinutes)} studied`);
    if (s.quizzesTaken) parts.push(`${s.quizzesTaken} quiz${s.quizzesTaken === 1 ? '' : 'zes'}${s.quizAvg !== null ? ` (${s.quizAvg}% avg)` : ''}`);
    if (s.drillsDone) parts.push(`${s.drillsDone} Spark Drill${s.drillsDone === 1 ? '' : 's'}`);
    if (s.streak > 1) parts.push(`🔥 ${s.streak}-day streak`);
    if (s.topicsMastered) parts.push(`${s.topicsMastered} topic${s.topicsMastered === 1 ? '' : 's'} mastered`);
    return parts.length ? parts.join(' · ') : 'A quiet week. A 5-minute Spark Drill is a great way to restart.';
  }

  private publicStats(s: StoredStats): WeeklyStats {
    const { topicScores: _omit, ...rest } = s;
    return rest;
  }

  /** Get (and for finished weeks, store) a report. */
  async getReport(userId: string, week?: string) {
    const current = currentWeekStart();
    let weekStart = isYmd(week) ? mondayOf(week) : current;
    if (weekStart > current) weekStart = current;
    const finished = weekStart < current;

    let stats: StoredStats;
    let sentAt: Date | null = null;
    const existing = finished
      ? await this.prisma.weeklyStudyReport.findUnique({ where: { userId_weekStart: { userId, weekStart } } })
      : null;
    if (existing) {
      stats = existing.statsJson as unknown as StoredStats;
      sentAt = existing.sentAt;
    } else {
      stats = await this.compute(userId, weekStart);
      if (finished) {
        await this.prisma.weeklyStudyReport
          .upsert({
            where: { userId_weekStart: { userId, weekStart } },
            update: {},
            create: { userId, weekStart, statsJson: stats as any },
          })
          .catch(() => undefined);
      }
    }
    const [user, tierInfo] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { reportParentEmail: true } }),
      this.premium.tierOf(userId),
    ]);
    return {
      success: true,
      weekStart,
      isCurrentWeek: !finished,
      previousWeek: addDays(weekStart, -7),
      nextWeek: finished ? addDays(weekStart, 7) : null,
      stats: this.publicStats(stats),
      sentAt,
      parentEmail: user?.reportParentEmail ?? null,
      /** The parent copy is a personal-plan perk. */
      canEmailParent: tierInfo.tier !== 'free',
      tier: tierInfo.tier,
    };
  }

  async setParentEmail(userId: string, raw: unknown) {
    const value = raw === null || raw === undefined || String(raw).trim() === '' ? null : String(raw).trim().toLowerCase();
    if (value !== null && !isEmail(value)) throw new BadRequestException('Please enter a valid email address.');
    const tierInfo = await this.premium.tierOf(userId);
    await this.prisma.user.update({ where: { id: userId }, data: { reportParentEmail: value } });
    return {
      success: true,
      parentEmail: value,
      canEmailParent: tierInfo.tier !== 'free',
      message:
        value === null
          ? 'Parent copy turned off.'
          : tierInfo.tier !== 'free'
            ? `Every Monday, a copy of your weekly report will go to ${value}.`
            : 'Saved. Parent copies are sent on a personal plan (Premium or Pro Scholar).',
    };
  }

  // ───────────────────────────── sending ─────────────────────────────

  private parentEmailHtml(studentName: string, s: WeeklyStats) {
    const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
    const lines = [
      `Here is ${esc(studentName)}'s StudentSpark summary for ${s.weekStart} to ${s.weekEnd}:`,
      '',
      `• Study time: <b>${formatMinutes(s.studyMinutes)}</b> (active ${s.activeDays} of 7 days)`,
      `• Quizzes taken: <b>${s.quizzesTaken}</b>${s.quizAvg !== null ? ` (average <b>${s.quizAvg}%</b>)` : ''}`,
      `• Spark Drills completed: <b>${s.drillsDone}</b>${s.drillAccuracy !== null ? ` (${s.drillAccuracy}% correct)` : ''}`,
      `• Daily drill streak: <b>${s.streak} day${s.streak === 1 ? '' : 's'}</b>`,
      `• Topics improved: <b>${s.topicsImproved}</b> · mastered (80%+): <b>${s.topicsMastered}</b>`,
    ];
    if (s.biggestImprovement) {
      const b = s.biggestImprovement;
      lines.push('', `📈 Biggest improvement: <b>${esc(b.topic)}</b> (${esc(b.subject)}) ${b.from}% → ${b.to}%`);
    }
    if (s.weakest.length) {
      lines.push('', `Topics to keep practising: ${s.weakest.map((w) => `<b>${esc(w.topic)}</b> (${w.score}%)`).join(', ')}`);
    }
    lines.push('', `<span style="font-size:12px;color:#94a3b8;">You get this email because ${esc(studentName)} added your address in the StudentSpark app. They can turn it off at any time.</span>`);
    return this.email.buildBrandedEmailHtml({
      title: `${esc(studentName)}'s study week`,
      body: lines.join('\n'),
      category: 'WEEKLY REPORT',
    });
  }

  /** Create (if needed) and send one student's report for a finished week. Idempotent. */
  async sendForUser(userId: string, weekStart: string): Promise<'sent' | 'skipped'> {
    const existing = await this.prisma.weeklyStudyReport.findUnique({ where: { userId_weekStart: { userId, weekStart } } });
    if (existing?.sentAt) return 'skipped';
    const stats = existing ? (existing.statsJson as unknown as StoredStats) : await this.compute(userId, weekStart);
    const row = await this.prisma.weeklyStudyReport.upsert({
      where: { userId_weekStart: { userId, weekStart } },
      update: {},
      create: { userId, weekStart, statsJson: stats as any },
    });
    // Claim before sending so overlapping runs never send twice.
    const claim = await this.prisma.weeklyStudyReport.updateMany({ where: { id: row.id, sentAt: null }, data: { sentAt: new Date() } });
    if (claim.count === 0) return 'skipped';

    const s = this.publicStats(stats);
    await this.notifications.dispatchNotification({
      userId,
      title: 'Your week in StudentSpark 📊',
      body: `Your week: ${s.headline}`,
      category: 'STUDY',
      deepLink: `/weekly-report?week=${weekStart}`,
      dataJson: { kind: 'WEEKLY_REPORT', weekStart },
      channels: { inApp: true, push: true, email: false },
    });

    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { reportParentEmail: true, fullName: true, username: true } });
    if (user?.reportParentEmail && isEmail(user.reportParentEmail)) {
      const tierInfo = await this.premium.tierOf(userId).catch(() => null);
      if (tierInfo && tierInfo.tier !== 'free') {
        const name = String(user.fullName || user.username || 'Your child').split(' ')[0] || 'Your child';
        await this.email
          .sendEmail({
            to: user.reportParentEmail,
            subject: `${name}'s StudentSpark week: ${formatMinutes(s.studyMinutes)} studied`,
            html: this.parentEmailHtml(name, s),
          })
          .catch((e: any) => this.logger.warn(`parent email failed for ${userId}: ${e?.message}`));
      }
    }
    return 'sent';
  }

  /** Students with any study activity in the week. */
  private async activeStudentIds(weekStart: string): Promise<string[]> {
    const { start, end } = weekRange(weekStart);
    const [tasks, quizzes, drills, mastery, focus] = await Promise.all([
      this.prisma.studyTask.findMany({ where: { completed: true, completedAt: { gte: start, lt: end } }, distinct: ['userId'], select: { userId: true } }),
      this.prisma.quiz.findMany({ where: { completed: true, completedAt: { gte: start, lt: end } }, distinct: ['userId'], select: { userId: true } }),
      this.prisma.drillSession.findMany({ where: { createdAt: { gte: start, lt: end } }, distinct: ['userId'], select: { userId: true } }),
      this.prisma.topicMastery.findMany({ where: { lastPracticedAt: { gte: start, lt: end } }, distinct: ['userId'], select: { userId: true } }),
      this.prisma.focusSession.findMany({ where: { startedAt: { gte: start, lt: end }, focusedSeconds: { gt: 0 } }, distinct: ['userId'], select: { userId: true } }),
    ]);
    return Array.from(new Set([...tasks, ...quizzes, ...drills, ...mastery, ...focus].map((r) => r.userId)));
  }

  /** Monday 07:00 Lagos: last week's reports. */
  @Cron('0 7 * * 1', { timeZone: 'Africa/Lagos', name: 'weekly-study-report' })
  async sendWeeklyReports(weekStart = lastCompletedWeekStart()) {
    if (this.running) return { sent: 0, skipped: 0 };
    this.running = true;
    let sent = 0;
    let skipped = 0;
    try {
      const candidates = await this.activeStudentIds(weekStart);
      for (let i = 0; i < candidates.length; i += BATCH) {
        const batch = candidates.slice(i, i + BATCH);
        const students = await this.prisma.user.findMany({
          where: { id: { in: batch }, role: 'STUDENT' },
          select: { id: true },
        });
        for (const s of students) {
          try {
            (await this.sendForUser(s.id, weekStart)) === 'sent' ? sent++ : skipped++;
          } catch (err: any) {
            skipped++;
            this.logger.warn(`weekly report failed for ${s.id}: ${err?.message}`);
          }
        }
      }
      this.logger.log(`Weekly study reports ${weekStart}: sent ${sent}, skipped ${skipped}`);
    } finally {
      this.running = false;
    }
    return { sent, skipped };
  }
}
