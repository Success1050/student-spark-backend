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
import { Cron } from '@nestjs/schedule';
import type { Queue, Worker } from 'bullmq';
import { PrismaService } from '../../database/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { InAppNotificationGateway } from '../notifications/gateways/in-app-notification.gateway.js';
import { SchoolsService, importRowNumber, type StudentImportResolvedMappings } from './schools.service.js';
import { findAdminMembership } from '../../common/guards/admin-permission.guard.js';
import { ADMIN_PERMISSION_LABELS } from '../../common/decorators/admin-permission.decorator.js';
import { isInternalEmail } from '../../common/utils/credentials.util.js';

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
/** Temporary-password login slips are kept 7 days, then wiped by a daily sweep. */
const SLIP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const RESUME_WINDOW_MS = 2 * 60 * 60 * 1000;
const LIST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STUDENT_ROWS = 1500;
const MAX_STAFF_ROWS = 500;
/** Counters are saved after every row; the slips / failed-row JSON every N rows (and at the end). */
const PROGRESS_FLUSH_INTERVAL = 10;
const FINISHED_STATUSES = ['COMPLETED', 'PARTIAL', 'FAILED'];
const ALREADY_EXISTS_PASSWORD = 'Account already exists. Use Reset Password to issue a new one.';
/** Summary fields only: progress writes must not read back the big JSON columns. */
const SUMMARY_SELECT = {
  id: true,
  schoolId: true,
  actorId: true,
  kind: true,
  status: true,
  totalRows: true,
  processedRows: true,
  createdCount: true,
  failedCount: true,
  retryableCount: true,
  parentJobId: true,
  errorMessage: true,
  startedAt: true,
  finishedAt: true,
  createdAt: true,
} as const;

export interface BulkImportRetryRowFix {
  row: number;
  data: Record<string, any>;
}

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
  // One import at a time: two jobs must never race on class creation or seat counts.
  private readonly concurrency = 1;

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
        // The saved slips / failed rows cover rows up to the last checkpoint; everything after it
        // goes back as retryable (rows created after the checkpoint are skipped on retry as
        // "already exists", so nothing is duplicated).
        const start = Math.max(0, job.checkpointRows || 0);
        const interruptedRows = this.unprocessedRows(
          job.kind,
          rows,
          start,
          'Server restarted before this row was processed.',
        );
        const slipsCount = Array.isArray(job.slipsJson) ? job.slipsJson.length : 0;
        const allFailed = [...existingFailed, ...interruptedRows];
        const retryableCount = allFailed.filter((f) => f.retryable).length;
        await this.prisma.schoolBulkImportJob.update({
          where: { id: job.id },
          data: {
            status: slipsCount > 0 ? 'PARTIAL' : 'FAILED',
            processedRows: rows.length,
            checkpointRows: rows.length,
            createdCount: slipsCount,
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

  // ---------------------------------------------------------------------------
  // Permissions (restricted school admins): STUDENTS for student jobs, STAFF for staff jobs
  // ---------------------------------------------------------------------------

  /** Job kinds this caller may see, checked the same way AdminPermissionGuard checks areas. */
  async allowedKinds(req: any): Promise<BulkImportKind[]> {
    const user = req?.user;
    if (String(user?.role || '').toUpperCase() !== 'SCHOOL_ADMIN') return ['STUDENTS', 'STAFF'];
    const membership = await findAdminMembership(
      this.prisma,
      req?.userId || user?.id,
      user?.membershipId,
      user?.schoolId,
    );
    if (!membership || !membership.isRestrictedAdmin) return ['STUDENTS', 'STAFF'];
    const perms = membership.adminPermissions || [];
    return (['STUDENTS', 'STAFF'] as BulkImportKind[]).filter((k) => perms.includes(k));
  }

  private permissionDenied(kind: BulkImportKind) {
    return new ForbiddenException({
      code: 'ADMIN_PERMISSION_DENIED',
      requiredPermission: kind,
      message: `You don't have access to ${ADMIN_PERMISSION_LABELS[kind].label}. Ask the main school admin to give you access.`,
    });
  }

  /** Loads the job's kind and throws 403 unless the caller has that area (404 if missing). */
  async assertCanAccessJob(req: any, schoolId: string, jobId: string): Promise<BulkImportKind> {
    const job = await this.prisma.schoolBulkImportJob.findFirst({
      where: { id: jobId, schoolId },
      select: { kind: true },
    });
    if (!job) throw new NotFoundException('Bulk import job not found.');
    const kind = job.kind as BulkImportKind;
    const allowed = await this.allowedKinds(req);
    if (!allowed.includes(kind)) throw this.permissionDenied(kind);
    return kind;
  }

  // ---------------------------------------------------------------------------
  // Enqueue
  // ---------------------------------------------------------------------------

  private validateRows(kind: BulkImportKind, input: unknown): Record<string, any>[] {
    const rows = Array.isArray(input) ? (input as Record<string, any>[]) : [];
    if (kind === 'STUDENTS') {
      if (!rows.length) throw new BadRequestException('Student rows are required for bulk import.');
      if (rows.length > MAX_STUDENT_ROWS) {
        throw new BadRequestException(
          `You can import up to ${MAX_STUDENT_ROWS} students per batch. Split the file and try again.`,
        );
      }
    } else {
      if (!rows.length) throw new BadRequestException('Add at least one teacher to import.');
      if (rows.length > MAX_STAFF_ROWS) {
        throw new BadRequestException(
          `You can import up to ${MAX_STAFF_ROWS} teachers at a time. Split the file and try again.`,
        );
      }
    }
    return rows;
  }

  private queuedResponse(job: Parameters<SchoolBulkImportService['toSummary']>[0]) {
    return {
      success: true,
      queued: true,
      jobId: job.id,
      job: this.toSummary(job),
    };
  }

  async enqueueStudents(
    schoolId: string,
    actorId: string,
    students: Array<Record<string, any>>,
    options?: { classMappings?: Record<string, string>; departmentMappings?: Record<string, string> },
  ) {
    const rows = this.validateRows('STUDENTS', students);
    // Check seat limits upfront so plan enforcement errors surface synchronously.
    await this.schoolsService.assertSeatsAvailable(schoolId, 'students', rows.length);
    // Classes / departments marked CREATE are created once, now, so the job only sees ids.
    const mappings = await this.schoolsService.resolveStudentImportMappings(
      schoolId,
      options?.classMappings,
      options?.departmentMappings,
    );

    const job = await this.prisma.schoolBulkImportJob.create({
      data: {
        schoolId,
        actorId,
        kind: 'STUDENTS',
        status: 'QUEUED',
        totalRows: rows.length,
        payloadJson: rows as unknown as Prisma.InputJsonValue,
        optionsJson: mappings as unknown as Prisma.InputJsonValue,
      },
    });

    await this.pushToQueue(job.id);
    this.emitProgress(job);
    return this.queuedResponse(job);
  }

  async enqueueStaff(schoolId: string, actorId: string, teachers: Array<Record<string, any>>) {
    const rows = this.validateRows('STAFF', teachers);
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
      },
    });

    await this.pushToQueue(job.id);
    this.emitProgress(job);
    return this.queuedResponse(job);
  }

  // ---------------------------------------------------------------------------
  // Worker
  // ---------------------------------------------------------------------------

  private rowLabel(kind: string, row: Record<string, any>, rowNum: number) {
    return String(
      row?.fullName || (kind === 'STUDENTS' ? row?.matricOrAdmissionNo : row?.staffId) || `Row ${rowNum}`,
    ).trim();
  }

  private rowIdentifier(kind: string, row: Record<string, any>) {
    const raw = kind === 'STUDENTS' ? row?.matricOrAdmissionNo : row?.staffId;
    return raw ? String(raw).trim() : undefined;
  }

  /** A failed-row entry; rowData keeps sourceRow so a retry reports the original sheet row. */
  private failedRow(
    kind: string,
    row: Record<string, any>,
    index: number,
    error: string,
    retryable: boolean,
  ): BulkImportFailedRow {
    const rowNum = importRowNumber(row, index);
    return {
      row: rowNum,
      label: this.rowLabel(kind, row, rowNum),
      identifier: this.rowIdentifier(kind, row),
      error,
      retryable,
      rowData: { ...(row || {}), sourceRow: rowNum },
    };
  }

  /** Rows from `start` on, as retryable failures (job stopped / server restarted before them). */
  private unprocessedRows(kind: string, rows: Record<string, any>[], start: number, error: string) {
    return rows
      .slice(start)
      .map((r, offset) => this.failedRow(kind, r || {}, start + offset, error, true));
  }

  async processJob(jobId: string) {
    const job = await this.prisma.schoolBulkImportJob.findUnique({ where: { id: jobId } });
    if (!job) return;
    if (FINISHED_STATUSES.includes(job.status)) return;

    const rows = Array.isArray(job.payloadJson) ? (job.payloadJson as Record<string, any>[]) : [];
    const slips: any[] = Array.isArray(job.slipsJson) ? [...(job.slipsJson as any[])] : [];
    const failedRows: BulkImportFailedRow[] = Array.isArray(job.failedRowsJson)
      ? [...(job.failedRowsJson as unknown as BulkImportFailedRow[])]
      : [];
    // Resume from the last point where slips / failed rows were fully saved. Rows created after it
    // are found by the "already exists" check, so nothing is created twice.
    const startIndex = Math.min(rows.length, Math.max(0, job.checkpointRows || 0));
    let nextIndex = startIndex;
    let checkpoint = startIndex;

    const save = async (processed: number, full: boolean) => {
      const retryableCount = failedRows.filter((f) => f.retryable).length;
      const updated = await this.prisma.schoolBulkImportJob.update({
        where: { id: job.id },
        data: {
          processedRows: processed,
          createdCount: slips.length,
          failedCount: failedRows.length,
          retryableCount,
          ...(full
            ? {
                checkpointRows: processed,
                slipsJson: slips as unknown as Prisma.InputJsonValue,
                failedRowsJson: failedRows as unknown as Prisma.InputJsonValue,
              }
            : {}),
        },
        select: SUMMARY_SELECT,
      });
      if (full) checkpoint = processed;
      this.emitProgress({ ...updated, slipsJson: slips });
    };

    try {
      const runningJob = await this.prisma.schoolBulkImportJob.update({
        where: { id: job.id },
        data: {
          status: 'RUNNING',
          startedAt: job.startedAt ?? new Date(),
        },
        select: SUMMARY_SELECT,
      });
      this.emitProgress({ ...runningJob, slipsJson: slips });

      const school = await this.prisma.school.findUnique({
        where: { id: job.schoolId },
        select: { name: true, schoolCode: true },
      });
      if (!school) throw new NotFoundException('School not found.');

      const ctx =
        job.kind === 'STUDENTS'
          ? await this.schoolsService.buildStudentImportContext(
              job.schoolId,
              (job.optionsJson as unknown as StudentImportResolvedMappings | null) || null,
            )
          : null;

      for (let i = startIndex; i < rows.length; i++) {
        const row = rows[i] || {};
        // Rows that can't be found again by ID / email (teachers with neither) are saved at once,
        // so a restart can never create them twice.
        const mustCheckpoint =
          job.kind === 'STUDENTS'
            ? await this.processStudentRow(job.schoolId, school, ctx!, row, i, slips, failedRows)
            : await this.processStaffRow(job.schoolId, school, row, i, slips, failedRows);
        nextIndex = i + 1;

        const full =
          mustCheckpoint || i === rows.length - 1 || nextIndex - checkpoint >= PROGRESS_FLUSH_INTERVAL;
        await save(nextIndex, full);
      }

      await this.finishJob(job.id, rows.length, slips, failedRows);
    } catch (err: any) {
      const msg = errorMessageOf(err, 'Bulk import job failed unexpectedly.');
      this.logger.warn(`Bulk import job ${job.id} failed: ${msg}`);
      // Keep the slips made so far and hand every row not yet processed back as retryable.
      failedRows.push(
        ...this.unprocessedRows(
          job.kind,
          rows,
          nextIndex,
          `The import stopped before this row was processed: ${msg.slice(0, 200)}`,
        ),
      );
      const failedJob = await this.finishJob(job.id, rows.length, slips, failedRows, msg).catch(() => null);
      if (!failedJob) {
        await this.prisma.schoolBulkImportJob
          .update({
            where: { id: job.id },
            data: { status: 'FAILED', errorMessage: msg.slice(0, 800), finishedAt: new Date() },
          })
          .catch(() => null);
      }
    }
  }

  private async finishJob(
    jobId: string,
    totalRows: number,
    slips: any[],
    failedRows: BulkImportFailedRow[],
    fatalError?: string,
  ) {
    const createdCount = slips.length;
    const failedCount = failedRows.length;
    const retryableCount = failedRows.filter((f) => f.retryable).length;
    const finalStatus: BulkImportStatus =
      failedCount === 0 && !fatalError ? 'COMPLETED' : createdCount > 0 ? 'PARTIAL' : 'FAILED';

    const completedJob = await this.prisma.schoolBulkImportJob.update({
      where: { id: jobId },
      data: {
        status: finalStatus,
        processedRows: totalRows,
        checkpointRows: totalRows,
        createdCount,
        failedCount,
        retryableCount,
        slipsJson: slips as unknown as Prisma.InputJsonValue,
        failedRowsJson: failedRows as unknown as Prisma.InputJsonValue,
        payloadJson: Prisma.DbNull,
        ...(fatalError ? { errorMessage: fatalError.slice(0, 800) } : {}),
        finishedAt: new Date(),
      },
      select: SUMMARY_SELECT,
    });

    this.emitProgress({ ...completedJob, slipsJson: slips });
    this.notifyActor(completedJob, fatalError);
    return completedJob;
  }

  /** Creates (or recognises) one student. Returns true when progress must be saved right away. */
  private async processStudentRow(
    schoolId: string,
    school: { name: string; schoolCode: string | null },
    ctx: Awaited<ReturnType<SchoolsService['buildStudentImportContext']>>,
    row: Record<string, any>,
    index: number,
    slips: any[],
    failedRows: BulkImportFailedRow[],
  ): Promise<boolean> {
    const fullName = String(row.fullName || '').trim();
    const matric = String(row.matricOrAdmissionNo || '').trim();
    if (!fullName || !matric) {
      failedRows.push(
        this.failedRow('STUDENTS', row, index, 'Full name and Matric/Admission number are required.', false),
      );
      return false;
    }

    // Idempotency: a student with this admission number and name already in this school (a resumed
    // or retried row that went through before) is counted, not created again.
    const existing = await this.schoolsService.findExistingImportedStudent(schoolId, matric, fullName);
    if (existing) {
      const key = matric.toUpperCase();
      if (slips.some((s) => String(s?.matricOrAdmissionNo || '').toUpperCase() === key)) {
        failedRows.push(
          this.failedRow('STUDENTS', row, index, `"${matric}" appears more than once in this file.`, false),
        );
        return false;
      }
      const email = existing.user?.email || null;
      const hasEmail = Boolean(email) && !isInternalEmail(email);
      slips.push({
        fullName: existing.user?.fullName || fullName,
        matricOrAdmissionNo: existing.matricOrAdmissionNo,
        loginId: existing.user?.loginId || existing.matricOrAdmissionNo,
        email: hasEmail ? email : null,
        hasEmail,
        parentLinkCode: existing.parentLinkCode,
        initialPassword: ALREADY_EXISTS_PASSWORD,
        level: existing.level,
        schoolName: school.name,
        schoolCode: school.schoolCode,
        generatedAt: new Date().toISOString(),
        alreadyExisted: true,
      });
      return false;
    }

    const attempt = async () => {
      const { deptId, clsId } = await this.schoolsService.resolveStudentImportRow(schoolId, ctx, row);
      return this.schoolsService.createSchoolStudent(schoolId, {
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
    };
    const res = await this.runWithOneRetry(attempt, 'STUDENTS', row, index, 'Failed to create student', failedRows);
    if (res) slips.push(res.credentialSlip);
    return false;
  }

  /** Creates (or recognises) one teacher. Returns true when progress must be saved right away. */
  private async processStaffRow(
    schoolId: string,
    school: { name: string; schoolCode: string | null },
    row: Record<string, any>,
    index: number,
    slips: any[],
    failedRows: BulkImportFailedRow[],
  ): Promise<boolean> {
    const fullName = String(row.fullName || '').trim();
    if (!fullName) {
      failedRows.push(this.failedRow('STAFF', row, index, 'Full name is required.', false));
      return false;
    }
    const staffId = row.staffId ? String(row.staffId).trim() : undefined;
    const email = row.email ? String(row.email).trim() : undefined;
    const identifiable = Boolean(staffId || email);

    if (identifiable) {
      const existing = await this.schoolsService.findExistingImportedStaff(schoolId, staffId, email, fullName);
      if (existing) {
        const key = String(existing.staffId || '').toUpperCase();
        if (key && slips.some((s) => String(s?.staffId || '').toUpperCase() === key)) {
          failedRows.push(
            this.failedRow('STAFF', row, index, `"${staffId || email}" appears more than once in this file.`, false),
          );
          return false;
        }
        const existingEmail = existing.user?.email || null;
        const hasEmail = Boolean(existingEmail) && !isInternalEmail(existingEmail);
        slips.push({
          fullName: existing.user?.fullName || fullName,
          title: existing.title,
          role: existing.user?.role || 'TEACHER',
          staffId: existing.staffId,
          loginId: existing.user?.loginId || existing.staffId,
          email: hasEmail ? existingEmail : null,
          hasEmail,
          initialPassword: ALREADY_EXISTS_PASSWORD,
          schoolName: school.name,
          schoolCode: school.schoolCode,
          generatedAt: new Date().toISOString(),
          alreadyExisted: true,
        });
        return false;
      }
    }

    const attempt = () =>
      this.schoolsService.createSchoolStaff(schoolId, {
        fullName,
        role: 'TEACHER',
        email,
        phoneNumber: row.phoneNumber ? String(row.phoneNumber) : undefined,
        staffId,
        title: row.title ? String(row.title) : undefined,
        gender: row.gender ? String(row.gender) : undefined,
        employmentType: row.employmentType ? String(row.employmentType) : undefined,
      });
    const res = await this.runWithOneRetry(attempt, 'STAFF', row, index, 'Could not add this teacher.', failedRows);
    if (res) slips.push(res.credentialSlip);
    // A teacher with no staff ID or email gets a generated ID and can't be matched again: save now.
    return !identifiable && Boolean(res);
  }

  /** Runs a create once more after a short pause on transient errors; records the failure. */
  private async runWithOneRetry<T>(
    attempt: () => Promise<T>,
    kind: BulkImportKind,
    row: Record<string, any>,
    index: number,
    fallbackMessage: string,
    failedRows: BulkImportFailedRow[],
  ): Promise<T | null> {
    try {
      return await attempt();
    } catch (err: any) {
      if (!isRetryableImportError(err)) {
        failedRows.push(this.failedRow(kind, row, index, errorMessageOf(err, fallbackMessage), false));
        return null;
      }
      await new Promise((r) => setTimeout(r, 350));
      try {
        return await attempt();
      } catch (retryErr: any) {
        failedRows.push(
          this.failedRow(
            kind,
            row,
            index,
            errorMessageOf(retryErr, fallbackMessage),
            isRetryableImportError(retryErr),
          ),
        );
        return null;
      }
    }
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

    // Mobile-style route like other school-admin notifications; the web maps /schoolAdmin/* paths.
    const deepLink =
      job.kind === 'STAFF'
        ? `/schoolAdmin/staff?importJob=${encodeURIComponent(job.id)}`
        : `/schoolAdmin/students?importJob=${encodeURIComponent(job.id)}`;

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

  /** Daily sweep: wipe temporary-password slips older than the retention window, in every school. */
  @Cron('20 3 * * *', { timeZone: 'Africa/Lagos', name: 'bulk-import-slip-expiry' })
  async expireOldSlips() {
    const expiryCutoff = new Date(Date.now() - SLIP_RETENTION_MS);
    try {
      const res = await this.prisma.schoolBulkImportJob.updateMany({
        where: {
          finishedAt: { lt: expiryCutoff },
          slipsJson: { not: Prisma.DbNull },
        },
        data: { slipsJson: Prisma.DbNull },
      });
      if (res.count) this.logger.log(`Wiped expired login slips from ${res.count} bulk import job(s)`);
    } catch (err: any) {
      this.logger.warn(`Bulk import slip expiry sweep failed: ${err?.message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Read / retry
  // ---------------------------------------------------------------------------

  async listJobs(schoolId: string, kind: string | undefined, allowedKinds: BulkImportKind[]) {
    const since = new Date(Date.now() - LIST_WINDOW_MS);
    const upperKind = kind ? String(kind).toUpperCase() : '';
    const requested: BulkImportKind[] =
      upperKind === 'STUDENTS' || upperKind === 'STAFF' ? [upperKind] : ['STUDENTS', 'STAFF'];
    const kinds = requested.filter((k) => allowedKinds.includes(k));
    if (!kinds.length) {
      if (requested.length === 1) throw this.permissionDenied(requested[0]);
      return { success: true, jobs: [], runningCount: 0 };
    }
    const jobs = await this.prisma.schoolBulkImportJob.findMany({
      where: { schoolId, createdAt: { gte: since }, kind: { in: kinds } },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: { ...SUMMARY_SELECT, slipsJson: true },
    });
    return {
      success: true,
      jobs: jobs.map((j) => this.toSummary(j)),
      runningCount: jobs.filter((j) => j.status === 'QUEUED' || j.status === 'RUNNING').length,
    };
  }

  async getJobDetail(schoolId: string, jobId: string) {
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
      // The row as submitted, so admins can correct it and retry (access already checked).
      data: f.rowData && typeof f.rowData === 'object' ? f.rowData : null,
      rowData: f.rowData && typeof f.rowData === 'object' ? f.rowData : null,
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
      retryJobId: job.retryJobId,
    };
  }

  /**
   * Re-queues failed rows in a new job. Atomic: the rows are taken off this job's failed list in
   * the same transaction that creates the retry job, guarded by a compare-and-set on retriedAt,
   * so a double tap can't queue the same rows twice. `rows` replaces the input of those rows
   * (by reported row number) before re-queuing; corrected rows are retried in either mode.
   */
  async retryJob(
    schoolId: string,
    jobId: string,
    actorId: string,
    mode: 'RETRYABLE' | 'ALL' = 'RETRYABLE',
    fixes?: BulkImportRetryRowFix[],
  ) {
    const job = await this.prisma.schoolBulkImportJob.findFirst({
      where: { id: jobId, schoolId },
    });
    if (!job) throw new NotFoundException('Bulk import job not found.');
    if (job.status === 'QUEUED' || job.status === 'RUNNING') {
      throw new ConflictException('This import is still running. Wait for it to finish before retrying.');
    }

    const failedRows = Array.isArray(job.failedRowsJson)
      ? (job.failedRowsJson as unknown as BulkImportFailedRow[])
      : [];

    const fixByRow = new Map<number, Record<string, any>>();
    for (const fix of Array.isArray(fixes) ? fixes : []) {
      const rowNum = Number(fix?.row);
      if (!Number.isInteger(rowNum) || !fix?.data || typeof fix.data !== 'object' || Array.isArray(fix.data)) {
        throw new BadRequestException('Each corrected row needs a row number and its data.');
      }
      if (!failedRows.some((f) => f.row === rowNum)) {
        throw new BadRequestException(`Row ${rowNum} is not in this import's failed rows.`);
      }
      fixByRow.set(rowNum, fix.data);
    }

    const chosen: BulkImportFailedRow[] = [];
    const remaining: BulkImportFailedRow[] = [];
    for (const f of failedRows) {
      const usable = f?.rowData && typeof f.rowData === 'object';
      const pick = usable && (mode === 'ALL' || f.retryable || fixByRow.has(f.row));
      (pick ? chosen : remaining).push(f);
    }

    if (!chosen.length) {
      if (job.retriedAt) {
        throw new ConflictException('These rows have already been retried. Open the retry job to see how it went.');
      }
      throw new BadRequestException(
        mode === 'RETRYABLE'
          ? 'No retryable rows remain. Fix the listed row issues or choose Retry All Failed.'
          : 'No failed rows are available to retry.',
      );
    }

    // Keep the original sheet row number on every retried row.
    const rowPayloads = chosen.map((c) => {
      const data = fixByRow.get(c.row) ?? c.rowData;
      return { ...data, sourceRow: c.row };
    });
    const kind = job.kind as BulkImportKind;
    this.validateRows(kind, rowPayloads);
    await this.schoolsService.assertSeatsAvailable(
      schoolId,
      kind === 'STAFF' ? 'staff' : 'students',
      rowPayloads.length,
    );

    const child = await this.prisma.$transaction(async (tx) => {
      const retryableCount = remaining.filter((f) => f.retryable).length;
      const claimed = await tx.schoolBulkImportJob.updateMany({
        where: {
          id: job.id,
          schoolId,
          status: { in: FINISHED_STATUSES },
          retriedAt: job.retriedAt ?? null,
        },
        data: {
          retriedAt: new Date(),
          failedRowsJson: remaining as unknown as Prisma.InputJsonValue,
          failedCount: remaining.length,
          retryableCount,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('These rows are already being retried. Refresh to see the retry job.');
      }
      const created = await tx.schoolBulkImportJob.create({
        data: {
          schoolId,
          actorId,
          kind,
          status: 'QUEUED',
          totalRows: rowPayloads.length,
          payloadJson: rowPayloads as unknown as Prisma.InputJsonValue,
          ...(job.optionsJson ? { optionsJson: job.optionsJson as Prisma.InputJsonValue } : {}),
          parentJobId: job.id,
        },
      });
      await tx.schoolBulkImportJob.update({ where: { id: job.id }, data: { retryJobId: created.id } });
      return created;
    });

    await this.pushToQueue(child.id);
    this.emitProgress(child);
    const parentAfter = await this.prisma.schoolBulkImportJob
      .findUnique({ where: { id: job.id }, select: { ...SUMMARY_SELECT, slipsJson: true } })
      .catch(() => null);
    if (parentAfter) this.emitProgress(parentAfter);
    return this.queuedResponse(child);
  }
}
