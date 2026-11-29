import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service.js';
import { NotificationsService } from '../../notifications/notifications.service.js';

const SECRET_TTL_MS = 24 * 60 * 60 * 1000;
/** A job still RUNNING after this long is treated as lost (server restart mid-job). */
const STALE_RUNNING_MS = 45 * 60 * 1000;

export interface JobOutcome {
  /** Short, non-sensitive text for the console (e.g. "Veritas College created"). */
  summary: string;
  /** Optional one-time sensitive payload (credentials). */
  secret?: unknown;
}

/**
 * Runs long super-admin tasks in the background so the console never waits on an HTTP request.
 * The console polls `list()` for a header indicator and gets a toast + notification when done.
 */
@Injectable()
export class AdminJobsService {
  private readonly logger = new Logger(AdminJobsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Creates the job row, starts `work` without awaiting it, and returns the job immediately. */
  async enqueue(
    type: string,
    title: string,
    actorId: string | null,
    work: () => Promise<JobOutcome>,
  ): Promise<{ jobId: string; status: string; title: string }> {
    const job = await this.prisma.adminJob.create({
      data: { type, title: title.slice(0, 160), actorId, status: 'RUNNING' },
      select: { id: true, status: true, title: true },
    });
    void this.execute(job.id, title, actorId, work);
    return { jobId: job.id, status: job.status, title: job.title };
  }

  private async execute(jobId: string, title: string, actorId: string | null, work: () => Promise<JobOutcome>) {
    try {
      const outcome = await work();
      await this.prisma.adminJob.update({
        where: { id: jobId },
        data: {
          status: 'DONE',
          summary: outcome.summary.slice(0, 500),
          secretJson: outcome.secret === undefined ? undefined : (outcome.secret as object),
          finishedAt: new Date(),
        },
      });
      this.notify(actorId, `✅ ${title}: done`, outcome.summary, jobId);
    } catch (err: any) {
      const message =
        (typeof err?.getResponse === 'function' && (err.getResponse()?.message || err.getResponse())) ||
        err?.message ||
        'Something went wrong.';
      const text = Array.isArray(message) ? message.join(', ') : String(typeof message === 'object' ? JSON.stringify(message) : message);
      this.logger.warn(`Job ${jobId} (${title}) failed: ${text}`);
      await this.prisma.adminJob
        .update({ where: { id: jobId }, data: { status: 'FAILED', error: text.slice(0, 800), finishedAt: new Date() } })
        .catch(() => undefined);
      this.notify(actorId, `⚠️ ${title}: failed`, text.slice(0, 200), jobId);
    }
  }

  private notify(actorId: string | null, title: string, body: string, jobId: string) {
    if (!actorId) return;
    void this.notifications
      .dispatchNotification({
        userId: actorId,
        title,
        body: body || title,
        category: 'SYSTEM',
        dataJson: { type: 'ADMIN_JOB', jobId },
        channels: { inApp: true, push: false, email: false },
      })
      .catch(() => undefined);
  }

  /** Recent jobs for the console indicator (no secrets; just whether credentials are waiting). */
  async list(actorId: string) {
    const since = new Date(Date.now() - SECRET_TTL_MS);
    // Housekeeping: wipe expired secrets and close jobs lost to a restart.
    await this.prisma.adminJob
      .updateMany({ where: { secretJson: { not: Prisma.DbNull }, finishedAt: { lt: since } }, data: { secretJson: Prisma.DbNull } })
      .catch(() => undefined);
    await this.prisma.adminJob
      .updateMany({
        where: { status: 'RUNNING', createdAt: { lt: new Date(Date.now() - STALE_RUNNING_MS) } },
        data: { status: 'FAILED', error: 'The server restarted before this task finished. Please run it again.', finishedAt: new Date() },
      })
      .catch(() => undefined);

    const jobs = await this.prisma.adminJob.findMany({
      where: { actorId, createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        id: true,
        type: true,
        title: true,
        status: true,
        summary: true,
        error: true,
        createdAt: true,
        finishedAt: true,
        viewedAt: true,
        secretJson: true,
      },
    });
    return {
      jobs: jobs.map(({ secretJson, ...j }) => ({ ...j, hasSecret: Boolean(secretJson) && !j.viewedAt })),
      running: jobs.filter((j) => j.status === 'RUNNING').length,
    };
  }

  /** Job detail. Returns the one-time secret (credentials) once, then wipes it. */
  async reveal(actorId: string, jobId: string) {
    const job = await this.prisma.adminJob.findFirst({ where: { id: jobId, actorId } });
    if (!job) throw new NotFoundException('Task not found.');
    const secret = job.secretJson && !job.viewedAt ? job.secretJson : null;
    if (secret) {
      await this.prisma.adminJob.update({ where: { id: jobId }, data: { secretJson: Prisma.DbNull, viewedAt: new Date() } });
    }
    const { secretJson: _omit, ...rest } = job;
    return { ...rest, secret, secretAlreadyViewed: Boolean(job.viewedAt) };
  }
}
