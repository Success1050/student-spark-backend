import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { PrismaService } from '../../../database/prisma.service.js';
import { StorageService } from '../../storage/storage.service.js';
import { OpenAiService } from './openai.service.js';
import { PdfParserService } from './pdf-parser.service.js';
import type { BookChapter } from '../../marketplace/drm/drm-watermark.service.js';

export type ChaptersStatus = 'PROCESSING' | 'READY' | 'NO_TEXT' | 'FAILED';

const MAX_PDF_BYTES = 60 * 1024 * 1024;
/** Characters of each page shown to the AI when it works out the chapter structure. */
const SAMPLE_PER_PAGE = 700;
const MAX_SAMPLE_CHARS = 48_000;
const MAX_CHAPTERS = 24;
/** A PROCESSING run older than this is assumed lost (server restart) and may be retried. */
const STALE_MS = 15 * 60 * 1000;
const RETRY_FAILED_MS = 6 * 60 * 60 * 1000;

const clean = (t: string) =>
  String(t || '')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/**
 * Builds the in-app reader's "Chapters" from the book's OWN PDF text, once per book, and caches it.
 * Chapter content is the real text of those pages (never invented); the AI only decides where
 * chapters start/end and writes the short summary, key points and self-check questions.
 */
@Injectable()
export class BookChaptersService {
  private readonly logger = new Logger(BookChaptersService.name);
  private readonly running = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly openAi: OpenAiService,
    private readonly pdf: PdfParserService,
  ) {}

  /** Cached chapters, or kicks off generation in the background and says so. */
  async getOrStart(itemId: string): Promise<{ status: ChaptersStatus; chapters: BookChapter[] }> {
    const item = await this.prisma.marketplaceItem.findUnique({
      where: { id: itemId },
      select: { id: true, chaptersJson: true, chaptersStatus: true, chaptersUpdatedAt: true },
    });
    if (!item) return { status: 'FAILED', chapters: [] };
    const status = (item.chaptersStatus || null) as ChaptersStatus | null;
    if (status === 'READY' && Array.isArray(item.chaptersJson)) {
      return { status, chapters: item.chaptersJson as unknown as BookChapter[] };
    }
    if (status === 'NO_TEXT') return { status, chapters: [] };
    const age = item.chaptersUpdatedAt ? Date.now() - item.chaptersUpdatedAt.getTime() : Infinity;
    const shouldStart =
      !status ||
      (status === 'PROCESSING' && age > STALE_MS && !this.running.has(itemId)) ||
      (status === 'FAILED' && age > RETRY_FAILED_MS);
    if (shouldStart) void this.generate(itemId);
    return { status: shouldStart || status === 'PROCESSING' ? 'PROCESSING' : (status as ChaptersStatus), chapters: [] };
  }

  /** Clear cached chapters (e.g. the seller replaced the file) so they are rebuilt on next open. */
  async reset(itemId: string) {
    await this.prisma.marketplaceItem
      .update({ where: { id: itemId }, data: { chaptersJson: null as any, chaptersStatus: null, chaptersUpdatedAt: null } })
      .catch(() => undefined);
  }

  async generate(itemId: string): Promise<ChaptersStatus> {
    if (this.running.has(itemId)) return 'PROCESSING';
    this.running.add(itemId);
    try {
      const item = await this.prisma.marketplaceItem.findUnique({
        where: { id: itemId },
        select: { id: true, title: true, courseCode: true, encryptedFileUrl: true, format: true },
      });
      if (!item) return 'FAILED';
      await this.prisma.marketplaceItem.update({
        where: { id: itemId },
        data: { chaptersStatus: 'PROCESSING', chaptersUpdatedAt: new Date() },
      });

      const url = item.encryptedFileUrl?.startsWith('http')
        ? this.storage.getAccessiblePdfUrl(item.encryptedFileUrl) || item.encryptedFileUrl
        : null;
      const isPdf = !item.format || String(item.format).toUpperCase() === 'PDF' || /\.pdf(\?|$)/i.test(item.encryptedFileUrl || '');
      if (!url || !isPdf) return this.finish(itemId, 'NO_TEXT');

      const res = await axios.get<ArrayBuffer>(url, {
        responseType: 'arraybuffer',
        timeout: 60_000,
        maxContentLength: MAX_PDF_BYTES,
      });
      const { pages } = await this.pdf.extractPageTexts(Buffer.from(res.data));
      const pageTexts = pages.map(clean);
      const totalChars = pageTexts.reduce((s, t) => s + t.length, 0);
      // Scanned books (images only) have no text layer: the PDF view is the way to read them.
      if (pageTexts.length === 0 || totalChars < 300) return this.finish(itemId, 'NO_TEXT');

      const chapters = await this.buildChapters(item.title, pageTexts);
      return this.finish(itemId, 'READY', chapters);
    } catch (err: any) {
      this.logger.warn(`Chapters for ${itemId} failed: ${err?.message}`);
      return this.finish(itemId, 'FAILED');
    } finally {
      this.running.delete(itemId);
    }
  }

  private async finish(itemId: string, status: ChaptersStatus, chapters?: BookChapter[]) {
    await this.prisma.marketplaceItem
      .update({
        where: { id: itemId },
        data: {
          chaptersStatus: status,
          chaptersUpdatedAt: new Date(),
          chaptersJson: status === 'READY' ? (chapters as any) : (null as any),
        },
      })
      .catch(() => undefined);
    return status;
  }

  /** Real page text grouped into chapters; AI picks the boundaries and writes study aids. */
  private async buildChapters(title: string, pages: string[]): Promise<BookChapter[]> {
    const n = pages.length;
    // Sample every page (or every k-th page for long books) so the prompt stays small.
    const step = Math.max(1, Math.ceil((n * SAMPLE_PER_PAGE) / MAX_SAMPLE_CHARS));
    const samples: string[] = [];
    for (let i = 0; i < n; i += step) {
      const t = pages[i].slice(0, SAMPLE_PER_PAGE).replace(/\s+/g, ' ');
      if (t) samples.push(`[Page ${i + 1}] ${t}`);
    }

    let plan: Array<{ title: string; startPage: number; summary?: string; keyPoints?: string[]; selfCheckQuestions?: any[] }> = [];
    try {
      const raw = await this.openAi.chatCompletion({
        taskType: 'SUMMARIZER',
        temperature: 0.1,
        maxTokens: 3500,
        systemPrompt: `You split a document into reading chapters for a student e-reader. You see the start of each page, tagged [Page N].
Rules:
- Use the document's own headings/sections where they exist (chapters, units, topics, or for short documents like a CV or letter: its sections).
- Chapters must be in page order, cover the whole document from page 1, and each starts on a page number you saw.
- At most ${MAX_CHAPTERS} chapters; a document of 1-3 pages may be a single chapter.
- summary (1-2 sentences), keyPoints (2-5 short points) and selfCheckQuestions (0-3 {question, answer}) must come ONLY from the text shown. Never invent facts.
Return ONLY JSON: {"chapters":[{"title":"...","startPage":1,"summary":"...","keyPoints":["..."],"selfCheckQuestions":[{"question":"...","answer":"..."}]}]}`,
        userPrompt: `Document title: ${title}\nTotal pages: ${n}\n\n${samples.join('\n')}`,
      });
      const s = String(raw || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
      const parsed = JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1));
      plan = Array.isArray(parsed?.chapters) ? parsed.chapters : [];
    } catch (err: any) {
      this.logger.warn(`Chapter plan AI failed (${title}): ${err?.message}. Using page ranges.`);
    }

    // Validate: increasing start pages within range, first chapter starts at page 1.
    let starts = plan
      .map((c) => ({ ...c, startPage: Math.round(Number(c?.startPage)) }))
      .filter((c) => c.title && Number.isFinite(c.startPage) && c.startPage >= 1 && c.startPage <= n)
      .sort((a, b) => a.startPage - b.startPage)
      .filter((c, i, arr) => i === 0 || c.startPage > arr[i - 1].startPage)
      .slice(0, MAX_CHAPTERS);
    if (!starts.length) {
      // Fallback without AI: honest page-range chapters of ~10 pages.
      const size = n <= 12 ? n : 10;
      starts = [];
      for (let p = 1; p <= n; p += size) {
        starts.push({ title: n <= size ? title : `Pages ${p}–${Math.min(n, p + size - 1)}`, startPage: p });
      }
    }
    if (starts[0].startPage !== 1) starts[0] = { ...starts[0], startPage: 1 };

    return starts.map((c, i) => {
      const from = c.startPage;
      const to = i + 1 < starts.length ? starts[i + 1].startPage - 1 : n;
      const text = pages
        .slice(from - 1, to)
        .map((t, k) => (to > from ? `— Page ${from + k} —\n${t}` : t))
        .join('\n\n');
      return {
        id: `ch-${i + 1}`,
        chapterNumber: i + 1,
        title: String(c.title).slice(0, 140),
        summary: String(c.summary || `Pages ${from}${to > from ? `–${to}` : ''}`).slice(0, 400),
        content: text.slice(0, 60_000),
        keyPoints: (Array.isArray(c.keyPoints) ? c.keyPoints : []).map((k: unknown) => String(k).slice(0, 200)).slice(0, 5),
        selfCheckQuestions: (Array.isArray(c.selfCheckQuestions) ? c.selfCheckQuestions : [])
          .filter((q: any) => q?.question && q?.answer)
          .map((q: any) => ({ question: String(q.question).slice(0, 300), answer: String(q.answer).slice(0, 500) }))
          .slice(0, 3),
      };
    });
  }
}
