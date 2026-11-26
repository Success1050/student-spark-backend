import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { Queue, Worker } from 'bullmq';

export type NoteJobHandler = (noteId: string) => Promise<void>;

const QUEUE_NAME = 'note-summarization';

/**
 * Background queue for note / textbook summarization.
 *
 * - When Redis is configured (REDIS_URL or REDIS_HOST), jobs run on BullMQ, so they survive
 *   restarts and can be spread across several API instances / a dedicated worker.
 * - Otherwise it falls back to an in-process queue with a concurrency limit. Progress and
 *   finished slices are persisted in Postgres, so unfinished jobs are resumed on boot.
 */
@Injectable()
export class NoteProcessingQueue implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NoteProcessingQueue.name);
  private handler: NoteJobHandler | null = null;
  private readonly concurrency = Math.max(
    1,
    parseInt(process.env.NOTE_JOB_CONCURRENCY || '2', 10) || 2,
  );

  private bullQueue: Queue | null = null;
  private bullWorker: Worker | null = null;

  // In-process fallback state
  private readonly pending: string[] = [];
  private readonly active = new Set<string>();

  get mode(): 'bullmq' | 'memory' {
    return this.bullQueue ? 'bullmq' : 'memory';
  }

  registerHandler(handler: NoteJobHandler) {
    this.handler = handler;
    this.drainMemoryQueue();
  }

  async onModuleInit() {
    const redisUrl = process.env.REDIS_URL;
    const redisHost = process.env.REDIS_HOST;
    if (!redisUrl && !redisHost) {
      this.logger.log(
        `Redis not configured -> note summarization runs in-process (concurrency ${this.concurrency})`,
      );
      return;
    }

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

      // Make sure Redis is actually reachable before committing to BullMQ; otherwise jobs
      // would sit in a queue nobody can read and notes would stay "queued" forever.
      const probe = redisUrl
        ? new IORedis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 3000, retryStrategy: () => null })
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
          if (!this.handler) throw new Error('Note job handler not registered yet');
          await this.handler(String(job.data.noteId));
        },
        {
          connection: makeConnection(),
          concurrency: this.concurrency,
          // PDF parsing can block the event loop for a while on huge books;
          // generous lock settings stop BullMQ from flagging the job as stalled.
          lockDuration: 5 * 60 * 1000,
          stalledInterval: 5 * 60 * 1000,
          maxStalledCount: 2,
        },
      );
      this.bullWorker.on('failed', (job, err) =>
        this.logger.error(`Note job ${job?.id} failed: ${err?.message}`),
      );
      this.logger.log(`Note summarization queue running on BullMQ (concurrency ${this.concurrency})`);
    } catch (err) {
      this.logger.error(
        `Could not start BullMQ, falling back to in-process queue: ${(err as Error).message}`,
      );
      this.bullQueue = null;
      this.bullWorker = null;
    }
  }

  async onModuleDestroy() {
    await this.bullWorker?.close().catch(() => undefined);
    await this.bullQueue?.close().catch(() => undefined);
  }

  async enqueue(noteId: string): Promise<void> {
    if (this.bullQueue) {
      // jobId = noteId de-duplicates double submissions / resume-on-boot across instances.
      await this.bullQueue.add(
        'summarize',
        { noteId },
        { jobId: noteId, removeOnComplete: true, removeOnFail: true, attempts: 1 },
      );
      return;
    }
    if (this.active.has(noteId) || this.pending.includes(noteId)) return;
    this.pending.push(noteId);
    this.drainMemoryQueue();
  }

  /** Position in the in-process queue (0 = running now). Null when unknown / BullMQ. */
  queuePosition(noteId: string): number | null {
    if (this.active.has(noteId)) return 0;
    const idx = this.pending.indexOf(noteId);
    return idx >= 0 ? idx + 1 : null;
  }

  private drainMemoryQueue() {
    if (!this.handler || this.bullQueue) return;
    while (this.active.size < this.concurrency && this.pending.length) {
      const noteId = this.pending.shift() as string;
      this.active.add(noteId);
      void this.handler(noteId)
        .catch((err) => this.logger.error(`Note job ${noteId} crashed: ${err?.message || err}`))
        .finally(() => {
          this.active.delete(noteId);
          this.drainMemoryQueue();
        });
    }
  }
}
