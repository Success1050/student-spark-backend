import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import axios from 'axios';
import { PrismaService } from '../../../database/prisma.service.js';
import { StorageService } from '../../storage/storage.service.js';
import { UsageTrackingService } from '../../usage-tracking/usage-tracking.service.js';
import { SchoolEntitlementsService } from '../../entitlements/school-entitlements.service.js';
import { getRandomColor } from '../../../common/utils/helpers.util.js';
import { OpenAiService } from './openai.service.js';
import { PdfParserService } from './pdf-parser.service.js';
import { NotificationsService } from '../../notifications/notifications.service.js';
import { InAppNotificationGateway } from '../../notifications/gateways/in-app-notification.gateway.js';
import { NoteProcessingQueue } from '../queues/note-processing.queue.js';

export interface TopicItem {
  id: number;
  topic: string;
  title: string;
  explanation: string;
}

export interface ChunkSummaryResult {
  summary: string;
  course_code: string;
  lists_of_topic: TopicItem[];
}

type Stage = 'queued' | 'uploading' | 'extracting' | 'ocr' | 'summarizing' | 'finalizing' | 'done' | 'failed';

const STAGE_LABELS: Record<Stage, string> = {
  queued: 'Waiting in queue',
  uploading: 'Saving your file',
  extracting: 'Reading pages',
  ocr: 'Scanning pages (OCR)',
  summarizing: 'Summarizing sections',
  finalizing: 'Building final summary',
  done: 'Summary ready',
  failed: 'Failed',
};

/** Characters per summarization slice (~6k tokens). */
const CHUNK_CHARS = 24_000;
/** Pages rendered to images at once when OCR-ing scanned books (memory bound). */
const OCR_RENDER_WINDOW = 10;
/** Pages sent to the vision model per call. */
const OCR_PAGES_PER_CALL = 5;

const MAX_PAGES = parseInt(process.env.NOTE_MAX_PAGES || '1500', 10) || 1500;
const SUMMARY_CONCURRENCY = Math.max(1, parseInt(process.env.NOTE_SUMMARY_CONCURRENCY || '8', 10) || 8);
const OCR_CONCURRENCY = Math.max(1, parseInt(process.env.NOTE_OCR_CONCURRENCY || '3', 10) || 3);
export const NOTE_MAX_UPLOAD_BYTES =
  (parseInt(process.env.NOTE_MAX_UPLOAD_MB || '200', 10) || 200) * 1024 * 1024;

export const NOTE_UPLOAD_TMP_DIR = path.join(os.tmpdir(), 'studentspark-note-uploads');

class NoteCancelledError extends Error {}

/** Thrown when a premium-only document (very large / needs OCR) is uploaded on a free plan. */
class SubscriptionRequiredError extends Error {
  readonly code = 'SUBSCRIPTION_REQUIRED';
}

/**
 * Background note / textbook summarization pipeline.
 *
 * Request path (fast): verify quota -> create Note(QUEUED) -> enqueue -> return { noteId }.
 * Worker path: save file -> page-by-page text extraction (+ windowed OCR for scanned pages) ->
 * persist text slices -> summarize slices in parallel with retries -> synthesize an overview and
 * consolidated topic list -> Note(READY). Progress is persisted and pushed over Socket.io
 * (`note:progress`). Finished slices survive restarts, so a failed/retried job resumes.
 */
@Injectable()
export class NoteSummarizerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(NoteSummarizerService.name);
  private readonly lastProgressWrite = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly usageTracking: UsageTrackingService,
    private readonly openAiService: OpenAiService,
    private readonly pdfParserService: PdfParserService,
    private readonly notifications: NotificationsService,
    private readonly gateway: InAppNotificationGateway,
    private readonly queue: NoteProcessingQueue,
    @Optional() private readonly entitlements?: SchoolEntitlementsService,
  ) {
    fs.mkdirSync(NOTE_UPLOAD_TMP_DIR, { recursive: true });
    this.queue.registerHandler((noteId) => this.processNote(noteId));
  }

  /** Resume jobs that were queued / mid-flight when the server last stopped. */
  async onApplicationBootstrap() {
    try {
      const unfinished = await this.prisma.note.findMany({
        where: { processingStatus: { in: ['QUEUED', 'PROCESSING'] } },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
      });
      for (const n of unfinished) {
        await this.queue.enqueue(n.id);
      }
      if (unfinished.length) {
        this.logger.log(`Resumed ${unfinished.length} unfinished note summarization job(s)`);
      }
    } catch (err) {
      this.logger.warn(`Could not resume note jobs: ${(err as Error).message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Request path
  // ---------------------------------------------------------------------------

  /** Legacy JSON/base64 entry point: writes the buffer to disk and enqueues like a multipart upload. */
  async uploadAndSummarizeNote(params: {
    userId: string;
    title: string;
    fileBuffer: Buffer;
    mimeType?: string;
    schoolId?: string;
    classId?: string;
    subjectId?: string;
  }) {
    if (!params.fileBuffer?.byteLength) {
      throw new BadRequestException('Missing fields (file, title, userId)');
    }
    const isImage = Boolean(params.mimeType?.startsWith('image/'));
    const tmpPath = path.join(NOTE_UPLOAD_TMP_DIR, `${randomUUID()}${isImage ? '.jpg' : '.pdf'}`);
    await fs.promises.writeFile(tmpPath, params.fileBuffer);
    return this.enqueueNoteUpload({ ...params, localFilePath: tmpPath });
  }

  async enqueueNoteUpload(params: {
    userId: string;
    title: string;
    localFilePath: string;
    mimeType?: string;
    schoolId?: string;
    classId?: string;
    subjectId?: string;
  }) {
    const { userId, title, localFilePath, mimeType, schoolId, classId, subjectId } = params;
    if (!localFilePath || !title || !userId) {
      await this.safeUnlink(localFilePath);
      throw new BadRequestException('Missing fields (file, title, userId)');
    }

    const isImage = Boolean(mimeType?.startsWith('image/'));
    if (isImage) {
      const ocrGate = await this.checkVisionOcrGate(userId);
      if (ocrGate.blocked) {
        await this.safeUnlink(localFilePath);
        throw new ForbiddenException({
          code: 'MODULE_LOCKED',
          requiredModules: ['VISION_OCR'],
          isIndependent: ocrGate.isIndependent,
          isPlanExpired: ocrGate.isPlanExpired,
          tierName: ocrGate.tierName,
          canBuyCredits: false,
          message: ocrGate.message,
        });
      }
    }

    try {
      await this.usageTracking.verifyQuota(userId, 'note_upload');
    } catch (err) {
      await this.safeUnlink(localFilePath);
      throw err;
    }

    const usageRecordId = await this.usageTracking.recordUsage(userId, 'note_upload');

    const note = await this.prisma.note.create({
      data: {
        userId,
        schoolId: schoolId || null,
        classId: classId || null,
        subjectId: subjectId || null,
        title,
        summary: '',
        courseCode: 'General',
        color: getRandomColor(),
        listsOfTopic: [],
        isClassNote: Boolean(classId),
        processingStatus: 'QUEUED',
        processingStage: 'queued',
        processingProgress: 0,
        sourceMimeType: isImage ? mimeType || 'image/jpeg' : 'application/pdf',
        sourceFilePath: localFilePath,
        usageRecordId,
      },
    });

    await this.queue.enqueue(note.id);

    return {
      message: 'Upload received. Your summary is being generated in the background.',
      noteId: note.id,
      status: 'QUEUED',
      note: this.formatStatus(note),
    };
  }

  async getStatus(noteId: string, userId?: string) {
    const note = await this.prisma.note.findUnique({ where: { id: noteId } });
    if (!note) throw new NotFoundException('Note not found');
    if (userId && note.userId !== userId) throw new ForbiddenException('Not your note');
    return this.formatStatus(note);
  }

  async retry(noteId: string, userId?: string) {
    const note = await this.prisma.note.findUnique({
      where: { id: noteId },
      include: { _count: { select: { sourceChunks: true } } },
    });
    if (!note) throw new NotFoundException('Note not found');
    if (userId && note.userId !== userId) throw new ForbiddenException('Not your note');
    if (note.processingStatus !== 'FAILED') {
      return this.formatStatus(note);
    }

    const hasSource =
      note._count.sourceChunks > 0 ||
      Boolean(note.fileUrl) ||
      Boolean(note.sourceFilePath && fs.existsSync(note.sourceFilePath));
    if (!hasSource) {
      throw new BadRequestException(
        'The original file is no longer available. Please delete this note and upload the file again.',
      );
    }

    let usageRecordId = note.usageRecordId;
    if (!usageRecordId) {
      await this.usageTracking.verifyQuota(note.userId, 'note_upload');
      usageRecordId = await this.usageTracking.recordUsage(note.userId, 'note_upload');
    }

    const updated = await this.prisma.note.update({
      where: { id: noteId },
      data: {
        processingStatus: 'QUEUED',
        processingStage: 'queued',
        processingError: null,
        processingErrorCode: null,
        usageRecordId,
      },
    });
    await this.queue.enqueue(noteId);
    this.emit(updated.userId, this.formatStatus(updated));
    return this.formatStatus(updated);
  }

  formatStatus(note: {
    id: string;
    title: string;
    processingStatus: string;
    processingStage: string | null;
    processingProgress: number;
    processingError: string | null;
    processingErrorCode?: string | null;
    pageCount: number | null;
    pagesProcessed: number;
    chunksTotal: number;
    chunksDone: number;
    processingStartedAt?: Date | null;
    processingFinishedAt?: Date | null;
  }) {
    const stage = (note.processingStage || 'queued') as Stage;
    const queuePosition =
      note.processingStatus === 'QUEUED' ? this.queue.queuePosition(note.id) : null;
    return {
      noteId: note.id,
      title: note.title,
      status: note.processingStatus,
      stage,
      stageLabel: STAGE_LABELS[stage] || stage,
      progress: note.processingProgress,
      error: note.processingError,
      errorCode: note.processingErrorCode ?? null,
      pageCount: note.pageCount,
      pagesProcessed: note.pagesProcessed,
      chunksTotal: note.chunksTotal,
      chunksDone: note.chunksDone,
      queuePosition,
      startedAt: note.processingStartedAt?.toISOString() ?? null,
      finishedAt: note.processingFinishedAt?.toISOString() ?? null,
    };
  }

  // ---------------------------------------------------------------------------
  // Worker path
  // ---------------------------------------------------------------------------

  async processNote(noteId: string): Promise<void> {
    const note = await this.prisma.note.findUnique({
      where: { id: noteId },
      include: { _count: { select: { sourceChunks: true } } },
    });
    if (!note || note.processingStatus === 'READY') return;

    const userId = note.userId;
    this.logger.log(`Processing note ${noteId} "${note.title}"`);

    try {
      await this.update(noteId, userId, {
        processingStatus: 'PROCESSING',
        processingError: null,
        processingStartedAt: note.processingStartedAt ?? new Date(),
      }, true);

      // ---- 1. Extract & persist text slices (skipped when resuming) ----
      if (note._count.sourceChunks === 0) {
        await this.extractAndPersistChunks(note);
      }

      // ---- 2. Summarize remaining slices in parallel ----
      await this.summarizePendingChunks(noteId, userId);

      // ---- 3. Synthesize final summary ----
      await this.update(noteId, userId, { processingStage: 'finalizing', processingProgress: 93 }, true);
      const chunks = await this.prisma.noteSourceChunk.findMany({
        where: { noteId },
        orderBy: { index: 'asc' },
        select: { index: true, pageStart: true, pageEnd: true, result: true },
      });
      const final = await this.synthesize(
        chunks.map((c) => ({
          pageStart: c.pageStart,
          pageEnd: c.pageEnd,
          result: c.result as unknown as ChunkSummaryResult,
        })),
      );

      await this.ensureNotCancelled(noteId);
      const saved = await this.prisma.note.update({
        where: { id: noteId },
        data: {
          title: this.pdfParserService.sanitizeUtf8Text(note.title).trim() || note.title,
          summary: this.pdfParserService.sanitizeUtf8Text(final.summary),
          courseCode: this.pdfParserService.sanitizeUtf8Text(final.course_code || 'General') || 'General',
          listsOfTopic: final.lists_of_topic as unknown as object,
          processingStatus: 'READY',
          processingStage: 'done',
          processingProgress: 100,
          processingError: null,
          processingFinishedAt: new Date(),
        },
      });
      this.emit(userId, this.formatStatus(saved));

      // Source text slices are no longer needed once the note is READY.
      await this.prisma.noteSourceChunk.deleteMany({ where: { noteId } }).catch(() => undefined);
      await this.cleanupLocalSource(noteId, saved.sourceFilePath);

      void this.notifications.dispatchNotification({
        userId,
        title: `✨ AI Summary Ready: ${saved.title}`,
        body: `Your note "${saved.title}" (${final.course_code || 'General'}) has been summarized with ${final.lists_of_topic.length} key exam topics.`,
        category: 'STUDY',
        deepLink: `/notesDetails?id=${noteId}`,
        channels: { inApp: true, push: true, email: false },
      });
      this.logger.log(`Note ${noteId} summarized (${chunks.length} section(s))`);
    } catch (error) {
      if (error instanceof NoteCancelledError) {
        this.logger.log(`Note ${noteId} was deleted mid-processing; job stopped`);
        await this.cleanupLocalSource(noteId, note.sourceFilePath);
        return;
      }
      await this.failNote(noteId, userId, note.title, note.usageRecordId, error);
    } finally {
      this.lastProgressWrite.delete(noteId);
    }
  }

  private async extractAndPersistChunks(note: {
    id: string;
    userId: string;
    title: string;
    fileUrl: string | null;
    sourceFilePath: string | null;
    sourceMimeType: string | null;
  }) {
    const noteId = note.id;
    const userId = note.userId;
    const isImage = Boolean(note.sourceMimeType?.startsWith('image/'));

    // Load the source file (local temp upload, or download from storage when resuming elsewhere).
    let buffer: Buffer;
    if (note.sourceFilePath && fs.existsSync(note.sourceFilePath)) {
      buffer = await fs.promises.readFile(note.sourceFilePath);
    } else if (note.fileUrl) {
      const url = this.storage.getAccessiblePdfUrl(note.fileUrl) || note.fileUrl;
      const { data } = await axios.get<ArrayBuffer>(url, { responseType: 'arraybuffer', timeout: 300_000 });
      buffer = Buffer.from(data);
    } else {
      throw new BadRequestException('The uploaded file could not be found. Please upload it again.');
    }

    // Keep a copy in storage so the note can be opened later (best effort: never blocks the summary).
    if (!note.fileUrl && note.sourceFilePath && fs.existsSync(note.sourceFilePath)) {
      await this.update(noteId, userId, { processingStage: 'uploading', processingProgress: 2 }, true);
      try {
        const fileName = `${randomUUID()}_${note.title.replace(/[^a-zA-Z0-9._-]/g, '_')}${isImage ? '.jpg' : '.pdf'}`;
        const uploaded = await this.storage.uploadLocalFile(note.sourceFilePath, fileName, 'notes');
        await this.prisma.note.update({ where: { id: noteId }, data: { fileUrl: uploaded.publicUrl } });
      } catch (err) {
        this.logger.warn(`Storage upload failed for note ${noteId}, continuing: ${(err as Error).message}`);
      }
    }

    await this.update(noteId, userId, { processingStage: 'extracting', processingProgress: 5 }, true);

    let pages: string[];
    if (isImage) {
      await this.assertPremiumAllowed(userId, 'ocr', 1);
      const text = await this.withRetry(() =>
        this.openAiService.extractTextFromImageBatch([buffer.toString('base64')]),
      );
      pages = [text];
      await this.update(noteId, userId, { pageCount: 1, pagesProcessed: 1 }, true);
    } else {
      pages = await this.extractPdfPages(noteId, userId, buffer);
    }

    const sanitizedPages = pages.map((p) => this.pdfParserService.sanitizeUtf8Text(p));
    const slices = this.buildSlices(sanitizedPages)
      .map((s) => ({
        ...s,
        text: this.pdfParserService.sanitizeUtf8Text(s.text).trim(),
      }))
      .filter((s) => s.text.length > 0);
    if (!slices.length) {
      throw new BadRequestException(
        'Could not extract readable text from this document. Please upload a clearer PDF or image.',
      );
    }

    await this.ensureNotCancelled(noteId);
    await this.prisma.noteSourceChunk.createMany({
      data: slices.map((s, index) => ({
        noteId,
        index,
        pageStart: s.pageStart,
        pageEnd: s.pageEnd,
        sourceText: s.text,
      })),
      skipDuplicates: true,
    });
    await this.update(noteId, userId, {
      chunksTotal: slices.length,
      chunksDone: 0,
      processingStage: 'summarizing',
      processingProgress: 40,
    }, true);
  }

  private async extractPdfPages(noteId: string, userId: string, buffer: Buffer): Promise<string[]> {
    let numPages = 0;
    let pages: string[] = [];
    try {
      const extracted = await this.pdfParserService.extractPageTexts(buffer);
      numPages = extracted.numPages;
      pages = extracted.pages.map((p) => this.pdfParserService.cleanPageText(p));
    } catch (err) {
      this.logger.warn(`Text extraction failed for note ${noteId}: ${(err as Error).message}`);
    }

    if (!numPages) {
      // Could not even read the page tree: fall back to OCR of the whole document.
      const text = await this.pdfParserService.extractTextFromPdfBuffer(buffer);
      return [text];
    }

    if (numPages > MAX_PAGES) {
      throw new BadRequestException(
        `This document has ${numPages} pages. The maximum is ${MAX_PAGES} pages per upload — please split it into parts.`,
      );
    }

    await this.assertPremiumAllowed(userId, 'large', numPages);

    const needsOcr: number[] = [];
    pages.forEach((p, i) => {
      if (!this.pdfParserService.isPageTextUsable(p)) needsOcr.push(i + 1);
    });

    const textPages = numPages - needsOcr.length;
    await this.update(noteId, userId, {
      pageCount: numPages,
      pagesProcessed: textPages,
      processingProgress: needsOcr.length ? 5 + Math.round((textPages / numPages) * 35) : 40,
    }, true);

    // Only OCR when the page looks scanned. If almost the whole book is text, a handful of
    // empty pages are probably blank/figure pages and not worth OCR calls.
    const worthOcr = needsOcr.length > 0 && (needsOcr.length >= numPages * 0.1 || textPages === 0);
    if (!worthOcr) return pages;

    await this.assertPremiumAllowed(userId, 'ocr', numPages);

    await this.update(noteId, userId, { processingStage: 'ocr' }, true);
    this.logger.log(`Note ${noteId}: OCR for ${needsOcr.length}/${numPages} page(s)`);

    const windows: number[][] = [];
    for (let i = 0; i < needsOcr.length; i += OCR_RENDER_WINDOW) {
      windows.push(needsOcr.slice(i, i + OCR_RENDER_WINDOW));
    }

    let pagesProcessed = textPages;
    await this.runPool(windows, OCR_CONCURRENCY, async (windowPages) => {
      await this.ensureNotCancelled(noteId);
      const images = await this.pdfParserService.renderPagesToBase64(buffer, windowPages);
      for (let j = 0; j < windowPages.length; j += OCR_PAGES_PER_CALL) {
        const batchPages = windowPages.slice(j, j + OCR_PAGES_PER_CALL);
        const batchImages = images.slice(j, j + OCR_PAGES_PER_CALL);
        if (!batchImages.length) continue;
        const text = await this.withRetry(() =>
          this.openAiService.extractTextFromImageBatch(batchImages),
        );
        // A vision call returns the batch's text as one block: attach it to the first page.
        pages[batchPages[0] - 1] = this.pdfParserService.cleanPageText(text);
        for (const p of batchPages.slice(1)) pages[p - 1] = '';
      }
      pagesProcessed += windowPages.length;
      await this.update(noteId, userId, {
        pagesProcessed,
        processingProgress: 5 + Math.round((pagesProcessed / numPages) * 35),
      });
    });

    return pages;
  }

  /** Groups page texts into ~CHUNK_CHARS slices on page/paragraph boundaries. */
  private buildSlices(pages: string[]): Array<{ text: string; pageStart: number; pageEnd: number }> {
    const slices: Array<{ text: string; pageStart: number; pageEnd: number }> = [];
    let buf = '';
    let start = 1;
    let end = 1;

    const flush = () => {
      if (buf.trim()) slices.push({ text: buf.trim(), pageStart: start, pageEnd: end });
      buf = '';
    };

    pages.forEach((raw, idx) => {
      const pageNo = idx + 1;
      const text = (raw || '').trim();
      if (!text) return;

      if (text.length > CHUNK_CHARS) {
        flush();
        // Oversized single page/block: split on paragraph breaks, hard-cut as last resort.
        let rest = text;
        while (rest.length > CHUNK_CHARS) {
          let cut = rest.lastIndexOf('\n\n', CHUNK_CHARS);
          if (cut < CHUNK_CHARS * 0.5) cut = rest.lastIndexOf('\n', CHUNK_CHARS);
          if (cut < CHUNK_CHARS * 0.5) cut = CHUNK_CHARS;
          slices.push({ text: rest.slice(0, cut).trim(), pageStart: pageNo, pageEnd: pageNo });
          rest = rest.slice(cut);
        }
        buf = rest;
        start = pageNo;
        end = pageNo;
        return;
      }

      if (buf && buf.length + text.length + 2 > CHUNK_CHARS) flush();
      if (!buf) start = pageNo;
      buf += (buf ? '\n\n' : '') + text;
      end = pageNo;
    });
    flush();
    return slices;
  }

  private async summarizePendingChunks(noteId: string, userId: string) {
    const all = await this.prisma.noteSourceChunk.findMany({
      where: { noteId },
      orderBy: { index: 'asc' },
      select: { id: true, index: true, pageStart: true, pageEnd: true, result: true },
    });
    const total = all.length;
    let done = all.filter((c) => c.result !== null).length;
    const pending = all.filter((c) => c.result === null);

    await this.update(noteId, userId, {
      processingStage: 'summarizing',
      chunksTotal: total,
      chunksDone: done,
      processingProgress: 40 + Math.round((done / Math.max(total, 1)) * 52),
    }, true);

    await this.runPool(pending, SUMMARY_CONCURRENCY, async (chunk) => {
      await this.ensureNotCancelled(noteId);
      const row = await this.prisma.noteSourceChunk.findUnique({
        where: { id: chunk.id },
        select: { sourceText: true },
      });
      if (!row) throw new NoteCancelledError();

      const pagesLabel =
        chunk.pageStart && chunk.pageEnd
          ? chunk.pageStart === chunk.pageEnd
            ? `page ${chunk.pageStart}`
            : `pages ${chunk.pageStart}-${chunk.pageEnd}`
          : '';
      const result = await this.withRetry(() =>
        this.summarizeSlice(row.sourceText, chunk.index, total, pagesLabel),
      );

      await this.prisma.noteSourceChunk.update({
        where: { id: chunk.id },
        data: { result: result as unknown as object },
      });
      done += 1;
      await this.update(noteId, userId, {
        chunksDone: done,
        processingProgress: 40 + Math.round((done / Math.max(total, 1)) * 52),
      }, done === total);
    });
  }

  private async summarizeSlice(
    text: string,
    index: number,
    total: number,
    pagesLabel: string,
  ): Promise<ChunkSummaryResult> {
    const raw = await this.openAiService.chatCompletion({
      taskType: 'SUMMARIZER',
      maxTokens: 4096,
      temperature: 0.3,
      systemPrompt: `You are an expert educational content summarizer.
You are analyzing PART ${index + 1} of ${total}${pagesLabel ? ` (${pagesLabel})` : ''} of a student's note or textbook.
Produce a clear, comprehensive, well-structured Markdown summary of THIS part with headings, subheadings, bullet points, key definitions, formulas and examples. Do not invent content that is not in the text.

Return ONLY valid JSON in this exact format:
{
  "summary": "Markdown summary text...",
  "course_code": "Course code or subject name (e.g., CSC 201)",
  "lists_of_topic": [
    {
      "id": 1,
      "topic": "Topic Name",
      "title": "Topic Name",
      "explanation": "Clear explanation of this key topic for exam revision"
    }
  ]
}`,
      userPrompt: `Summarize this part clearly:\n\n${text}`,
    });

    if (!raw || !raw.trim()) throw new Error('Empty AI response');
    return this.openAiService.cleanJsonOutput<ChunkSummaryResult>(raw, {
      summary: raw,
      course_code: 'General',
      lists_of_topic: [],
    });
  }

  /**
   * Merges slice summaries. Single slice -> as is. Multiple slices -> AI overview + consolidated
   * exam topics on top, followed by the detailed per-section summaries (with page ranges).
   */
  private async synthesize(
    parts: Array<{ pageStart: number | null; pageEnd: number | null; result: ChunkSummaryResult }>,
  ): Promise<ChunkSummaryResult> {
    const valid = parts.filter((p) => p.result && typeof p.result.summary === 'string');
    const mergedTopics = this.mergeTopics(valid.map((p) => p.result));
    const courseCode =
      valid.find((p) => p.result.course_code && p.result.course_code !== 'General')?.result
        .course_code || 'General';

    if (valid.length <= 1) {
      return {
        summary: valid[0]?.result.summary || '',
        course_code: courseCode,
        lists_of_topic: mergedTopics,
      };
    }

    const sectionTitle = (p: (typeof valid)[number], i: number) => {
      const range =
        p.pageStart && p.pageEnd
          ? p.pageStart === p.pageEnd
            ? ` — Page ${p.pageStart}`
            : ` — Pages ${p.pageStart}–${p.pageEnd}`
          : '';
      return `Part ${i + 1}${range}`;
    };
    const detailed = valid
      .map((p, i) => `## ${sectionTitle(p, i)}\n\n${p.result.summary}`)
      .join('\n\n---\n\n');

    let overview = '';
    let topics: TopicItem[] = mergedTopics;
    try {
      // Reduce long books hierarchically so the synthesis prompt stays within context.
      let digests = valid.map((p, i) => `### ${sectionTitle(p, i)}\n${p.result.summary.slice(0, 3500)}`);
      while (digests.join('\n\n').length > 120_000) {
        const groups: string[][] = [];
        for (let i = 0; i < digests.length; i += 8) groups.push(digests.slice(i, i + 8));
        digests = await this.runPool(groups, SUMMARY_CONCURRENCY, async (group) => {
          const condensed = await this.withRetry(() =>
            this.openAiService.chatCompletion({
              taskType: 'SUMMARIZER',
              maxTokens: 2048,
              temperature: 0.3,
              systemPrompt:
                'Condense these consecutive section summaries of a textbook into one compact Markdown summary that keeps every key concept, definition and formula. Keep the section headings (Part / Pages) as short sub-headings.',
              userPrompt: group.join('\n\n'),
            }),
          );
          return condensed || group.join('\n\n').slice(0, 6000);
        });
      }

      const raw = await this.withRetry(() =>
        this.openAiService.chatCompletion({
          taskType: 'SUMMARIZER',
          maxTokens: 6000,
          temperature: 0.3,
          systemPrompt: `You are an expert educational content summarizer.
You receive the section-by-section summaries of ONE complete document (lecture notes or a full textbook).
1. Write a cohesive Markdown "overview" of the whole document: what it covers, how the parts connect, and the most important concepts, definitions and formulas a student must know.
2. Produce ONE consolidated, de-duplicated list of the most important exam topics across the whole document (at most 40), merging overlapping topics.

Return ONLY valid JSON:
{
  "overview": "Markdown overview...",
  "course_code": "Course code or subject name",
  "lists_of_topic": [{ "id": 1, "topic": "Topic", "title": "Topic", "explanation": "Exam-focused explanation" }]
}`,
          userPrompt: digests.join('\n\n'),
        }),
      );
      const parsed = this.openAiService.cleanJsonOutput<{
        overview?: string;
        course_code?: string;
        lists_of_topic?: TopicItem[];
      }>(raw, { overview: raw });
      overview = parsed.overview || '';
      const synthTopics = this.mergeTopics([
        { summary: '', course_code: '', lists_of_topic: parsed.lists_of_topic || [] },
      ]);
      if (synthTopics.length) topics = synthTopics;
      if (parsed.course_code && parsed.course_code !== 'General' && courseCode === 'General') {
        return {
          summary: this.composeSummary(overview, detailed),
          course_code: parsed.course_code,
          lists_of_topic: topics,
        };
      }
    } catch (err) {
      this.logger.warn(`Overview synthesis failed, using section summaries only: ${(err as Error).message}`);
    }

    return {
      summary: this.composeSummary(overview, detailed),
      course_code: courseCode,
      lists_of_topic: topics,
    };
  }

  private composeSummary(overview: string, detailed: string) {
    if (!overview.trim()) return detailed;
    return `# Overview\n\n${overview.trim()}\n\n---\n\n# Detailed Summary\n\n${detailed}`;
  }

  private mergeTopics(parts: ChunkSummaryResult[]): TopicItem[] {
    const merged: TopicItem[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      for (const item of (part?.lists_of_topic || []) as Array<TopicItem | string>) {
        const topicObj =
          typeof item === 'string'
            ? { id: merged.length + 1, topic: item, title: item, explanation: '' }
            : {
                id: merged.length + 1,
                topic: item.topic || item.title || `Topic ${merged.length + 1}`,
                title: item.title || item.topic || `Topic ${merged.length + 1}`,
                explanation: item.explanation || '',
              };
        const key = topicObj.topic.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (key && !seen.has(key)) {
          seen.add(key);
          merged.push(topicObj);
        }
      }
    }
    return merged;
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async checkVisionOcrGate(userId: string): Promise<{
    blocked: boolean;
    isIndependent: boolean;
    isPlanExpired: boolean;
    tierName: string | null;
    message: string;
  }> {
    if (!userId) {
      return {
        blocked: false,
        isIndependent: true,
        isPlanExpired: false,
        tierName: null,
        message: '',
      };
    }

    const [user, policy] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          role: true,
          schoolId: true,
          memberships: { orderBy: { isDefault: 'desc' }, take: 1, select: { schoolId: true } },
        },
      }),
      this.getUploadPolicyConfig(),
    ]);

    if (String(user?.role || '').toUpperCase() === 'SUPER_ADMIN') {
      return {
        blocked: false,
        isIndependent: false,
        isPlanExpired: false,
        tierName: null,
        message: '',
      };
    }

    const resolvedSchoolId = user?.memberships?.[0]?.schoolId || user?.schoolId || null;
    if (!resolvedSchoolId && this.entitlements) {
      const indSnap = await this.entitlements.getIndependentEntitlementSnapshot(userId);
      if (
        indSnap &&
        indSnap.billingEnforced &&
        !indSnap.launchFreeMode &&
        !indSnap.enabledModules.includes('VISION_OCR')
      ) {
        return {
          blocked: true,
          isIndependent: true,
          isPlanExpired: Boolean(indSnap.isPlanExpired),
          tierName: indSnap.planName,
          message: `Scanned documents and photos require Vision OCR, which isn't included in your ${indSnap.planName} plan. Upgrade to Premium Scholar or Pro Scholar to unlock Vision OCR.`,
        };
      }
    }

    if (policy.requireSubscriptionForOcr && !(await this.usageTracking.hasPaidAccess(userId))) {
      return {
        blocked: true,
        isIndependent: !resolvedSchoolId,
        isPlanExpired: false,
        tierName: null,
        message:
          'Scanned documents and photos need Vision OCR, which is available on paid plans. Upgrade to summarize this file.',
      };
    }

    return {
      blocked: false,
      isIndependent: !resolvedSchoolId,
      isPlanExpired: false,
      tierName: null,
      message: '',
    };
  }

  /**
   * Enforces the super-admin "subscription required" rules for full textbooks and scanned
   * documents that need OCR. Free-plan users get a clear upgrade message instead.
   */
  private async assertPremiumAllowed(userId: string, kind: 'large' | 'ocr', pageCount: number) {
    if (kind === 'ocr') {
      const ocrGate = await this.checkVisionOcrGate(userId);
      if (ocrGate.blocked) {
        throw new SubscriptionRequiredError(ocrGate.message);
      }
      return;
    }

    const policy = await this.getUploadPolicyConfig();
    const gated =
      policy.requireSubscriptionForLargeNotes && pageCount > policy.largeNotePageThreshold;
    if (!gated) return;
    if (await this.usageTracking.hasPaidAccess(userId)) return;

    throw new SubscriptionRequiredError(
      `This document has ${pageCount} pages. Summarizing documents over ${policy.largeNotePageThreshold} pages (like full textbooks) is available on paid plans. Subscribe to continue.`,
    );
  }

  private async getUploadPolicyConfig() {
    const cfg = await this.prisma.platformConfig.findUnique({
      where: { key: 'GLOBAL' },
      select: {
        requireSubscriptionForLargeNotes: true,
        largeNotePageThreshold: true,
        requireSubscriptionForOcr: true,
      },
    });
    return {
      requireSubscriptionForLargeNotes: Boolean(cfg?.requireSubscriptionForLargeNotes),
      largeNotePageThreshold: cfg?.largeNotePageThreshold ?? 60,
      requireSubscriptionForOcr: Boolean(cfg?.requireSubscriptionForOcr),
    };
  }

  /** What the app should know before an upload (shown as hints / upgrade prompts). */
  async getUploadPolicy(userId: string) {
    const [policy, ocrGate, isSubscribed] = await Promise.all([
      this.getUploadPolicyConfig(),
      userId ? this.checkVisionOcrGate(userId) : Promise.resolve(null),
      userId ? this.usageTracking.hasPaidAccess(userId) : Promise.resolve(false),
    ]);
    return {
      ...policy,
      requireSubscriptionForOcr: Boolean(
        policy.requireSubscriptionForOcr || ocrGate?.blocked,
      ),
      isSubscribed,
      maxUploadMb: Math.round(NOTE_MAX_UPLOAD_BYTES / (1024 * 1024)),
      maxPages: MAX_PAGES,
    };
  }

  private async failNote(
    noteId: string,
    userId: string,
    title: string,
    usageRecordId: string | null,
    error: unknown,
  ) {
    const err = error as any;
    this.logger.error(`Note ${noteId} summarization failed: ${err?.message || err}`, err?.stack);
    const isSubscriptionGate = err instanceof SubscriptionRequiredError;
    const userMessage =
      isSubscriptionGate
        ? err.message
        : err instanceof BadRequestException
          ? String((err.getResponse() as any)?.message || err.message)
          : 'Something went wrong while summarizing. Your progress was saved — tap Retry to continue.';
    const errorCode = isSubscriptionGate
      ? 'SUBSCRIPTION_REQUIRED'
      : err instanceof BadRequestException
        ? 'INVALID_DOCUMENT'
        : 'PROCESSING_ERROR';

    // Refund the daily upload credit so a failed job doesn't cost the student.
    if (usageRecordId) await this.usageTracking.rollbackUsage(usageRecordId);

    const failed = await this.prisma.note
      .update({
        where: { id: noteId },
        data: {
          processingStatus: 'FAILED',
          processingStage: 'failed',
          processingError: userMessage,
          processingErrorCode: errorCode,
          usageRecordId: null,
          processingFinishedAt: new Date(),
        },
      })
      .catch(() => null);
    if (!failed) return; // note was deleted
    this.emit(userId, this.formatStatus(failed));

    void this.notifications.dispatchNotification({
      userId,
      title: isSubscriptionGate ? `🔒 Subscription required: ${title}` : `⚠️ Summary failed: ${title}`,
      body: userMessage,
      category: 'STUDY',
      deepLink: `/notesQuizes`,
      channels: { inApp: true, push: true, email: false },
    });
  }

  /** Persists progress (throttled unless `force`) and pushes it over Socket.io. */
  private async update(
    noteId: string,
    userId: string,
    data: Record<string, unknown>,
    force = false,
  ) {
    const now = Date.now();
    const last = this.lastProgressWrite.get(noteId) || 0;
    if (!force && now - last < 1500) {
      // Still push live progress over the socket even when skipping the DB write.
      this.emit(userId, { noteId, ...this.camelToStatus(data) });
      return;
    }
    this.lastProgressWrite.set(noteId, now);
    const updated = await this.prisma.note
      .update({ where: { id: noteId }, data: data as any })
      .catch(() => null);
    if (!updated) throw new NoteCancelledError();
    this.emit(userId, this.formatStatus(updated));
  }

  private camelToStatus(data: Record<string, unknown>) {
    const out: Record<string, unknown> = {};
    if (data.processingProgress !== undefined) out.progress = data.processingProgress;
    if (data.pagesProcessed !== undefined) out.pagesProcessed = data.pagesProcessed;
    if (data.chunksDone !== undefined) out.chunksDone = data.chunksDone;
    return out;
  }

  private emit(userId: string, payload: Record<string, unknown>) {
    try {
      this.gateway.emitNoteProgress(userId, payload);
    } catch {
      /* socket push is best-effort; clients also poll the status endpoint */
    }
  }

  private async ensureNotCancelled(noteId: string) {
    const exists = await this.prisma.note.findUnique({ where: { id: noteId }, select: { id: true } });
    if (!exists) throw new NoteCancelledError();
  }

  private async withRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (err: any) {
        if (err instanceof NoteCancelledError || err instanceof SubscriptionRequiredError) throw err;
        lastErr = err;
        const status = err?.status || err?.response?.status;
        if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) throw err;
        const delay = Math.min(30_000, 2000 * 2 ** i) + Math.floor(Math.random() * 1000);
        this.logger.warn(`AI call failed (attempt ${i + 1}/${attempts}): ${err?.message}. Retrying in ${delay}ms`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw lastErr;
  }

  /** Runs `worker` over items with at most `limit` in flight; preserves result order. */
  private async runPool<I, O>(items: I[], limit: number, worker: (item: I) => Promise<O>): Promise<O[]> {
    const results = new Array<O>(items.length);
    let next = 0;
    let failure: unknown = null;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length && !failure) {
        const i = next++;
        try {
          results[i] = await worker(items[i]);
        } catch (err) {
          failure = failure || err;
        }
      }
    });
    await Promise.all(runners);
    if (failure) throw failure;
    return results;
  }

  private async cleanupLocalSource(noteId: string, filePath: string | null) {
    if (!filePath) return;
    await this.safeUnlink(filePath);
    await this.prisma.note
      .update({ where: { id: noteId }, data: { sourceFilePath: null } })
      .catch(() => undefined);
  }

  private async safeUnlink(filePath?: string | null) {
    if (!filePath) return;
    await fs.promises.unlink(filePath).catch(() => undefined);
  }
}
