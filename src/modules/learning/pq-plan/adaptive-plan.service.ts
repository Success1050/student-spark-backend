import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { StudyTask } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import { PremiumStudyService } from '../premium-study.service.js';
import {
  addDays,
  dayStart,
  daysBetween,
  DEFAULT_START_MIN,
  deepLinkForTask,
  formatClock,
  lagosDay,
  lagosInstant,
  lagosMinutesOf,
  parseExamDay,
  STUDY_TASK_LINK_TYPES,
  StudyTaskLinkType,
} from './study-plan-links.util.js';
import { markStudyTasksChanged, studyTasksVersion } from '../../../common/utils/study-task-signal.js';

/** A task is moved at most this many times; after that it is flagged for the student. */
export const MAX_RESCHEDULES = 3;
const DEFAULT_DAY_CAPACITY_MIN = 4 * 60;
const MAX_LOOKAHEAD_DAYS = 60;

interface Interval {
  start: number;
  end: number;
}

interface Move {
  task: StudyTask;
  fromDay: string;
  toDay: string;
  startMin: number;
}

const metaOf = (t: { linkMeta: unknown }) =>
  (t.linkMeta && typeof t.linkMeta === 'object' && !Array.isArray(t.linkMeta) ? t.linkMeta : {}) as Record<string, any>;

/** Legacy generated tasks were saved with startTime == endTime == creation time (no real slot). */
const hasRealTime = (t: { startTime: Date; endTime: Date }) => t.startTime.getTime() !== t.endTime.getTime();

/**
 * Adaptive study plan: moves missed tasks to the next free slots (auto nightly for personal-plan users,
 * on demand for others), 10-minute-before reminders and the plan overview / countdown.
 */
@Injectable()
export class AdaptivePlanService {
  private readonly logger = new Logger(AdaptivePlanService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly premium: PremiumStudyService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Personal plan (premium/pro) or unlimited (free launch / admin) => automatic nightly rescheduling. */
  async autoRescheduleInfo(userId: string) {
    const t = await this.premium.tierOf(userId);
    return { auto: t.unlimited || t.tier !== 'free', tier: t.tier, unlimited: t.unlimited };
  }

  private taskView(t: StudyTask, today: string) {
    const day = t.date.toISOString().slice(0, 10);
    const missed = !t.completed && day < today;
    return {
      id: t.id,
      studyPlanId: t.studyPlanId,
      title: t.title,
      topic: t.topic,
      courseCode: t.courseCode,
      color: t.color,
      date: day,
      startTime: hasRealTime(t) ? t.startTime.toISOString() : null,
      endTime: hasRealTime(t) ? t.endTime.toISOString() : null,
      timeLabel: hasRealTime(t) ? formatClock(lagosMinutesOf(t.startTime)) : null,
      durationMinutes: t.durationMinutes,
      completed: t.completed,
      linkType: t.linkType,
      linkId: t.linkId,
      linkMeta: metaOf(t),
      deepLink: t.linkType ? deepLinkForTask(t) : null,
      rescheduled: t.rescheduleCount > 0,
      rescheduleCount: t.rescheduleCount,
      rescheduledFrom: t.rescheduledFrom ? t.rescheduledFrom.toISOString().slice(0, 10) : null,
      missed,
      needsAttention: missed && t.rescheduleCount >= MAX_RESCHEDULES,
    };
  }

  // ---------------------------------------------------------------------------
  // Overview / countdown
  // ---------------------------------------------------------------------------

  async overview(userId: string) {
    if (!userId) throw new ForbiddenException('Please sign in.');
    const now = new Date();
    const today = lagosDay(now);
    const plan = await this.prisma.studyPlan.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, planName: true, examDate: true, endDate: true, studyProgress: true, hoursPerDay: true },
    });
    const examDay = plan ? parseExamDay(plan.examDate) || plan.endDate.toISOString().slice(0, 10) : null;

    // Week = Monday..Sunday (Lagos).
    const dow = (dayStart(today).getUTCDay() + 6) % 7;
    const weekStart = addDays(today, -dow);
    const weekEnd = addDays(weekStart, 6);

    const [todayTasks, weekTasks, missed, info] = await Promise.all([
      this.prisma.studyTask.findMany({
        where: { userId, date: dayStart(today) },
        orderBy: [{ startTime: 'asc' }, { createdAt: 'asc' }],
      }),
      this.prisma.studyTask.findMany({
        where: { userId, date: { gte: dayStart(weekStart), lte: dayStart(weekEnd) } },
        select: { completed: true },
      }),
      this.prisma.studyTask.findMany({
        where: { userId, completed: false, isManualSession: false, studyPlanId: { not: null }, date: { lt: dayStart(today) } },
        orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
        take: 50,
      }),
      this.autoRescheduleInfo(userId),
    ]);
    const smartRebuildAvailable = await this.hasSmartPlanData(userId, Boolean(plan));

    const weekDone = weekTasks.filter((t) => t.completed).length;
    const stuck = missed.filter((t) => t.rescheduleCount >= MAX_RESCHEDULES);
    const sorted = todayTasks.map((t) => this.taskView(t, today));
    const nowMin = lagosMinutesOf(now);
    const missedDays = new Set(missed.map((t) => t.date.toISOString().slice(0, 10))).size;
    const daysToExam = examDay ? daysBetween(today, examDay) : null;
    // Catch-up (compress missed work before the exam) once the student has fallen behind.
    const catchUpSuggested =
      Boolean(plan) &&
      missed.length > 0 &&
      (missedDays >= 2 || missed.length >= 3 || (daysToExam !== null && daysToExam >= 0 && daysToExam <= 14));
    const nextTask =
      sorted.find((t) => !t.completed && t.startTime && lagosMinutesOf(new Date(t.startTime)) >= nowMin) ||
      sorted.find((t) => !t.completed) ||
      null;

    return {
      success: true,
      today,
      plan: plan
        ? {
            id: plan.id,
            planName: plan.planName,
            examDate: plan.examDate,
            examDay,
            daysToExam,
            progress: plan.studyProgress,
          }
        : null,
      todayTasks: sorted,
      nextTask,
      week: {
        start: weekStart,
        end: weekEnd,
        total: weekTasks.length,
        completed: weekDone,
        percent: weekTasks.length ? Math.round((weekDone / weekTasks.length) * 100) : 0,
      },
      missedCount: missed.length,
      reschedulableCount: missed.length - stuck.length,
      needsAttentionCount: stuck.length,
      missedTasks: missed.slice(0, 10).map((t) => this.taskView(t, today)),
      autoReschedule: info.auto,
      rescheduleMode: info.auto ? 'auto' : 'manual',
      tier: info.tier,
      missedDays,
      catchUpSuggested,
      /** Catch-up is free for personal-plan / unlimited users (else 'smart_reschedule'). */
      catchUpFree: info.auto,
      smartRebuildAvailable,
    };
  }

  /** Is there anything a smart rebuild can plan around (practice, exam tracks, subjects, notes or a plan)? */
  private async hasSmartPlanData(userId: string, hasPlan: boolean) {
    if (hasPlan) return true;
    const [m, e, s, n] = await Promise.all([
      this.prisma.topicMastery.count({ where: { userId } }),
      this.prisma.examTrackEnrollment.count({ where: { userId } }),
      this.prisma.studySubject.count({ where: { userId } }),
      this.prisma.note.count({ where: { userId } }),
    ]).catch(() => [0, 0, 0, 0]);
    return m + e + s + n > 0;
  }

  // ---------------------------------------------------------------------------
  // Rescheduling
  // ---------------------------------------------------------------------------

  /** Manual "reschedule my missed tasks". Free for auto users; others use 'smart_reschedule'. */
  async manualReschedule(userId: string) {
    if (!userId) throw new ForbiddenException('Please sign in.');
    const today = lagosDay();
    const pending = await this.prisma.studyTask.count({
      where: {
        userId,
        completed: false,
        isManualSession: false,
        studyPlanId: { not: null },
        date: { lt: dayStart(today) },
        rescheduleCount: { lt: MAX_RESCHEDULES },
      },
    });
    if (!pending) return { success: true, moved: 0, flagged: 0, moves: [], creditsSpent: 0, message: 'No missed tasks to move.' };

    const info = await this.autoRescheduleInfo(userId);
    let usageId: string | null = null;
    let creditsSpent = 0;
    if (!info.auto) {
      const used = await this.premium.consume(userId, 'smart_reschedule');
      usageId = used.usageId;
      creditsSpent = used.creditsSpent;
    }
    try {
      const res = await this.rescheduleUser(userId);
      if (!res.moved && usageId) {
        await this.premium.rollback(usageId);
        creditsSpent = 0;
      }
      return { success: true, ...res, creditsSpent };
    } catch (err) {
      await this.premium.rollback(usageId);
      this.logger.warn(`manual reschedule failed for ${userId}: ${(err as Error)?.message}`);
      throw new BadRequestException('Could not reschedule your tasks. You were not charged — please try again.');
    }
  }

  /**
   * Moves incomplete tasks from past days to the next free slots: same time of day, later days when a
   * day is full (plan hours/day) or the slot is taken. Never past the exam day when it is known.
   */
  async rescheduleUser(userId: string, now = new Date()) {
    const today = lagosDay(now);
    const nowMin = lagosMinutesOf(now);
    const missed = await this.prisma.studyTask.findMany({
      where: {
        userId,
        completed: false,
        isManualSession: false,
        studyPlanId: { not: null },
        date: { lt: dayStart(today) },
      },
      orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
      take: 300,
    });
    const toMove = missed.filter((t) => t.rescheduleCount < MAX_RESCHEDULES);
    const flagged = missed.length - toMove.length;
    if (!toMove.length) return { moved: 0, flagged, moves: [] as Array<{ id: string; title: string; from: string; to: string; time: string }> };

    const planIds = [...new Set(toMove.map((t) => t.studyPlanId!))];
    const plans = await this.prisma.studyPlan.findMany({
      where: { id: { in: planIds } },
      select: { id: true, examDate: true, endDate: true, hoursPerDay: true, startDate: true, planJson: true },
    });
    const planById = new Map(plans.map((p) => [p.id, p]));

    // Current load from today onwards (all tasks, manual sessions included).
    const upcoming = await this.prisma.studyTask.findMany({
      where: { userId, date: { gte: dayStart(today) } },
      select: { date: true, startTime: true, endTime: true, durationMinutes: true },
    });
    const used = new Map<string, number>();
    const slots = new Map<string, Interval[]>();
    const occupy = (day: string, minutes: number, interval?: Interval) => {
      used.set(day, (used.get(day) || 0) + minutes);
      if (interval) slots.set(day, [...(slots.get(day) || []), interval]);
    };
    for (const u of upcoming) {
      const day = u.date.toISOString().slice(0, 10);
      const start = lagosMinutesOf(u.startTime);
      occupy(day, u.durationMinutes, hasRealTime(u) ? { start, end: start + u.durationMinutes } : undefined);
    }

    const moves: Move[] = [];
    for (const t of toMove) {
      const plan = planById.get(t.studyPlanId!);
      const capacity = plan?.hoursPerDay ? Math.max(30, Math.round(plan.hoursPerDay * 60)) : DEFAULT_DAY_CAPACITY_MIN;
      const examDay = plan ? parseExamDay(plan.examDate) || plan.endDate.toISOString().slice(0, 10) : null;
      const dur = Math.max(10, t.durationMinutes || 60);
      let startMin = hasRealTime(t) ? lagosMinutesOf(t.startTime) : DEFAULT_START_MIN;
      if (startMin + dur > 24 * 60) startMin = 24 * 60 - dur;

      const horizon =
        examDay && examDay > today ? Math.min(MAX_LOOKAHEAD_DAYS, daysBetween(today, examDay)) : 14;
      const candidates: string[] = [];
      for (let i = 0; i < Math.max(1, horizon); i++) {
        if (i === 0 && startMin < nowMin + 5) continue; // that time has passed today
        candidates.push(addDays(today, i));
      }
      if (!candidates.length) candidates.push(addDays(today, 1));

      const fits = (day: string) =>
        (used.get(day) || 0) + dur <= capacity &&
        !(slots.get(day) || []).some((s) => s.start < startMin + dur && startMin < s.end);
      let toDay = candidates.find(fits);
      if (!toDay) {
        // Every day is full before the exam: use the least-loaded day (the student still sees it).
        toDay = candidates.reduce((best, d) => ((used.get(d) || 0) < (used.get(best) || 0) ? d : best), candidates[0]);
      }
      occupy(toDay, dur, { start: startMin, end: startMin + dur });
      moves.push({ task: t, fromDay: t.date.toISOString().slice(0, 10), toDay, startMin });
    }

    for (const m of moves) {
      const plan = planById.get(m.task.studyPlanId!);
      const planStartDay = plan ? plan.startDate.toISOString().slice(0, 10) : m.toDay;
      markStudyTasksChanged();
      await this.prisma.studyTask.update({
        where: { id: m.task.id },
        data: {
          date: dayStart(m.toDay),
          startTime: lagosInstant(m.toDay, m.startMin),
          endTime: lagosInstant(m.toDay, m.startMin + (m.task.durationMinutes || 60)),
          dayNumber: Math.max(1, daysBetween(planStartDay, m.toDay) + 1),
          rescheduledFrom: m.task.rescheduledFrom ?? m.task.date,
          rescheduleCount: { increment: 1 },
          reminderSentAt: null,
        },
      });
    }

    // Keep planJson (used by the existing plan screen / older app versions) in step.
    for (const plan of plans) {
      const planMoves = moves.filter((m) => m.task.studyPlanId === plan.id);
      if (planMoves.length) await this.movePlanJsonTasks(plan.id, plan.planJson, planMoves).catch(() => undefined);
    }

    return {
      moved: moves.length,
      flagged,
      moves: moves.map((m) => ({
        id: m.task.id,
        title: m.task.topic || m.task.title,
        from: m.fromDay,
        to: m.toDay,
        time: formatClock(m.startMin),
      })),
    };
  }

  private async movePlanJsonTasks(planId: string, planJson: unknown, moves: Move[]) {
    const pj = (planJson && typeof planJson === 'object' ? planJson : {}) as { days?: any[] };
    if (!Array.isArray(pj.days)) return;
    const days = pj.days.map((d) => ({ ...d, tasks: Array.isArray(d.tasks) ? [...d.tasks] : [] }));
    let changed = false;
    for (const m of moves) {
      const planTaskId = metaOf(m.task).planTaskId;
      if (!planTaskId) continue;
      let found: any = null;
      for (const d of days) {
        const idx = d.tasks.findIndex((x: any) => String(x?.id) === String(planTaskId));
        if (idx >= 0) {
          found = d.tasks.splice(idx, 1)[0];
          break;
        }
      }
      if (!found) continue;
      let target = days.find((d) => d.date === m.toDay);
      if (!target) {
        target = {
          date: m.toDay,
          day_name: dayStart(m.toDay).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }),
          day_number: 0,
          daily_goal: 'Catch up on missed tasks',
          daily_focus: 'Rescheduled tasks',
          total_tasks: 0,
          is_break_day: false,
          break_reminders: [],
          estimated_hours: 0,
          tasks: [],
        };
        days.push(target);
      }
      target.tasks.push({
        ...found,
        suggested_time: formatClock(m.startMin),
        rescheduled_from: found.rescheduled_from || m.fromDay,
        completed: false,
      });
      changed = true;
    }
    if (!changed) return;
    days.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    days.forEach((d, i) => {
      d.day_number = i + 1;
      d.total_tasks = d.tasks.length;
    });
    await this.prisma.studyPlan.update({
      where: { id: planId },
      data: { planJson: { ...pj, days } as unknown as object },
    });
  }

  /** 00:30 Lagos: auto-reschedule for personal-plan (or unlimited) users. */
  @Cron('30 0 * * *', { timeZone: 'Africa/Lagos', name: 'adaptive-plan-nightly-reschedule' })
  async nightlyReschedule() {
    try {
      const today = lagosDay();
      const rows = await this.prisma.studyTask.findMany({
        where: {
          completed: false,
          isManualSession: false,
          studyPlanId: { not: null },
          date: { lt: dayStart(today) },
          rescheduleCount: { lt: MAX_RESCHEDULES },
        },
        distinct: ['userId'],
        select: { userId: true },
        take: 2000,
      });
      let users = 0;
      let moved = 0;
      for (const { userId } of rows) {
        try {
          const info = await this.autoRescheduleInfo(userId);
          if (!info.auto) continue;
          const res = await this.rescheduleUser(userId);
          if (!res.moved) continue;
          users += 1;
          moved += res.moved;
          void this.notifications.dispatchNotification({
            userId,
            title: '🗓️ Your plan adjusted itself',
            body: `${res.moved} missed task${res.moved === 1 ? ' was' : 's were'} moved to your next free slots.${
              res.flagged ? ` ${res.flagged} task${res.flagged === 1 ? '' : 's'} need your attention.` : ''
            }`,
            category: 'STUDY',
            deepLink: '/(main)/studyPlan',
            channels: { inApp: true, push: false, email: false },
          });
        } catch (err) {
          this.logger.warn(`nightly reschedule failed for ${userId}: ${(err as Error)?.message}`);
        }
      }
      if (moved) this.logger.log(`Nightly reschedule: moved ${moved} task(s) for ${users} user(s)`);
    } catch (err) {
      this.logger.warn(`Nightly reschedule cron failed: ${String(err)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Reminders
  // ---------------------------------------------------------------------------

  /** Every 10 min: push for tasks starting in the next 10-20 minutes (once per task). */
  // Skip DB polling until the next task is near (lets Neon scale to zero between reminders).
  private nextReminderCheckAt = 0;
  private reminderSeenVersion = -1;

  @Cron('*/10 * * * *', { name: 'adaptive-plan-task-reminders' })
  async sendStartingSoonReminders(now = new Date()) {
    const version = studyTasksVersion();
    if (version === this.reminderSeenVersion && now.getTime() < this.nextReminderCheckAt) return 0;
    this.reminderSeenVersion = version;
    try {
      const from = new Date(now.getTime() + 10 * 60_000);
      const to = new Date(now.getTime() + 20 * 60_000);
      const due = await this.prisma.studyTask.findMany({
        where: { completed: false, reminderSentAt: null, startTime: { gte: from, lt: to } },
        take: 1000,
      });
      let sent = 0;
      for (const t of due) {
        if (!hasRealTime(t)) continue;
        // Claim first so overlapping runs / instances never double-send.
        const claim = await this.prisma.studyTask.updateMany({
          where: { id: t.id, reminderSentAt: null },
          data: { reminderSentAt: new Date() },
        });
        if (!claim.count) continue;
        const name = t.topic && t.topic !== t.title ? `${t.topic} (${t.title})` : t.topic || t.title;
        void this.notifications.dispatchNotification({
          userId: t.userId,
          title: `⏰ Starting in 10 min: ${name}`.slice(0, 120),
          body: t.linkType ? 'Tap to open your study material.' : 'Tap to open your study plan.',
          category: 'STUDY',
          deepLink: deepLinkForTask(t),
          channels: { inApp: false, push: true, email: false },
        });
        sent += 1;
      }
      // Next time worth looking: 20 min before the next pending task, re-checking at least hourly.
      const next = await this.prisma.studyTask.findFirst({
        where: { completed: false, reminderSentAt: null, startTime: { gte: to } },
        orderBy: { startTime: 'asc' },
        select: { startTime: true },
      });
      const hourLater = now.getTime() + 60 * 60_000;
      const nextDue = next?.startTime ? next.startTime.getTime() - 20 * 60_000 : hourLater;
      this.nextReminderCheckAt = Math.min(nextDue, hourLater);
      return sent;
    } catch (err) {
      this.logger.warn(`Task reminder cron failed: ${String(err)}`);
      return 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Task actions
  // ---------------------------------------------------------------------------

  private async ownTask(userId: string, taskId: string) {
    if (!userId) throw new ForbiddenException('Please sign in.');
    const task = await this.prisma.studyTask.findFirst({ where: { id: taskId, userId } });
    if (!task) throw new NotFoundException('Task not found.');
    return task;
  }

  async setLink(
    userId: string,
    taskId: string,
    dto: { linkType?: string | null; linkId?: string | null; linkMeta?: Record<string, unknown> | null },
  ) {
    const task = await this.ownTask(userId, taskId);
    const keep: Record<string, unknown> = {};
    const planTaskId = metaOf(task).planTaskId;
    if (planTaskId) keep.planTaskId = planTaskId;

    const type = dto?.linkType ? (String(dto.linkType).toUpperCase() as StudyTaskLinkType) : null;
    if (type && !STUDY_TASK_LINK_TYPES.includes(type)) {
      throw new BadRequestException(`linkType must be one of ${STUDY_TASK_LINK_TYPES.join(', ')} or null.`);
    }
    const linkId = dto?.linkId ? String(dto.linkId) : null;
    const rawMeta = dto?.linkMeta && typeof dto.linkMeta === 'object' && !Array.isArray(dto.linkMeta) ? dto.linkMeta : {};
    const meta: Record<string, unknown> = { ...keep };
    for (const k of ['examCode', 'subject', 'topic', 'subjectKey', 'noteTitle', 'title']) {
      if (rawMeta[k] !== undefined && rawMeta[k] !== null) meta[k] = String(rawMeta[k]).slice(0, 160);
    }

    if (type === 'NOTE' || type === 'QUIZ' || type === 'PAST_QUESTION') {
      if (!linkId) throw new BadRequestException('linkId is required for this link type.');
      const ok =
        type === 'NOTE'
          ? await this.prisma.note.findFirst({ where: { id: linkId, userId }, select: { id: true } })
          : type === 'QUIZ'
            ? await this.prisma.quiz.findFirst({ where: { id: linkId, userId }, select: { id: true } })
            : await this.findAccessiblePq(userId, linkId);
      if (!ok) throw new NotFoundException('The item to link was not found.');
    }
    if (type === 'EXAM_TOPIC' && (!meta.examCode || !meta.subject)) {
      throw new BadRequestException('EXAM_TOPIC links need linkMeta.examCode and linkMeta.subject.');
    }

    markStudyTasksChanged();
    const updated = await this.prisma.studyTask.update({
      where: { id: task.id },
      data: {
        linkType: type,
        linkId: type && type !== 'DRILL' && type !== 'EXAM_TOPIC' ? linkId : null,
        linkMeta: meta as object,
      },
    });
    return { success: true, task: this.taskView(updated, lagosDay()) };
  }

  private async findAccessiblePq(userId: string, id: string) {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { schoolId: true } });
    return this.prisma.pastQuestion.findFirst({
      where: { id, OR: [{ userId }, ...(u?.schoolId ? [{ schoolId: u.schoolId }] : [])] },
      select: { id: true },
    });
  }

  /** Mark a StudyTask done / not done; mirrors the change into planJson + plan progress. */
  async setCompleted(userId: string, taskId: string, completed: boolean) {
    const task = await this.ownTask(userId, taskId);
    markStudyTasksChanged();
    const updated = await this.prisma.studyTask.update({
      where: { id: task.id },
      data: { completed, completedAt: completed ? new Date() : null },
    });
    const planTaskId = metaOf(task).planTaskId;
    if (task.studyPlanId && planTaskId) {
      const plan = await this.prisma.studyPlan.findUnique({ where: { id: task.studyPlanId } });
      const pj = (plan?.planJson && typeof plan.planJson === 'object' ? plan.planJson : null) as { days?: any[] } | null;
      if (plan && pj && Array.isArray(pj.days)) {
        let total = 0;
        let done = 0;
        const days = pj.days.map((d) => ({
          ...d,
          tasks: (Array.isArray(d.tasks) ? d.tasks : []).map((x: any) => {
            const next = String(x?.id) === String(planTaskId) ? { ...x, completed } : x;
            total += 1;
            if (next?.completed) done += 1;
            return next;
          }),
        }));
        const progress = total ? Math.round((done / total) * 100) : 0;
        await this.prisma.studyPlan
          .update({
            where: { id: plan.id },
            data: { planJson: { ...pj, days } as unknown as object, studyProgress: progress, completed: progress === 100 },
          })
          .catch(() => undefined);
      }
    }
    return { success: true, task: this.taskView(updated, lagosDay()) };
  }
}
