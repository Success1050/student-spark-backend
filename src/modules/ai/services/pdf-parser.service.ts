import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { fromBuffer } from 'pdf2pic';
import { OpenAiService } from './openai.service.js';

/**
 * Merged from studentspark_backend/AIRoutes/uploadpdfRoute.js & utils/pdfToImages.js
 * Extracts text via pdf-extraction, strips CamScanner watermarks, and falls back to
 * batched GPT-4o-mini Vision OCR (5 pages per batch) when PDF is scanned.
 */
@Injectable()
export class PdfParserService {
  private readonly logger = new Logger(PdfParserService.name);

  constructor(private readonly openAiService: OpenAiService) {}

  async convertPdfBufferToBase64Images(pdfBuffer: Buffer): Promise<string[]> {
    const tmpDir = os.tmpdir();
    const savePath = `${tmpDir}/pdf2pic_${Date.now()}_${randomUUID()}`;
    fs.mkdirSync(savePath, { recursive: true });

    try {
      const converter = fromBuffer(pdfBuffer, {
        density: 120,
        saveFilename: 'page',
        savePath,
        format: 'jpg',
        width: 1200,
        height: 1200,
      });

      const results = await converter.bulk(-1, { responseType: 'base64' });
      const base64Images = (results || [])
        .filter((r): r is { base64: string } => Boolean(r && r.base64))
        .map((r) => r.base64);

      if (!base64Images.length) {
        throw new Error('PDF conversion returned no images');
      }
      return base64Images;
    } finally {
      try {
        if (fs.existsSync(savePath)) {
          fs.rmSync(savePath, { recursive: true, force: true });
        }
      } catch (cleanupErr) {
        this.logger.warn(`Cleanup warning: ${(cleanupErr as Error).message}`);
      }
    }
  }

  /**
   * Extracts text page by page (in page order). Pages that fail to parse come back as ''.
   * Used by the background note pipeline to decide, per page, whether OCR is needed.
   */
  async extractPageTexts(fileBuffer: Buffer): Promise<{ numPages: number; pages: string[] }> {
    const pages: string[] = [];
    const pagerender = async (pageData: any): Promise<string> => {
      let text = '';
      try {
        const content = await pageData.getTextContent({
          normalizeWhitespace: false,
          disableCombineTextItems: false,
        });
        let lastY: number | undefined;
        for (const item of content.items as Array<{ str: string; transform: number[] }>) {
          if (lastY === undefined || lastY === item.transform[5]) {
            text += item.str;
          } else {
            text += '\n' + item.str;
          }
          lastY = item.transform[5];
        }
      } catch {
        text = '';
      }
      pages.push(text);
      return text;
    };

    const pdfExtractModule = await import('pdf-extraction');
    const pdfExtract = pdfExtractModule.default || pdfExtractModule;
    const result = await pdfExtract(fileBuffer, { pagerender });
    const numPages = Number(result?.numpages) || pages.length;
    while (pages.length < numPages) pages.push('');
    return { numPages, pages: pages.map((p) => this.sanitizeUtf8Text(p)) };
  }

  /** Strips NUL bytes, unsafe control chars, and unpaired UTF-16 surrogates rejected by PostgreSQL UTF-8. */
  sanitizeUtf8Text(text: string): string {
    const stripped = (text || '')
      .replace(/\u0000/g, '')
      .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
    return Buffer.from(stripped, 'utf8').toString('utf8');
  }

  /** Strips scanner watermarks / page markers and invalid UTF-8 bytes from a page. */
  cleanPageText(text: string): string {
    return this.sanitizeUtf8Text(text)
      .replace(/--\s*\d+\s*of\s*\d+\s*--/g, '')
      .replace(/CamScanner/gi, '')
      .trim();
  }

  isPageTextUsable(text: string): boolean {
    return this.cleanPageText(text).replace(/\s+/g, '').length >= 40;
  }

  /**
   * Renders ONLY the given 1-based page numbers to base64 JPEGs.
   * Called in small windows so a 600-page scanned textbook never sits in memory all at once.
   */
  async renderPagesToBase64(pdfBuffer: Buffer, pageNumbers: number[]): Promise<string[]> {
    if (!pageNumbers.length) return [];
    const savePath = `${os.tmpdir()}/pdf2pic_${Date.now()}_${randomUUID()}`;
    fs.mkdirSync(savePath, { recursive: true });
    try {
      const converter = fromBuffer(pdfBuffer, {
        density: 120,
        saveFilename: 'page',
        savePath,
        format: 'jpg',
        width: 1200,
        height: 1200,
      });
      const results = await converter.bulk(pageNumbers, { responseType: 'base64' });
      return (results || [])
        .filter((r): r is typeof r & { base64: string } => Boolean(r && r.base64))
        .map((r) => r.base64);
    } finally {
      try {
        fs.rmSync(savePath, { recursive: true, force: true });
      } catch (cleanupErr) {
        this.logger.warn(`Cleanup warning: ${(cleanupErr as Error).message}`);
      }
    }
  }

  async extractTextFromPdfBuffer(
    fileBuffer: Buffer,
    opts?: { allowOcr?: boolean; onOcrBlocked?: () => never },
  ): Promise<string> {
    let pdfText = '';

    try {
      const pdfExtractModule = await import('pdf-extraction');
      const pdfExtract = pdfExtractModule.default || pdfExtractModule;
      const extracted = await pdfExtract(fileBuffer);
      pdfText = extracted?.text || '';
    } catch (err) {
      this.logger.warn(`Direct PDF text extraction failed, falling back to OCR: ${(err as Error).message}`);
    }

    const cleanText = pdfText
      .replace(/--\s*\d+\s*of\s*\d+\s*--/g, '')
      .replace(/CamScanner/gi, '')
      .replace(/\n/g, '')
      .trim();

    const hasNoText = !pdfText || cleanText.length < 50;

    if (hasNoText) {
      if (opts?.allowOcr === false) {
        if (opts.onOcrBlocked) opts.onOcrBlocked();
        throw new BadRequestException(
          'Scanned PDFs require Vision OCR, which is not included in your current plan.',
        );
      }
      this.logger.log('PDF appears scanned -> performing batched GPT-4o-mini Vision OCR');
      const images = await this.convertPdfBufferToBase64Images(fileBuffer);
      const batchSize = 5;
      const ocrTexts: string[] = [];

      for (let i = 0; i < images.length; i += batchSize) {
        const batch = images.slice(i, i + batchSize);
        this.logger.log(
          `OCR processing pages ${i + 1} to ${Math.min(i + batchSize, images.length)}...`,
        );
        const batchText = await this.openAiService.extractTextFromImageBatch(batch);
        ocrTexts.push(batchText);
      }
      pdfText = ocrTexts.join('\n\n');
    }

    return this.sanitizeUtf8Text(pdfText).trim();
  }
}
