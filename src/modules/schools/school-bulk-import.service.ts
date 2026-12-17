import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Queue, Worker } from 'bullmq';
import { PrismaService } from '../../database/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { InAppNotificationGateway } from '../notifications/gateways/in-app-notification.gateway.js';
import { SchoolsService } from './schools.service.js';

export type BulkImportKind = 'STUDENTS' | 'STAFF';
export type BulkImportStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'PARTIAL'
  | 'FAILED';

export interface BulkImportFailedRow {
  row: number;
  label: string;
  identifier?: string;
  error: string;
  retryable: boolean;
  rowData: Record<string, any>;
}

const QUEUE_NAME = 'school-bulk-import';
const SLIP_RETENTION_MS = 24 * 60 * 60 * 1000;
const RESUME_WINDOW_MS = 2 * 60 * 60 * 1000;
const LIST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STUDENT_ROWS = 1500;
const MAX_STAFF_ROWS = 500;
const PROGRESS_FLUSH_INTERVAL = 5;

const normalizeKey = (val: string) =>
  (val || '').replace(/[\s\-_]+/g, '').toUpperCase();

/**
 * Transient errors (network blips, Postgres timeouts/pool exhaustion, 5xx) are
 * marked retryable; validation / duplicate / permission errors require fixing first.
 */
function isRetryableImportError(err: any): boolean {
  if (
    err instanceof BadRequestException ||
    err instanceof ConflictException ||
    err instanceof ForbiddenException ||
    err instanceof NotFoundException ||
    err instanceof UnprocessableEntityException
  ) {
    return false;
  }
  const status = typeof err?.getStatus === 'function' ? err.getStatus() : err?.status;
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return false;
  }
  const code = String(err?.code || '');
  if (code === 'P2002' || code === 'P2003') {
    return false;
  }
  return true;
}

function errorMessageOf(err: any, fallback: string): string {
  const raw =
    (typeof err?.getResponse === 'function' && (err.getResponse()?.message || err.getResponse())) ||
    err?.message ||
    fallback;
  if (Array.isArray(raw)) return raw.join(', ');
  if (raw && typeof raw === 'object') return JSON.stringify(raw);
  return String(raw || fallback);
}

/**
 * Persistent background queue for bulk student & staff imports.
 * Uses BullMQ when Redis is reachable and falls back to a concurrency-bounded
 * in-process queue otherwise. Tracks per-row failures, supports retrying failed rows,
 * emits live Socket.IO progress updates, and sends in-app + push notifications on finish.
 */
@Injectable()
export class SchoolBulkImportService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SchoolBulkImportService.name);
  private readonly concurrency = 2;

  private bullQueue: Queue | null = null;
  private bullWorker: Worker | null = null;

  // In-process fallback state
  private readonly pending: string[] = [];
  private readonly active = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly schoolsService: SchoolsService,
    private readonly notifications: NotificationsService,
    private readonly gateway: InAppNotificationGateway,
  ) {}

  async onModuleInit() {
    const redisUrl = process.env.REDIS_URL;
    const redisHost = process.env.REDIS_HOST;
    if (redisUrl || redisHost) {
      try {
        const { Queue, Worker } = await import('bullmq');
        const { Redis: IORedis } = await import('ioredis');
        const makeConnection = () =>
          redisUrl
            ? new IORedis(redisUrl, { maxRetriesPerRequest: null })
            : new IORedis({
                host: redisHost,
                port: parseInt(process.env.REDIS_PORT || '6379', 10),
                password: process.env.REDIS_PASSWORD || undefined,
                maxRetriesPerRequest: null,
              });

        const probe = redisUrl
          ? new IORedis(redisUrl, {
              lazyConnect: true,
              maxRetriesPerRequest: 1,
              connectTimeout: 3000,
              retryStrategy: () => null,
            })
          : new IORedis({
              host: redisHost,
              port: parseInt(process.env.REDIS_PORT || '6379', 10),
              password: process.env.REDIS_PASSWORD || undefined,
              lazyConnect: true,
              maxRetriesPerRequest: 1,
              connectTimeout: 3000,
              retryStrategy: () => null,
            });
        probe.on('error', () => undefined);
        try {
          await probe.connect();
          await probe.ping();
        } finally {
          probe.disconnect();
        }

        this.bullQueue = new Queue(QUEUE_NAME, { connection: makeConnection() });
        this.bullWorker = new Worker(
          QUEUE_NAME,
          async (job) => {
            await this.processJob(String(job.data.jobId));
          },
          {
            connection: makeConnection(),
            concurrency: this.concurrency,
            lockDuration: 5 * 60 * 1000,
            stalledInterval: 5 * 60 * 1000,
            maxStalledCount: 2,
          },
        );
        this.bullWorker.on('failed', (job, err) =>
          this.logger.error(`Bulk import job ${job?.id} failed: ${err?.message}`),
        );
        this.logger.log(`School bulk import queue running on BullMQ (concurrency ${this.concurrency})`);
      } catch (err) {
        this.logger.warn(
          `Redis unavailable for bulk imports, using in-process queue: ${(err as Error).message}`,
        );
        this.bullQueue = null;
        this.bullWorker = null;
      }
    } else {
      this.logger.log(`Redis not configured -> bulk imports run in-process (concurrency ${this.concurrency})`);
    }

    // Resume interrupted jobs on boot or close ancient stale ones cleanly.
    void this.reconcileInterruptedJobs();
  }

  async onModuleDestroy() {
    await this.bullWorker?.close().catch(() => undefined);
    await this.bullQueue?.close().catch(() => undefined);
  }

  private async reconcileInterruptedJobs() {
    try {
      const resumeCutoff = new Date(Date.now() - RESUME_WINDOW_MS);
      const interrupted = await this.prisma.schoolBulkImportJob.findMany({
        where: { status: { in: ['QUEUED', 'RUNNING'] } },
      });

      for (const job of interrupted) {
        if (job.updatedAt >= resumeCutoff && Array.isArray(job.payloadJson)) {
          await this.pushToQueue(job.id);
          continue;
        }
        const rows = Array.isArray(job.payloadJson) ? (job.payloadJson as Record<string, any>[]) : [];
        const existingFailed = Array.isArray(job.failedRowsJson)
          ? (job.failedRowsJson as unknown as BulkImportFailedRow[])
          : [];
        const start = Math.max(0, job.processedRows);
        const interruptedRows: BulkImportFailedRow[] = rows.slice(start).map((r, offset) => ({
          row: start + offset + 1,
          label: String(r?.fullName || r?.matricOrAdmissionNo || r?.staffId || `Row ${start + offset + 1}`),
          identifier:
            job.kind === 'STUDENTS'
              ? r?.matricOrAdmissionNo
                ? String(r.matricOrAdmissionNo)
                : undefined
              : r?.staffId
                ? String(r.staffId)
                : undefined,
          error: 'Server restarted before this row was processed.',
          retryable: true,
          rowData: r,
        }));
        const allFailed = [...existingFailed, ...interruptedRows];
        const retryableCount = allFailed.filter((f) => f.retryable).length;
        await this.prisma.schoolBulkImportJob.update({
          where: { id: job.id },
          data: {
            status: job.createdCount > 0 ? 'PARTIAL' : 'FAILED',
            failedCount: allFailed.length,
            retryableCount,
            failedRowsJson: allFailed as unknown as Prisma.InputJsonValue,
            payloadJson: Prisma.DbNull,
            errorMessage: 'The server restarted while this import was running. Use Retry to finish remaining rows.',
            finishedAt: new Date(),
          },
        });
      }
    } catch (err: any) {
      this.logger.warn(`Failed to reconcile interrupted bulk import jobs: ${err?.message}`);
    }
  }

  private async pushToQueue(jobId: string) {
    if (this.bullQueue) {
      await this.bullQueue.add(
        'import',
        { jobId },
        { jobId, removeOnComplete: true, removeOnFail: true, attempts: 1 },
      );
      return;
    }
    if (this.active.has(jobId) || this.pending.includes(jobId)) return;
    this.pending.push(jobId);
    this.drainMemoryQueue();
  }

  private drainMemoryQueue() {
    while (this.active.size < this.concurrency && this.pending.length > 0) {
      const jobId = this.pending.shift()!;
      this.active.add(jobId);
      void this.processJob(jobId)
        .catch((err) =>
          this.logger.error(`Unexpected bulk import worker error for ${jobId}: ${err?.message}`),
        )
        .finally(() => {
          this.active.delete(jobId);
          this.drainMemoryQueue();
        });
    }
  }

  private toSummary(job: {
    id: string;
    schoolId: string;
    actorId: string;
    kind: string;
    status: string;
    totalRows: number;
    processedRows: number;
    createdCount: number;
    failedCount: number;
    retryableCount: number;
    slipsJson?: unknown;
    parentJobId: string | null;
    errorMessage: string | null;
    startedAt: Date | null;
    finishedAt: Date | null;
    createdAt: Date;
    updatedAt?: Date;
  }) {
    const slipsArr = Array.isArray(job.slipsJson) ? job.slipsJson : [];
    const expired =
      Boolean(job.finishedAt) && Date.now() - new Date(job.finishedAt!).getTime() > SLIP_RETENTION_MS;
    return {
      id: job.id,
      schoolId: job.schoolId,
      actorId: job.actorId,
      kind: job.kind as BulkImportKind,
      status: job.status as BulkImportStatus,
      totalRows: job.totalRows,
      processedRows: job.processedRows,
      createdCount: job.createdCount,
      failedCount: job.failedCount,
      retryableCount: job.retryableCount,
      hasSlips: slipsArr.length > 0 && !expired,
      slipsCount: expired ? 0 : slipsArr.length,
      parentJobId: job.parentJobId,
      errorMessage: job.errorMessage,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      createdAt: job.createdAt,
    };
  }

  private emitProgress(job: Parameters<SchoolBulkImportService['toSummary']>[0]) {
    this.gateway.emitBulkImportProgress(job.actorId, this.toSummary(job));
  }

  async enqueueStudents(
    schoolId: string,
    actorId: string,
    students: Array<Record<string, any>>,
    parentJobId?: string,
  ) {
    const rows = Array.isArray(students) ? students : [];
    if (!rows.length) {
      throw new BadRequestException('Student rows are required for bulk import.');
    }
    if (rows.length > MAX_STUDENT_ROWS) {
      throw new BadRequestException(
        `You can import up to ${MAX_STUDENT_ROWS} students per batch. Split the file and try again.`,
      );
    }
    // Check seat limits upfront so plan enforcement errors surface synchronously.
    await this.schoolsService.assertSeatsAvailable(schoolId, 'students', rows.length);

    const job = await this.prisma.schoolBulkImportJob.create({
      data: {
        schoolId,
        actorId,
        kind: 'STUDENTS',
        status: 'QUEUED',
        totalRows: rows.length,
        payloadJson: rows as unknown as Prisma.InputJsonValue,
        parentJobId: parentJobId || null,
      },
    });

    await this.pushToQueue(job.id);
    const summary = this.toSummary(job);
    this.emitProgress(job);

    return {
      success: true,
      queued: true,
      jobId: job.id,
      job: summary,
    };
  }

  async enqueueStaff(
    schoolId: string,
    actorId: string,
    teachers: Array<Record<string, any>>,
    parentJobId?: string,
  ) {
    const rows = Array.isArray(teachers) ? teachers : [];
    if (!rows.length) {
      throw new BadRequestException('Add at least one teacher to import.');
    }
    if (rows.length > MAX_STAFF_ROWS) {
      throw new BadRequestException(
        `You can import up to ${MAX_STAFF_ROWS} teachers at a time. Split the file and try again.`,
      );
    }
    // Check seat limits upfront so plan enforcement errors surface synchronously.
    await this.schoolsService.assertSeatsAvailable(schoolId, 'staff', rows.length);

    const job = await this.prisma.schoolBulkImportJob.create({
      data: {
        schoolId,
        actorId,
        kind: 'STAFF',
        status: 'QUEUED',
        totalRows: rows.length,
        payloadJson: rows as unknown as Prisma.InputJsonValue,
        parentJobId: parentJobId || null,
      },
    });

    await this.pushToQueue(job.id);
    const summary = this.toSummary(job);
    this.emitProgress(job);

    return {
      success: true,
      queued: true,
      jobId: job.id,
      job: summary,
    };
  }

  async processJob(jobId: string) {
    const job = await this.prisma.schoolBulkImportJob.findUnique({ where: { id: jobId } });
    if (!job) return;
    if (['COMPLETED', 'PARTIAL', 'FAILED'].includes(job.status)) return;

    const rows = Array.isArray(job.payloadJson) ? (job.payloadJson as Record<string, any>[]) : [];
    const slips: any[] = Array.isArray(job.slipsJson) ? [...(job.slipsJson as any[])] : [];
    const failedRows: BulkImportFailedRow[] = Array.isArray(job.failedRowsJson)
      ? [...(job.failedRowsJson as unknown as BulkImportFailedRow[])]
      : [];

    try {
      const runningJob = await this.prisma.schoolBulkImportJob.update({
        where: { id: job.id },
        data: {
          status: 'RUNNING',
          startedAt: job.startedAt ?? new Date(),
        },
      });
      this.emitProgress(runningJob);

      const startIndex = Math.max(0, job.processedRows || 0);

      if (job.kind === 'STUDENTS') {
        const [departments, classes, school] = await Promise.all([
          this.prisma.department.findMany({ where: { schoolId: job.schoolId } }),
          this.prisma.schoolClass.findMany({ where: { schoolId: job.schoolId } }),
          this.prisma.school.findUnique({ where: { id: job.schoolId } }),
        ]);
        if (!school) throw new NotFoundException('School not found.');

        const deptMap = new Map<string, string>();
        departments.forEach((d) => {
          deptMap.set(d.id, d.id);
          deptMap.set(normalizeKey(d.code), d.id);
          deptMap.set(normalizeKey(d.name), d.id);
        });

        const classMap = new Map<string, string>();
        classes.forEach((c) => {
          classMap.set(c.id, c.id);
          classMap.set(normalizeKey(c.name), c.id);
          if (c.levelCode) classMap.set(normalizeKey(c.levelCode), c.id);
        });

        for (let i = startIndex; i < rows.length; i++) {
          const row = rows[i] || {};
          const rowNum = i + 1;
          const label = String(row.fullName || row.matricOrAdmissionNo || `Row ${rowNum}`).trim();
          const identifier = row.matricOrAdmissionNo
            ? String(row.matricOrAdmissionNo).trim()
            : undefined;

          if (!row.fullName?.trim() || !row.matricOrAdmissionNo?.trim()) {
            failedRows.push({
              row: rowNum,
              label,
              identifier,
              error: 'Full name and Matric/Admission number are required.',
              retryable: false,
              rowData: row,
            });
          } else {
            const deptId =
              row.departmentId ||
              (row.departmentCode ? deptMap.get(normalizeKey(row.departmentCode)) : undefined);

            let clsId =
              row.classId ||
              (row.className ? classMap.get(normalizeKey(row.className)) : undefined);

            if (!clsId && row.className?.trim()) {
              const cleanClassName = row.className.trim();
              const normClass = normalizeKey(cleanClassName);
              if (classMap.has(normClass)) {
                clsId = classMap.get(normClass);
              } else {
                try {
                  const createdCls = await this.schoolsService.createSchoolClass(job.schoolId, {
                    name: cleanClassName,
                    levelCode: normClass.slice(0, 8),
                    departmentId: deptId,
                  });
                  clsId = createdCls.schoolClass.id;
                  classMap.set(normClass, clsId);
                } catch {
                  // Ignore class auto-create errors and proceed
                }
              }
            }

            const attemptStudent = () =>
              this.schoolsService.createSchoolStudent(job.schoolId, {
                fullName: row.fullName,
                matricOrAdmissionNo: row.matricOrAdmissionNo,
                email: row.email,
                departmentId: deptId,
                classId: clsId,
                level: row.level || row.className || '100L',
                age: row.age,
                guardianName: row.guardianName,
                guardianRelationship: row.guardianRelationship,
                guardianEmail: row.guardianEmail,
                guardianPhone: row.guardianPhone,
              });

            try {
              const res = await attemptStudent();
              slips.push(res.credentialSlip);
            } catch (err: any) {
              if (isRetryableImportError(err)) {
                await new Promise((r) => setTimeout(r, 350));
                try {
                  const retryRes = await attemptStudent();
                  slips.push(retryRes.credentialSlip);
                } catch (retryErr: any) {
                  failedRows.push({
                    row: rowNum,
                    label,
                    identifier,
                    error: errorMessageOf(retryErr, 'Failed to create student'),
                    retryable: isRetryableImportError(retryErr),
                    rowData: row,
                  });
                }
              } else {
                failedRows.push({
                  row: rowNum,
                  label,
                  identifier,
                  error: errorMessageOf(err, 'Failed to create student'),
                  retryable: false,
                  rowData: row,
                });
              }
            }
          }

          if ((i + 1) % PROGRESS_FLUSH_INTERVAL === 0 || i === rows.length - 1) {
            await this.flushProgress(job.id, i + 1, slips, failedRows);
          }
        }
      } else {
        for (let i = startIndex; i < rows.length; i++) {
          const row = rows[i] || {};
          const rowNum = i + 1;
          const fullName = String(row.fullName || '').trim();
          const identifier = row.staffId ? String(row.staffId).trim() : undefined;

          if (!fullName) {
            failedRows.push({
              row: rowNum,
              label: `Row ${rowNum}`,
              identifier,
              error: 'Full name is required.',
              retryable: false,
              rowData: row,
            });
          } else {
            const attemptStaff = () =>
              this.schoolsService.createSchoolStaff(job.schoolId, {
                fullName,
                role: 'TEACHER',
                email: row.email ? String(row.email) : undefined,
                phoneNumber: row.phoneNumber ? String(row.phoneNumber) : undefined,
                staffId: row.staffId ? String(row.staffId) : undefined,
                title: row.title ? String(row.title) : undefined,
                gender: row.gender ? String(row.gender) : undefined,
                employmentType: row.employmentType ? String(row.employmentType) : undefined,
              });

            try {
              const res = await attemptStaff();
              slips.push(res.credentialSlip);
            } catch (err: any) {
              if (isRetryableImportError(err)) {
                await new Promise((r) => setTimeout(r, 350));
                try {
                  const retryRes = await attemptStaff();
                  slips.push(retryRes.credentialSlip);
                } catch (retryErr: any) {
                  failedRows.push({
                    row: rowNum,
                    label: fullName,
                    identifier,
                    error: errorMessageOf(retryErr, 'Could not add this teacher.'),
                    retryable: isRetryableImportError(retryErr),
                    rowData: row,
                  });
                }
              } else {
                failedRows.push({
                  row: rowNum,
                  label: fullName,
                  identifier,
                  error: errorMessageOf(err, 'Could not add this teacher.'),
                  retryable: false,
                  rowData: row,
                });
              }
            }
          }

          if ((i + 1) % PROGRESS_FLUSH_INTERVAL === 0 || i === rows.length - 1) {
            await this.flushProgress(job.id, i + 1, slips, failedRows);
          }
        }
      }

      const createdCount = slips.length;
      const failedCount = failedRows.length;
      const retryableCount = failedRows.filter((f) => f.retryable).length;
      const finalStatus: BulkImportStatus =
        failedCount === 0 ? 'COMPLETED' : createdCount > 0 ? 'PARTIAL' : 'FAILED';

      const completedJob = await this.prisma.schoolBulkImportJob.update({
        where: { id: job.id },
        data: {
          status: finalStatus,
          processedRows: rows.length,
          createdCount,
          failedCount,
          retryableCount,
          slipsJson: slips as unknown as Prisma.InputJsonValue,
          failedRowsJson: failedRows as unknown as Prisma.InputJsonValue,
          payloadJson: Prisma.DbNull,
          finishedAt: new Date(),
        },
      });

      this.emitProgress(completedJob);
      this.notifyActor(completedJob);
    } catch (err: any) {
      const msg = errorMessageOf(err, 'Bulk import job failed unexpectedly.');
      this.logger.warn(`Bulk import job ${job.id} failed: ${msg}`);
      const failedJob = await this.prisma.schoolBulkImportJob
        .update({
          where: { id: job.id },
          data: {
            status: 'FAILED',
            errorMessage: msg.slice(0, 800),
            finishedAt: new Date(),
          },
        })
        .catch(() => null);
      if (failedJob) {
        this.emitProgress(failedJob);
        this.notifyActor(failedJob, msg);
      }
    }
  }

  private async flushProgress(
    jobId: string,
    processedRows: number,
    slips: any[],
    failedRows: BulkImportFailedRow[],
  ) {
    const retryableCount = failedRows.filter((f) => f.retryable).length;
    const updated = await this.prisma.schoolBulkImportJob.update({
      where: { id: jobId },
      data: {
        processedRows,
        createdCount: slips.length,
        failedCount: failedRows.length,
        retryableCount,
        slipsJson: slips as unknown as Prisma.InputJsonValue,
        failedRowsJson: failedRows as unknown as Prisma.InputJsonValue,
      },
    });
    this.emitProgress(updated);
  }

  private notifyActor(
    job: {
      id: string;
      schoolId: string;
      actorId: string;
      kind: string;
      status: string;
      createdCount: number;
      failedCount: number;
      retryableCount: number;
      errorMessage: string | null;
    },
    fatalError?: string,
  ) {
    const noun = job.kind === 'STAFF' ? 'teacher' : 'student';
    const title =
      job.status === 'COMPLETED'
        ? `${job.kind === 'STAFF' ? 'Staff' : 'Student'} import complete`
        : job.status === 'PARTIAL'
          ? `${job.kind === 'STAFF' ? 'Staff' : 'Student'} import finished with ${job.failedCount} error(s)`
          : `${job.kind === 'STAFF' ? 'Staff' : 'Student'} import failed`;

    const parts: string[] = [];
    if (fatalError) {
      parts.push(fatalError.slice(0, 180));
    } else {
      parts.push(`${job.createdCount} ${noun}(s) imported`);
      if (job.failedCount > 0) {
        parts.push(
          `${job.failedCount} failed${job.retryableCount > 0 ? ` (${job.retryableCount} retryable)` : ''}`,
        );
      }
    }
    const body = `${parts.join(' · ')}. Open to view details${job.createdCount > 0 ? ', print login slips' : ''}${job.failedCount > 0 ? ' or retry failed rows' : ''}.`;

    const deepLink =
      job.kind === 'STAFF'
        ? `/school-admin/staff?importJob=${encodeURIComponent(job.id)}`
        : `/school-admin/students?importJob=${encodeURIComponent(job.id)}`;

    void this.notifications
      .dispatchNotification({
        userId: job.actorId,
        schoolId: job.schoolId,
        title,
        body,
        category: 'SYSTEM',
        deepLink,
        dataJson: {
          type: 'BULK_IMPORT',
          jobId: job.id,
          schoolId: job.schoolId,
          kind: job.kind,
          status: job.status,
          createdCount: job.createdCount,
          failedCount: job.failedCount,
          retryableCount: job.retryableCount,
        },
        channels: { inApp: true, push: true, email: false },
      })
      .catch(() => undefined);
  }

  private async expireOldSlips(schoolId: string) {
    const expiryCutoff = new Date(Date.now() - SLIP_RETENTION_MS);
    await this.prisma.schoolBulkImportJob
      .updateMany({
        where: {
          schoolId,
          finishedAt: { lt: expiryCutoff },
          slipsJson: { not: Prisma.DbNull },
        },
        data: { slipsJson: Prisma.DbNull },
      })
      .catch(() => undefined);
  }

  async listJobs(schoolId: string, kind?: string) {
    await this.expireOldSlips(schoolId);
    const since = new Date(Date.now() - LIST_WINDOW_MS);
    const upperKind = kind ? String(kind).toUpperCase() : '';
    const where: Prisma.SchoolBulkImportJobWhereInput = {
      schoolId,
      createdAt: { gte: since },
      ...(upperKind === 'STUDENTS' || upperKind === 'STAFF' ? { kind: upperKind } : {}),
    };
    const jobs = await this.prisma.schoolBulkImportJob.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return {
      success: true,
      jobs: jobs.map((j) => this.toSummary(j)),
      runningCount: jobs.filter((j) => j.status === 'QUEUED' || j.status === 'RUNNING').length,
    };
  }

  async getJobDetail(schoolId: string, jobId: string) {
    await this.expireOldSlips(schoolId);
    const job = await this.prisma.schoolBulkImportJob.findFirst({
      where: { id: jobId, schoolId },
    });
    if (!job) throw new NotFoundException('Bulk import job not found.');

    const rawFailed = Array.isArray(job.failedRowsJson)
      ? (job.failedRowsJson as unknown as BulkImportFailedRow[])
      : [];
    const failedRows = rawFailed.map((f) => ({
      row: f.row,
      label: f.label,
      identifier: f.identifier,
      error: f.error,
      retryable: Boolean(f.retryable),
    }));

    const slipsExpired =
      Boolean(job.finishedAt) && Date.now() - new Date(job.finishedAt!).getTime() > SLIP_RETENTION_MS;
    const slips = slipsExpired || !Array.isArray(job.slipsJson) ? [] : (job.slipsJson as any[]);

    return {
      success: true,
      job: this.toSummary(job),
      failedRows,
      slips,
      slipsExpired,
    };
  }

  async retryJob(
    schoolId: string,
    jobId: string,
    actorId: string,
    mode: 'RETRYABLE' | 'ALL' = 'RETRYABLE',
  ) {
    const job = await this.prisma.schoolBulkImportJob.findFirst({
      where: { id: jobId, schoolId },
    });
    if (!job) throw new NotFoundException('Bulk import job not found.');
    if (job.status === 'QUEUED' || job.status === 'RUNNING') {
      throw new BadRequestException('This import is still running. Wait for it to finish before retrying.');
    }

    const failedRows = Array.isArray(job.failedRowsJson)
      ? (job.failedRowsJson as unknown as BulkImportFailedRow[])
      : [];
    const chosen =
      mode === 'ALL'
        ? failedRows.filter((f) => f?.rowData && typeof f.rowData === 'object')
        : failedRows.filter((f) => f?.retryable && f?.rowData && typeof f.rowData === 'object');

    if (!chosen.length) {
      throw new BadRequestException(
        mode === 'RETRYABLE'
          ? 'No retryable rows remain. Fix the listed row issues or choose Retry All Failed.'
          : 'No failed rows are available to retry.',
      );
    }

    const rowPayloads = chosen.map((c) => c.rowData);
    if (job.kind === 'STAFF') {
      return this.enqueueStaff(schoolId, actorId, rowPayloads, job.id);
    }
    return this.enqueueStudents(schoolId, actorId, rowPayloads, job.id);
  }
}
