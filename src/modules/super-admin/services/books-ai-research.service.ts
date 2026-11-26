import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  InstitutionType,
  MarketplaceItemStatus,
  MarketplaceVisibilityScope,
} from '@prisma/client';
import axios from 'axios';
import { createHash } from 'crypto';
import { PrismaService } from '../../../database/prisma.service.js';
import { OpenAiService } from '../../ai/services/openai.service.js';

interface RawBookCandidate {
  title: string;
  authorName: string;
  description: string;
  fileUrl: string;
  originalSourceUrl: string;
  coverUrl?: string;
  format: string;
  sourceProvider: string;
  licenseType: string;
  sourceUrlHash: string;
  subjects: string[];
}

@Injectable()
export class BooksAiResearchService {
  private readonly logger = new Logger(BooksAiResearchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly openAi: OpenAiService,
  ) {}

  private hashUrl(url: string): string {
    return createHash('sha256')
      .update(url.trim().toLowerCase())
      .digest('hex');
  }

  private async fetchFromGutendex(
    topic: string,
    max: number,
  ): Promise<RawBookCandidate[]> {
    const { data } = await axios.get(
      `https://gutendex.com/books?search=${encodeURIComponent(topic)}`,
      { timeout: 12000 },
    );
    const rows = Array.isArray(data?.results) ? data.results : [];
    const results: RawBookCandidate[] = [];

    for (const book of rows.slice(0, max)) {
      const formats = book?.formats || {};
      const fileUrl =
        formats['application/pdf'] ||
        formats['application/epub+zip'] ||
        formats['text/html'] ||
        formats['text/plain; charset=utf-8'];
      if (!fileUrl || typeof fileUrl !== 'string') continue;

      const coverUrl =
        formats['image/jpeg'] || formats['image/png'] || undefined;
      const authors = Array.isArray(book.authors)
        ? book.authors.map((a: any) => a.name).filter(Boolean).join(', ')
        : 'Classic Author';
      const originalSourceUrl = `https://www.gutenberg.org/ebooks/${book.id}`;

      results.push({
        title: String(book.title || 'Untitled Book').slice(0, 220),
        authorName: authors || 'Public Domain Author',
        description:
          Array.isArray(book.summaries) && book.summaries[0]
            ? String(book.summaries[0])
            : `Open public-domain academic & literature volume covering ${(book.subjects || []).slice(0, 3).join(', ') || topic}.`,
        fileUrl,
        originalSourceUrl,
        coverUrl,
        format: fileUrl.includes('.pdf')
          ? 'PDF'
          : fileUrl.includes('.epub')
            ? 'EPUB'
            : 'HTML',
        sourceProvider: 'GUTENDEX',
        licenseType: 'PUBLIC_DOMAIN',
        sourceUrlHash: this.hashUrl(originalSourceUrl),
        subjects: Array.isArray(book.subjects) ? book.subjects.slice(0, 5) : [],
      });
    }

    return results;
  }

  private async fetchFromDoabOrOapen(
    provider: 'DOAB' | 'OAPEN',
    topic: string,
    max: number,
  ): Promise<RawBookCandidate[]> {
    const baseUrl =
      provider === 'DOAB'
        ? 'https://directory.doabooks.org'
        : 'https://library.oapen.org';

    const { data } = await axios.get(
      `${baseUrl}/rest/search?query=${encodeURIComponent(topic)}&expand=metadata,bitstreams`,
      { timeout: 14000 },
    );

    const rows = Array.isArray(data) ? data : [];
    const results: RawBookCandidate[] = [];

    for (const item of rows.slice(0, max)) {
      const meta: Array<{ key: string; value: string }> = Array.isArray(item?.metadata)
        ? item.metadata
        : [];
      const getMeta = (k: string) =>
        meta.find((m) => m.key === k)?.value || '';
      const getAllMeta = (k: string) =>
        meta.filter((m) => m.key === k).map((m) => m.value);

      const title = item.name || getMeta('dc.title');
      if (!title) continue;

      const bitstreams: any[] = Array.isArray(item?.bitstreams)
        ? item.bitstreams
        : [];
      const pdfStream = bitstreams.find(
        (b) =>
          String(b?.mimeType || '').includes('pdf') ||
          String(b?.name || '').toLowerCase().endsWith('.pdf'),
      );
      const handleUrl =
        getMeta('dc.identifier.uri') ||
        (item.handle ? `${baseUrl}/handle/${item.handle}` : '');

      const fileUrl = pdfStream?.retrieveLink
        ? `${baseUrl}${pdfStream.retrieveLink}`
        : handleUrl;
      if (!fileUrl) continue;

      const authors =
        getAllMeta('dc.contributor.author').join(', ') ||
        getAllMeta('dc.contributor.editor').join(', ') ||
        'Academic Publisher';
      const abstractText =
        getMeta('dc.description.abstract') ||
        `Peer-reviewed open-access textbook on ${topic} sourced from ${provider}.`;
      const license =
        getMeta('oapen.license') ||
        getMeta('dc.rights.uri') ||
        'CC-BY-4.0';

      results.push({
        title: String(title).slice(0, 220),
        authorName: authors.slice(0, 160),
        description: abstractText.slice(0, 1200),
        fileUrl,
        originalSourceUrl: handleUrl || fileUrl,
        format: 'PDF',
        sourceProvider: provider,
        licenseType: license.includes('creativecommons') ? 'CC-BY-4.0' : 'OPEN_ACCESS',
        sourceUrlHash: this.hashUrl(handleUrl || fileUrl),
        subjects: getAllMeta('dc.subject.other').slice(0, 5),
      });
    }

    return results;
  }

  private async fetchFromOpenLibrary(
    topic: string,
    max: number,
  ): Promise<RawBookCandidate[]> {
    const { data } = await axios.get(
      `https://openlibrary.org/search.json?q=${encodeURIComponent(topic)}&has_fulltext=true&limit=${max}`,
      { timeout: 12000 },
    );
    const docs = Array.isArray(data?.docs) ? data.docs : [];
    const results: RawBookCandidate[] = [];

    for (const doc of docs) {
      if (!doc?.title || !Array.isArray(doc.ia) || !doc.ia[0]) continue;
      const iaId = doc.ia[0];
      const originalSourceUrl = `https://openlibrary.org${doc.key || `/works/${iaId}`}`;
      const fileUrl = `https://archive.org/details/${iaId}`;
      const coverUrl = doc.cover_i
        ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg`
        : undefined;

      results.push({
        title: String(doc.title).slice(0, 220),
        authorName: Array.isArray(doc.author_name)
          ? doc.author_name.slice(0, 3).join(', ')
          : 'Open Library Author',
        description: `Open-access academic text related to ${topic}${doc.first_publish_year ? ` (First published ${doc.first_publish_year})` : ''}.`,
        fileUrl,
        originalSourceUrl,
        coverUrl,
        format: 'PDF',
        sourceProvider: 'OPEN_LIBRARY',
        licenseType: 'OPEN_ACCESS',
        sourceUrlHash: this.hashUrl(originalSourceUrl),
        subjects: Array.isArray(doc.subject) ? doc.subject.slice(0, 5) : [],
      });
    }

    return results;
  }

  async runBookFetch(
    actorId: string,
    params: {
      topic: string;
      institutionType?: InstitutionType;
      providers?: string[];
      maxBooks?: number;
    },
  ) {
    const topic = params.topic?.trim();
    if (!topic) {
      throw new BadRequestException(
        'Search topic or subject is required for AI Book Fetching',
      );
    }

    const maxBooks = Math.min(12, Math.max(2, Number(params.maxBooks) || 6));
    const runtimeAi = await this.openAi.getRuntimeAiConfig('RESEARCH');

    const run = await this.prisma.aiResearchRun.create({
      data: {
        runType: 'BOOKS',
        triggeredById: actorId,
        categories: [params.institutionType || 'UNIVERSITY'],
        customQuery: topic,
        status: 'RUNNING',
        providerUsed: runtimeAi.provider,
        modelUsed: runtimeAi.model,
      },
    });

    const requestedProviders =
      params.providers && params.providers.length > 0
        ? params.providers.map((p) => p.toUpperCase())
        : ['DOAB', 'OAPEN', 'GUTENDEX', 'OPEN_LIBRARY'];

    const perProviderMax = Math.max(
      2,
      Math.ceil(maxBooks / requestedProviders.length) + 1,
    );
    const rawCandidates: RawBookCandidate[] = [];
    const errors: string[] = [];
    let sourcesScanned = 0;

    for (const provider of requestedProviders) {
      sourcesScanned += 1;
      try {
        if (provider === 'GUTENDEX') {
          rawCandidates.push(...(await this.fetchFromGutendex(topic, perProviderMax)));
        } else if (provider === 'DOAB' || provider === 'OAPEN') {
          rawCandidates.push(
            ...(await this.fetchFromDoabOrOapen(provider, topic, perProviderMax)),
          );
        } else if (
          provider === 'OPEN_LIBRARY' ||
          provider === 'OPENSTAX' ||
          provider === 'OPEN_TEXTBOOK_LIBRARY'
        ) {
          rawCandidates.push(
            ...(await this.fetchFromOpenLibrary(topic, perProviderMax)),
          );
        }
      } catch (err: any) {
        const msg = `${provider}: ${err?.message || String(err)}`;
        this.logger.warn(`[BooksAiResearch] Provider warning — ${msg}`);
        errors.push(msg);
      }
    }

    const uniqueMap = new Map<string, RawBookCandidate>();
    for (const c of rawCandidates) {
      if (!uniqueMap.has(c.sourceUrlHash)) uniqueMap.set(c.sourceUrlHash, c);
    }

    const hashes = Array.from(uniqueMap.keys());
    const existing =
      hashes.length > 0
        ? await this.prisma.marketplaceItem.findMany({
            where: { sourceUrlHash: { in: hashes } },
            select: { sourceUrlHash: true },
          })
        : [];
    const existingSet = new Set(existing.map((e) => e.sourceUrlHash));
    const fresh = Array.from(uniqueMap.values())
      .filter((c) => !existingSet.has(c.sourceUrlHash))
      .slice(0, maxBooks);
    const duplicatesSkipped = uniqueMap.size - fresh.length;

    const queuedBooks: any[] = [];

    if (fresh.length > 0) {
      let aiEnrichments: any[] = [];
      try {
        const rawAi = await this.openAi.chatCompletion({
          taskType: 'RESEARCH',
          temperature: 0.25,
          systemPrompt: `You are StudentSpark's Academic E-Library Curator AI.
Given open-access books fetched from verified repositories, clean and classify each for African/Nigerian students.
Return ONLY valid JSON:
{
  "books": [
    {
      "index": 0,
      "keep": true,
      "title": "Clean textbook title",
      "description": "Clear 2-3 sentence student-oriented overview",
      "courseCode": "e.g. CSC 201 or PHY-SS2 or ECO 101",
      "institutionType": "UNIVERSITY | POLYTECHNIC | SECONDARY | OTHER",
      "facultyName": "e.g. Faculty of Science",
      "departmentName": "e.g. Computer Science",
      "levelName": "e.g. 200L or SS 2 or ND 1",
      "aiQualityScore": 86,
      "aiReviewNotes": "Peer-reviewed open textbook aligned with curriculum"
    }
  ]
}`,
          userPrompt: `Requested Topic: ${topic}\nTarget Institution Type: ${params.institutionType || 'UNIVERSITY'}\n\nBooks:\n${JSON.stringify(
            fresh.map((b, index) => ({
              index,
              title: b.title,
              author: b.authorName,
              provider: b.sourceProvider,
              license: b.licenseType,
              subjects: b.subjects,
              description: b.description.slice(0, 450),
            })),
          )}`,
        });
        const parsed = this.openAi.cleanJsonOutput<{ books?: any[] }>(rawAi, {
          books: [],
        });
        if (Array.isArray(parsed?.books)) aiEnrichments = parsed.books;
      } catch (err: any) {
        errors.push(`AI book enrichment fallback: ${err?.message || String(err)}`);
      }

      const aiMap = new Map<number, any>();
      for (const b of aiEnrichments) {
        if (typeof b?.index === 'number') aiMap.set(b.index, b);
      }

      for (let i = 0; i < fresh.length; i++) {
        const cand = fresh[i];
        const ai = aiMap.get(i);
        if (ai && ai.keep === false) continue;

        const instType: InstitutionType =
          ai?.institutionType === 'SECONDARY'
            ? InstitutionType.SECONDARY
            : ai?.institutionType === 'POLYTECHNIC'
              ? InstitutionType.POLYTECHNIC
              : ai?.institutionType === 'OTHER'
                ? InstitutionType.OTHER
                : params.institutionType || InstitutionType.UNIVERSITY;

        try {
          const saved = await this.prisma.marketplaceItem.create({
            data: {
              sellerId: actorId,
              title: String(ai?.title || cand.title).slice(0, 220),
              description: String(ai?.description || cand.description),
              authorName: cand.authorName,
              courseCode: String(ai?.courseCode || 'GENERAL')
                .toUpperCase()
                .slice(0, 24),
              institutionType: instType,
              visibilityScope: MarketplaceVisibilityScope.PUBLIC_MARKETPLACE,
              facultyName: ai?.facultyName || null,
              departmentName: ai?.departmentName || null,
              levelName: ai?.levelName || null,
              priceKobo: 0,
              isFree: true,
              coverUrl: cand.coverUrl || null,
              encryptedFileUrl: cand.fileUrl,
              pageCount: 100,
              format: cand.format,
              materialType: 'BOOK',
              status: MarketplaceItemStatus.PENDING,
              isPlatformOwned: true,
              isAiFetched: true,
              sourceProvider: cand.sourceProvider,
              originalSourceUrl: cand.originalSourceUrl,
              sourceUrlHash: cand.sourceUrlHash,
              licenseType: cand.licenseType,
              aiQualityScore: Math.min(
                100,
                Math.max(0, Number(ai?.aiQualityScore) || 78),
              ),
              aiReviewNotes:
                ai?.aiReviewNotes ||
                `Fetched from ${cand.sourceProvider} (${cand.licenseType}). Pending SuperAdmin approval.`,
            },
          });
          queuedBooks.push(saved);
        } catch (err: any) {
          this.logger.debug(`Skipped book insert: ${err?.message}`);
        }
      }
    }

    const finishedRun = await this.prisma.aiResearchRun.update({
      where: { id: run.id },
      data: {
        sourcesScanned,
        itemsFound: rawCandidates.length,
        itemsQueued: queuedBooks.length,
        duplicatesSkipped,
        status: 'COMPLETED',
        errorLog: errors.length > 0 ? errors.join('\n') : null,
        completedAt: new Date(),
      },
    });

    return {
      success: true,
      run: finishedRun,
      queuedBooks,
      message: `AI Book Discovery queued ${queuedBooks.length} open-access book(s) for SuperAdmin review.`,
    };
  }
}
