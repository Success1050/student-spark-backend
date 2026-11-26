import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  OpportunityCategory,
  OpportunityStatus,
  OpportunityTargetScope,
} from '@prisma/client';
import axios from 'axios';
import * as cheerio from 'cheerio';
import { createHash } from 'crypto';
import { XMLParser } from 'fast-xml-parser';
import { PrismaService } from '../../../database/prisma.service.js';
import { OpenAiService } from '../../ai/services/openai.service.js';
import {
  decodeHtmlEntities,
  stripAndCleanHtml,
} from '../../../common/utils/html-text.util.js';

export interface ResearchSourceConfig {
  id: string;
  name: string;
  category: OpportunityCategory | string;
  type: 'RSS' | 'HTML';
  url: string;
  domain: string;
  enabled: boolean;
}

interface ScrapedRawCandidate {
  title: string;
  applyUrl: string;
  snippet: string;
  imageUrl?: string;
  publishedAt?: string;
  sourceName: string;
  sourceDomain: string;
  category: OpportunityCategory;
  sourceUrlHash: string;
}

@Injectable()
export class OpportunitiesResearchService {
  private readonly logger = new Logger(OpportunitiesResearchService.name);
  private readonly xmlParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
  });

  constructor(
    private readonly prisma: PrismaService,
    private readonly openAi: OpenAiService,
  ) {}

  private normalizeUrl(raw: string): string {
    try {
      const u = new URL(raw.trim());
      u.hash = '';
      u.searchParams.delete('utm_source');
      u.searchParams.delete('utm_medium');
      u.searchParams.delete('utm_campaign');
      return u.toString().replace(/\/$/, '');
    } catch {
      return raw.trim();
    }
  }

  private hashUrl(url: string): string {
    return createHash('sha256')
      .update(this.normalizeUrl(url).toLowerCase())
      .digest('hex');
  }

  private stripHtml(html: string): string {
    return stripAndCleanHtml(html);
  }

  private static readonly JUNK_IMAGE_REGEX =
    /(\.svg(\?|$)|\.ico(\?|$)|gravatar\.com|s\.w\.org\/images\/core\/emoji|twemoji|1x1|spacer|blank\.gif|pixel|doubleclick|google-analytics|facebook\.com\/tr|feeds\.feedburner\.com|scorecardresearch|\/avatar|\/emoji)/i;

  private resolveAndValidateImageUrl(
    rawUrl?: string | null,
    baseUrl?: string,
  ): string | undefined {
    if (!rawUrl || typeof rawUrl !== 'string') return undefined;
    let candidate = decodeHtmlEntities(rawUrl).trim();
    if (
      !candidate ||
      candidate.length > 1000 ||
      /^(data:|javascript:|blob:|about:)/i.test(candidate)
    ) {
      return undefined;
    }

    if (candidate.startsWith('//')) {
      candidate = `https:${candidate}`;
    }

    let resolved = candidate;
    if (baseUrl) {
      try {
        resolved = new URL(candidate, baseUrl).toString();
      } catch {
        return undefined;
      }
    }

    if (!/^https?:\/\//i.test(resolved)) return undefined;
    if (OpportunitiesResearchService.JUNK_IMAGE_REGEX.test(resolved)) {
      return undefined;
    }
    return resolved;
  }

  private pickFirstSrcFromSrcset(srcset?: string | null): string | undefined {
    if (!srcset || typeof srcset !== 'string') return undefined;
    const entries = srcset
      .split(',')
      .map((part) => part.trim().split(/\s+/))
      .filter((tokens) => Boolean(tokens[0]));
    if (entries.length === 0) return undefined;

    let bestUrl = entries[0][0];
    let bestWidth = -1;
    for (const [url, descriptor] of entries) {
      const wMatch = descriptor?.match(/^(\d+)w$/i);
      if (wMatch) {
        const w = Number(wMatch[1]);
        if (w > bestWidth) {
          bestWidth = w;
          bestUrl = url;
        }
      }
    }
    return bestUrl;
  }

  private isTinyImageElement(
    $: cheerio.CheerioAPI,
    el: any,
  ): boolean {
    const wAttr = $(el).attr('width');
    const hAttr = $(el).attr('height');
    const w = wAttr ? Number(String(wAttr).replace(/px$/i, '').trim()) : NaN;
    const h = hAttr ? Number(String(hAttr).replace(/px$/i, '').trim()) : NaN;
    if (!Number.isNaN(w) && w > 0 && w < 120) return true;
    if (!Number.isNaN(h) && h > 0 && h < 120) return true;
    return false;
  }

  private extractImgFromContainer(
    $: cheerio.CheerioAPI,
    elements: cheerio.Cheerio<any>,
    baseUrl?: string,
  ): string | undefined {
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      if (this.isTinyImageElement($, el)) continue;
      const $el = $(el);
      const rawCandidate =
        $el.attr('data-src') ||
        $el.attr('data-lazy-src') ||
        $el.attr('data-original') ||
        $el.attr('src') ||
        this.pickFirstSrcFromSrcset($el.attr('srcset') || $el.attr('data-srcset'));
      const valid = this.resolveAndValidateImageUrl(rawCandidate, baseUrl);
      if (valid) return valid;
    }
    return undefined;
  }

  private extractImgFromHtmlSnippet(
    html: string,
    baseUrl?: string,
  ): string | undefined {
    if (!html || !html.includes('<')) return undefined;
    try {
      const $ = cheerio.load(html);
      return this.extractImgFromContainer($, $('img'), baseUrl);
    } catch {
      return undefined;
    }
  }

  private extractRssImage(
    rawItem: any,
    rawHtmlFields: string[],
    baseUrl: string,
  ): string | undefined {
    const toArr = (v: any): any[] => (Array.isArray(v) ? v : v ? [v] : []);

    // 1. Check <enclosure>
    for (const enc of toArr(rawItem?.enclosure)) {
      const mime = String(enc?.['@_type'] || '').toLowerCase();
      const rawUrl = enc?.['@_url'] || enc?.url;
      if (mime && !mime.startsWith('image/')) continue;
      if (!mime && /\.(mp3|mp4|m4a|wav|pdf|zip)(\?|$)/i.test(String(rawUrl || ''))) {
        continue;
      }
      const valid = this.resolveAndValidateImageUrl(rawUrl, baseUrl);
      if (valid) return valid;
    }

    // 2. Check media:content / media:thumbnail / media:group
    const mediaNodes = [
      ...toArr(rawItem?.['media:content']),
      ...toArr(rawItem?.['media:thumbnail']),
      ...toArr(rawItem?.['media:group']?.['media:content']),
      ...toArr(rawItem?.['media:group']?.['media:thumbnail']),
    ].filter((node) => {
      const type = String(node?.['@_type'] || '').toLowerCase();
      const medium = String(node?.['@_medium'] || '').toLowerCase();
      if (type && !type.startsWith('image/')) return false;
      if (medium && medium !== 'image') return false;
      const u = String(node?.['@_url'] || node?.url || '');
      if (/\.(mp3|mp4|m4a|wav|pdf|zip)(\?|$)/i.test(u)) return false;
      return true;
    });

    mediaNodes.sort(
      (a, b) => (Number(b?.['@_width']) || 0) - (Number(a?.['@_width']) || 0),
    );

    for (const node of mediaNodes) {
      const valid = this.resolveAndValidateImageUrl(
        node?.['@_url'] || node?.url,
        baseUrl,
      );
      if (valid) return valid;
    }

    // 3. Check <image> element on RSS/Atom item
    const itemImage = rawItem?.image;
    const rawItemImgUrl =
      typeof itemImage === 'string'
        ? itemImage
        : itemImage?.url || itemImage?.['#text'] || itemImage?.['@_href'];
    const validItemImg = this.resolveAndValidateImageUrl(rawItemImgUrl, baseUrl);
    if (validItemImg) return validItemImg;

    // 4. Fallback: inline <img> inside content:encoded / description / summary
    for (const html of rawHtmlFields) {
      const inline = this.extractImgFromHtmlSnippet(html, baseUrl);
      if (inline) return inline;
    }

    return undefined;
  }

  private extractImageFromJsonLd($: cheerio.CheerioAPI): string | undefined {
    const scripts = $('script[type="application/ld+json"]');
    const allNodes: any[] = [];

    scripts.each((_idx, el) => {
      const rawJson = $(el).contents().text()?.trim();
      if (!rawJson) return;
      try {
        const parsed = JSON.parse(rawJson);
        const pushNode = (node: any) => {
          if (!node || typeof node !== 'object') return;
          if (Array.isArray(node)) {
            node.forEach(pushNode);
            return;
          }
          if (Array.isArray(node['@graph'])) {
            node['@graph'].forEach(pushNode);
          }
          allNodes.push(node);
        };
        pushNode(parsed);
      } catch {
        // Ignore malformed JSON-LD blocks
      }
    });

    const isArticleNode = (node: any) => {
      const t = Array.isArray(node?.['@type'])
        ? node['@type'].join(' ')
        : String(node?.['@type'] || '');
      return /Article|NewsArticle|BlogPosting|WebPage/i.test(t);
    };

    const prioritized = [
      ...allNodes.filter(isArticleNode),
      ...allNodes.filter((n) => !isArticleNode(n)),
    ];

    const pickUrl = (imgVal: any): string | undefined => {
      if (!imgVal) return undefined;
      if (typeof imgVal === 'string') return imgVal;
      if (Array.isArray(imgVal)) {
        for (const entry of imgVal) {
          const found = pickUrl(entry);
          if (found) return found;
        }
        return undefined;
      }
      if (typeof imgVal === 'object') {
        return imgVal.url || imgVal.contentUrl || imgVal['@id'];
      }
      return undefined;
    };

    for (const node of prioritized) {
      const candidate = pickUrl(node?.image);
      if (candidate) return candidate;
    }
    return undefined;
  }

  async extractArticleImageFromUrl(
    articleUrl: string,
  ): Promise<string | undefined> {
    if (!articleUrl || !articleUrl.startsWith('http')) return undefined;
    try {
      const resp = await axios.get<string>(articleUrl, {
        timeout: 7000,
        maxContentLength: 2_500_000,
        responseType: 'text',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,*/*',
        },
      });

      const contentType = String(resp.headers?.['content-type'] || '').toLowerCase();
      if (contentType && !contentType.includes('html') && !contentType.includes('xml')) {
        return undefined;
      }
      if (typeof resp.data !== 'string' || !resp.data) return undefined;

      const $ = cheerio.load(resp.data);

      const metaCandidates = [
        $('meta[property="og:image:secure_url"]').attr('content'),
        $('meta[property="og:image"]').attr('content'),
        $('meta[name="og:image"]').attr('content'),
        $('meta[name="twitter:image"]').attr('content'),
        $('meta[property="twitter:image"]').attr('content'),
        $('meta[name="twitter:image:src"]').attr('content'),
        $('link[rel="image_src"]').attr('href'),
        this.extractImageFromJsonLd($),
      ];

      for (const candidate of metaCandidates) {
        const valid = this.resolveAndValidateImageUrl(candidate, articleUrl);
        if (valid) return valid;
      }

      const featuredImgs = $(
        'article img.wp-post-image, .post-thumbnail img, .featured-image img, article figure img, .entry-content img, main article img, article img, main img',
      );
      return this.extractImgFromContainer($, featuredImgs, articleUrl);
    } catch {
      return undefined;
    }
  }

  private async enrichCandidatesWithImages(
    candidates: ScrapedRawCandidate[],
    concurrency = 4,
  ): Promise<void> {
    const missing = candidates.filter(
      (c) => !c.imageUrl && c.applyUrl.startsWith('http'),
    );
    if (missing.length === 0) return;

    let cursor = 0;
    const workerCount = Math.min(concurrency, missing.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= missing.length) break;
        const cand = missing[idx];
        cand.imageUrl = await this.extractArticleImageFromUrl(cand.applyUrl);
      }
    });
    await Promise.all(workers);
  }

  private toOpportunityCategory(cat?: string): OpportunityCategory {
    const normalized = String(cat || '').toUpperCase();
    if (normalized === 'NEWS') return OpportunityCategory.NEWS;
    if (normalized === 'JOB_VACANCY' || normalized === 'JOB') {
      return OpportunityCategory.JOB_VACANCY;
    }
    if (normalized === 'ACADEMIC_EVENT' || normalized === 'EVENT') {
      return OpportunityCategory.ACADEMIC_EVENT;
    }
    if (normalized === 'GRANT_HACKATHON' || normalized === 'HACKATHON') {
      return OpportunityCategory.GRANT_HACKATHON;
    }
    return OpportunityCategory.SCHOLARSHIP;
  }

  private async scrapeRssSource(
    src: ResearchSourceConfig,
    maxItems: number,
  ): Promise<ScrapedRawCandidate[]> {
    const { data } = await axios.get<string>(src.url, {
      timeout: 12000,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (compatible; StudentSparkResearchBot/2.0; +https://studentspark.ng)',
        Accept: 'application/rss+xml, application/xml, text/xml, */*',
      },
      responseType: 'text',
    });

    const parsed = this.xmlParser.parse(data);
    const channelItems = parsed?.rss?.channel?.item || parsed?.feed?.entry || [];
    const list = Array.isArray(channelItems) ? channelItems : [channelItems];
    const results: ScrapedRawCandidate[] = [];

    for (const rawItem of list.slice(0, maxItems)) {
      if (!rawItem) continue;
      const title = this.stripHtml(
        typeof rawItem.title === 'object'
          ? rawItem.title['#text'] || ''
          : String(rawItem.title || ''),
      );
      let link = '';
      if (typeof rawItem.link === 'string') {
        link = rawItem.link;
      } else if (Array.isArray(rawItem.link)) {
        link = rawItem.link.find((l: any) => l?.['@_href'])?.['@_href'] || '';
      } else if (rawItem.link && typeof rawItem.link === 'object') {
        link = rawItem.link['@_href'] || rawItem.link['#text'] || '';
      }
      if (!title || !link || !link.startsWith('http')) continue;

      const rawFields = [
        rawItem['content:encoded'],
        rawItem.description,
        rawItem.summary,
        rawItem.content,
      ];
      const rawHtmlStrings = rawFields
        .map((f) => (f && typeof f === 'object' ? f['#text'] || '' : String(f || '')))
        .filter(Boolean);

      const rawDesc = rawHtmlStrings[0] || '';
      const snippet = this.stripHtml(rawDesc).slice(0, 1200);

      const normalized = this.normalizeUrl(link);
      const imageUrl = this.extractRssImage(rawItem, rawHtmlStrings, normalized);

      results.push({
        title: title.slice(0, 220),
        applyUrl: normalized,
        snippet: snippet || title,
        imageUrl,
        publishedAt: rawItem.pubDate || rawItem.published || rawItem.updated,
        sourceName: src.name,
        sourceDomain: src.domain,
        category: this.toOpportunityCategory(src.category),
        sourceUrlHash: this.hashUrl(normalized),
      });
    }

    return results;
  }

  private async scrapeHtmlSource(
    src: ResearchSourceConfig,
    maxItems: number,
  ): Promise<ScrapedRawCandidate[]> {
    const { data } = await axios.get<string>(src.url, {
      timeout: 12000,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,*/*',
      },
      responseType: 'text',
    });

    const $ = cheerio.load(data);
    const seen = new Set<string>();
    const results: ScrapedRawCandidate[] = [];

    $(
      'article a, h2 a, h3 a, .job-title a, a[href*="/job"], a[href*="/hackathon"], a[href*="/scholarship"]',
    ).each((_idx, el) => {
      if (results.length >= maxItems) return;
      const href = $(el).attr('href');
      const text = $(el).text().replace(/\s+/g, ' ').trim();
      if (!href || text.length < 12) return;

      let fullUrl = href;
      if (href.startsWith('/')) {
        try {
          const base = new URL(src.url);
          fullUrl = `${base.origin}${href}`;
        } catch {
          return;
        }
      }
      if (!fullUrl.startsWith('http')) return;
      const normalized = this.normalizeUrl(fullUrl);
      if (seen.has(normalized)) return;
      seen.add(normalized);

      const container = $(el).closest('article, .post, .card, li, div');
      const parentSnippet = container
        .text()
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 600);
      const cardImageUrl = this.extractImgFromContainer(
        $,
        container.find('img'),
        src.url,
      );

      results.push({
        title: text.slice(0, 220),
        applyUrl: normalized,
        snippet: parentSnippet || text,
        imageUrl: cardImageUrl,
        sourceName: src.name,
        sourceDomain: src.domain,
        category: this.toOpportunityCategory(src.category),
        sourceUrlHash: this.hashUrl(normalized),
      });
    });

    return results;
  }

  async runResearch(
    actorId: string | null,
    params: {
      categories?: string[];
      customQuery?: string;
      maxPerSource?: number;
    } = {},
  ) {
    const config = await this.prisma.platformConfig.findUnique({
      where: { key: 'GLOBAL' },
    });

    const allSources = Array.isArray(config?.aiResearchSourcesJson)
      ? (config.aiResearchSourcesJson as unknown as ResearchSourceConfig[])
      : [];

    const requestedCategories =
      params.categories && params.categories.length > 0
        ? params.categories.map((c) => this.toOpportunityCategory(c))
        : [
            OpportunityCategory.SCHOLARSHIP,
            OpportunityCategory.NEWS,
            OpportunityCategory.JOB_VACANCY,
            OpportunityCategory.ACADEMIC_EVENT,
            OpportunityCategory.GRANT_HACKATHON,
          ];

    const selectedSources = allSources.filter(
      (s) =>
        s.enabled &&
        requestedCategories.includes(this.toOpportunityCategory(s.category)),
    );

    const runtimeAi = await this.openAi.getRuntimeAiConfig('RESEARCH');
    const run = await this.prisma.aiResearchRun.create({
      data: {
        runType: 'OPPORTUNITIES',
        triggeredById: actorId || null,
        categories: requestedCategories,
        customQuery: params.customQuery?.trim() || null,
        status: 'RUNNING',
        providerUsed: runtimeAi.provider,
        modelUsed: runtimeAi.model,
      },
    });

    const maxPerSource = Math.min(10, Math.max(2, Number(params.maxPerSource) || 5));
    const scrapedCandidates: ScrapedRawCandidate[] = [];
    const errors: string[] = [];
    let sourcesScanned = 0;

    for (const src of selectedSources) {
      sourcesScanned += 1;
      try {
        const items =
          src.type === 'HTML'
            ? await this.scrapeHtmlSource(src, maxPerSource)
            : await this.scrapeRssSource(src, maxPerSource);
        scrapedCandidates.push(...items);
      } catch (err: any) {
        const msg = `${src.name}: ${err?.message || String(err)}`;
        this.logger.warn(`[OpportunitiesResearch] Source skipped — ${msg}`);
        errors.push(msg);
      }
    }

    let filtered = scrapedCandidates;
    if (params.customQuery?.trim()) {
      const tokens = params.customQuery
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length > 2);
      if (tokens.length > 0) {
        const matched = scrapedCandidates.filter((c) => {
          const hay = `${c.title} ${c.snippet} ${c.sourceName}`.toLowerCase();
          return tokens.some((tok) => hay.includes(tok));
        });
        if (matched.length > 0) {
          filtered = matched;
        }
      }
    }

    const uniqueByHash = new Map<string, ScrapedRawCandidate>();
    for (const cand of filtered) {
      if (!uniqueByHash.has(cand.sourceUrlHash)) {
        uniqueByHash.set(cand.sourceUrlHash, cand);
      }
    }
    const candidateHashes = Array.from(uniqueByHash.keys());
    const existingRows =
      candidateHashes.length > 0
        ? await this.prisma.curatedOpportunity.findMany({
            where: { sourceUrlHash: { in: candidateHashes } },
            select: { sourceUrlHash: true },
          })
        : [];
    const existingSet = new Set(existingRows.map((r) => r.sourceUrlHash));

    const freshCandidates = Array.from(uniqueByHash.values()).filter(
      (c) => !existingSet.has(c.sourceUrlHash),
    );
    const duplicatesSkipped = uniqueByHash.size - freshCandidates.length;

    let itemsQueued = 0;
    const batchToVerify = freshCandidates.slice(0, 18);

    if (batchToVerify.length > 0) {
      const imageEnrichPromise = this.enrichCandidatesWithImages(
        batchToVerify,
        4,
      ).catch(() => undefined);

      let aiResults: Array<{
        index: number;
        keep: boolean;
        title?: string;
        summary?: string;
        fullContent?: string;
        organizationName?: string;
        locationOrCountry?: string;
        benefitOrSalary?: string;
        eligibilitySummary?: string;
        tags?: string[];
        deadlineIso?: string | null;
        eventStartIso?: string | null;
        targetScope?: OpportunityTargetScope;
        aiConfidenceScore?: number;
        aiVerificationNotes?: string;
      }> = [];

      try {
        const promptList = batchToVerify.map((c, index) => ({
          index,
          category: c.category,
          sourceName: c.sourceName,
          sourceDomain: c.sourceDomain,
          title: c.title,
          snippet: c.snippet.slice(0, 600),
          url: c.applyUrl,
        }));

        const rawAi = await this.openAi.chatCompletion({
          taskType: 'RESEARCH',
          temperature: 0.2,
          systemPrompt: `You are StudentSpark's Education Research & Verification AI.
Evaluate the scraped items from verified scholarship, education news, job, and academic event sources.
Reject clickbait, spam, or obviously expired listings by setting "keep": false.
For legitimate items relevant to Nigerian/African university, polytechnic, or secondary school students/educators, enrich them cleanly.
Return ONLY valid JSON:
{
  "items": [
    {
      "index": 0,
      "keep": true,
      "title": "Clean concise title",
      "summary": "2-3 sentence engaging summary for students",
      "fullContent": "Structured plain-text breakdown of the opportunity/article",
      "organizationName": "Sponsor / Employer / Publisher",
      "locationOrCountry": "Nigeria / Global / Remote / UK / etc.",
      "benefitOrSalary": "Fully Funded / ₦250,000 / Paid Internship / null",
      "eligibilitySummary": "Who can apply (e.g., Undergraduate 200L-400L STEM students)",
      "tags": ["Scholarship", "STEM", "Undergraduate"],
      "deadlineIso": "YYYY-MM-DD or null",
      "eventStartIso": "YYYY-MM-DD or null",
      "targetScope": "ALL | TERTIARY_ONLY | NON_TERTIARY_ONLY",
      "aiConfidenceScore": 88,
      "aiVerificationNotes": "Verified from official RSS feed; active opportunity"
    }
  ]
}`,
          userPrompt: `Focus Topic (optional): ${params.customQuery || 'General Scholarships, Education News, Graduate/Intern Jobs & Academic Events'}\n\nCandidates:\n${JSON.stringify(promptList)}`,
        });

        const parsedAi = this.openAi.cleanJsonOutput<{ items?: any[] }>(rawAi, {
          items: [],
        });
        if (Array.isArray(parsedAi?.items)) {
          aiResults = parsedAi.items;
        }
      } catch (err: any) {
        this.logger.warn(
          `[OpportunitiesResearch] AI enrichment fallback triggered: ${err?.message || String(err)}`,
        );
        errors.push(`AI enrichment fallback: ${err?.message || String(err)}`);
      }

      await imageEnrichPromise;

      const aiMap = new Map<number, any>();
      for (const r of aiResults) {
        if (typeof r?.index === 'number') aiMap.set(r.index, r);
      }

      for (let i = 0; i < batchToVerify.length; i++) {
        const cand = batchToVerify[i];
        const ai = aiMap.get(i);
        if (ai && ai.keep === false) continue;

        const validScope: OpportunityTargetScope =
          ai?.targetScope === 'TERTIARY_ONLY'
            ? OpportunityTargetScope.TERTIARY_ONLY
            : ai?.targetScope === 'NON_TERTIARY_ONLY'
              ? OpportunityTargetScope.NON_TERTIARY_ONLY
              : OpportunityTargetScope.ALL;

        const parseOptionalDate = (val?: string | null) => {
          if (!val) return null;
          const d = new Date(val);
          return Number.isNaN(d.getTime()) ? null : d;
        };

        try {
          await this.prisma.curatedOpportunity.create({
            data: {
              category: cand.category,
              status: OpportunityStatus.PENDING_REVIEW,
              title: decodeHtmlEntities(String(ai?.title || cand.title)).slice(0, 240).trim(),
              summary: decodeHtmlEntities(String(ai?.summary || cand.snippet.slice(0, 400))).trim(),
              fullContent: decodeHtmlEntities(String(ai?.fullContent || cand.snippet)).trim(),
              organizationName: decodeHtmlEntities(String(ai?.organizationName || cand.sourceName)).trim(),
              locationOrCountry: decodeHtmlEntities(String(ai?.locationOrCountry || 'Nigeria / Global')).trim(),
              benefitOrSalary: ai?.benefitOrSalary ? decodeHtmlEntities(String(ai.benefitOrSalary)).trim() : null,
              eligibilitySummary: ai?.eligibilitySummary ? decodeHtmlEntities(String(ai.eligibilitySummary)).trim() : null,
              tags: Array.isArray(ai?.tags)
                ? ai.tags.slice(0, 6).map((t: any) => decodeHtmlEntities(String(t)).trim())
                : [cand.category],
              applyUrl: cand.applyUrl,
              sourceName: decodeHtmlEntities(cand.sourceName).trim(),
              sourceDomain: cand.sourceDomain,
              sourceUrlHash: cand.sourceUrlHash,
              imageUrl: cand.imageUrl || null,
              deadlineAt: parseOptionalDate(ai?.deadlineIso),
              eventStartAt: parseOptionalDate(ai?.eventStartIso),
              isAiResearched: true,
              aiConfidenceScore: Math.min(
                100,
                Math.max(0, Number(ai?.aiConfidenceScore) || 72),
              ),
              aiVerificationNotes: decodeHtmlEntities(
                ai?.aiVerificationNotes ||
                `Curated from verified source (${cand.sourceDomain}). Pending editorial review.`,
              ).trim(),
              targetScope: validScope,
            },
          });
          itemsQueued += 1;
        } catch (insertErr: any) {
          this.logger.debug(`Skipped opportunity insert: ${insertErr?.message}`);
        }
      }
    }

    const finishedRun = await this.prisma.aiResearchRun.update({
      where: { id: run.id },
      data: {
        sourcesScanned,
        itemsFound: scrapedCandidates.length,
        itemsQueued,
        duplicatesSkipped,
        status: 'COMPLETED',
        errorLog: errors.length > 0 ? errors.join('\n') : null,
        completedAt: new Date(),
      },
    });

    return {
      success: true,
      run: finishedRun,
      message: `AI Research completed: scanned ${sourcesScanned} verified source(s), queued ${itemsQueued} new item(s) for SuperAdmin approval.`,
    };
  }

  async backfillMissingImages(limit = 30) {
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 30));
    const rows = await this.prisma.curatedOpportunity.findMany({
      where: {
        OR: [{ imageUrl: null }, { imageUrl: '' }],
      },
      orderBy: { createdAt: 'desc' },
      take: safeLimit,
      select: { id: true, applyUrl: true },
    });

    const targets = rows.filter(
      (r) => typeof r.applyUrl === 'string' && r.applyUrl.startsWith('http'),
    );

    let cursor = 0;
    let updated = 0;
    const workerCount = Math.min(4, Math.max(1, targets.length));

    if (targets.length > 0) {
      const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= targets.length) break;
          const row = targets[idx];
          const found = await this.extractArticleImageFromUrl(row.applyUrl);
          if (found) {
            try {
              await this.prisma.curatedOpportunity.update({
                where: { id: row.id },
                data: { imageUrl: found },
              });
              updated += 1;
            } catch (err: any) {
              this.logger.debug(
                `Failed updating imageUrl for ${row.id}: ${err?.message}`,
              );
            }
          }
        }
      });
      await Promise.all(workers);
    }

    return {
      success: true,
      scanned: rows.length,
      updated,
      message:
        rows.length === 0
          ? 'All existing posts already have cover images.'
          : `Scanned ${rows.length} post(s) and updated ${updated} cover image(s).`,
    };
  }

  @Cron('0 */6 * * *')
  async scheduledAutoResearch() {
    try {
      const cfg = await this.prisma.platformConfig.findUnique({
        where: { key: 'GLOBAL' },
      });
      if (!cfg?.aiResearchAutoEnabled) return;

      const lastRun = await this.prisma.aiResearchRun.findFirst({
        where: { runType: 'OPPORTUNITIES' },
        orderBy: { createdAt: 'desc' },
      });
      const intervalMs = Math.max(1, cfg.aiResearchIntervalHours || 24) * 3_600_000;
      if (lastRun && Date.now() - new Date(lastRun.createdAt).getTime() < intervalMs) {
        return;
      }

      this.logger.log('Running scheduled AI Opportunities Research...');
      await this.runResearch(null, { maxPerSource: 4 });
    } catch (err) {
      this.logger.warn(`Scheduled AI research error: ${String(err)}`);
    }
  }
}
