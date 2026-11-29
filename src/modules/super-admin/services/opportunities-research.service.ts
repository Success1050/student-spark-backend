import { Injectable, Logger } from '@nestjs/common';
import { AdminJobsService } from './admin-jobs.service.js';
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

const ALL_CATEGORIES: OpportunityCategory[] = [
  OpportunityCategory.SCHOLARSHIP,
  OpportunityCategory.NEWS,
  OpportunityCategory.JOB_VACANCY,
  OpportunityCategory.ACADEMIC_EVENT,
  OpportunityCategory.GRANT_HACKATHON,
];

/** Strong signals that an item is about education / students / academic careers. */
const EDUCATION_SIGNALS =
  /\b(scholarships?|bursar(y|ies)|fellowships?|grants?|admissions?|jamb|utme|post-?utme|waec|neco|nabteb|gce|ssce|bece|universit(y|ies)|polytechnics?|colleges? of education|colleges?|schools?|students?|pupils?|teachers?|lecturers?|academics?|asuu|asup|ssanu|nut|tetfund|nelfund|student loans?|exams?|examinations?|education(al)?|curriculum|graduates?|undergraduates?|postgraduates?|masters|msc|phd|doctoral|internships?|interns?|nysc|corps members?|hackathons?|bootcamps?|research(ers)?|e-?learning|edtech|ubec|nuc|nbte|ncce|matriculation|convocation|semesters?|tuition|school fees|scholars?|trainees?|graduate trainee|entry[- ]level|stem|vice[- ]chancellor|provost|rector|campus|faculty|syllabus|literacy|classrooms?)\b/i;

/** Topics that are not student-relevant on their own (politics, crime, etc.). */
const OFF_TOPIC_SIGNALS =
  /\b(iswap|boko haram|terror(ists?|ism)?|insurgen(ts|cy)|military|troops|army|drones?|airstrikes?|gunmen|bandits?|kidnap(ped|pers|ping)?|killed|murder(ed)?|shot dead|robbery|police arrest|inec|election|campaigns?|apc|pdp|lp|ndc|senators?|governorship|tinubu|atiku|obi|football|premier league|afcon|nollywood|celebrity|music video|bbnaija|crude oil|naira falls|stock market|highway|sanitation|ambassador|letter of credence)\b/i;

const CATEGORY_HINTS: Array<{ category: OpportunityCategory; pattern: RegExp }> = [
  { category: OpportunityCategory.GRANT_HACKATHON, pattern: /\b(hackathons?|grants?|innovation challenge|competition|prize|pitch|accelerator|startup fund)\b/i },
  { category: OpportunityCategory.ACADEMIC_EVENT, pattern: /\b(conferences?|summit|webinars?|workshops?|seminars?|symposium|fair|expo|convocation|matriculation|open day|bootcamp)\b/i },
  { category: OpportunityCategory.JOB_VACANCY, pattern: /\b(jobs?|vacanc(y|ies)|hiring|recruitment|internships?|graduate trainee|entry[- ]level|careers?)\b/i },
  { category: OpportunityCategory.SCHOLARSHIP, pattern: /\b(scholarships?|fellowships?|bursar(y|ies)|fully funded|study abroad)\b/i },
];

/**
 * Verified, working feeds for every category (checked Nov 2026). Added once to the platform's
 * source list (sources are then managed by the super admin in Platform Settings).
 */
const RECOMMENDED_SOURCES_VERSION = 2;
const RECOMMENDED_SOURCES: ResearchSourceConfig[] = [
  { id: 'src-vanguard-edu', name: 'Vanguard — Education', category: 'NEWS', type: 'RSS', url: 'https://www.vanguardngr.com/category/education/feed/', domain: 'vanguardngr.com', enabled: true },
  { id: 'src-dailytrust-edu', name: 'Daily Trust — Education', category: 'NEWS', type: 'RSS', url: 'https://dailytrust.com/topics/education/feed/', domain: 'dailytrust.com', enabled: true },
  { id: 'src-ofa-scholarships', name: 'Opportunities For Africans — Scholarships', category: 'SCHOLARSHIP', type: 'RSS', url: 'https://www.opportunitiesforafricans.com/category/scholarships/feed/', domain: 'opportunitiesforafricans.com', enabled: true },
  { id: 'src-ofa-fellowships', name: 'Opportunities For Africans — Fellowships', category: 'SCHOLARSHIP', type: 'RSS', url: 'https://www.opportunitiesforafricans.com/category/fellowships/feed/', domain: 'opportunitiesforafricans.com', enabled: true },
  { id: 'src-opdesk-fellowships', name: 'Opportunity Desk — Fellowships', category: 'SCHOLARSHIP', type: 'RSS', url: 'https://opportunitydesk.org/category/fellowships/feed/', domain: 'opportunitydesk.org', enabled: true },
  { id: 'src-ofa-jobs', name: 'Opportunities For Africans — Jobs', category: 'JOB_VACANCY', type: 'RSS', url: 'https://www.opportunitiesforafricans.com/category/jobs/feed/', domain: 'opportunitiesforafricans.com', enabled: true },
  { id: 'src-ofa-internships', name: 'Opportunities For Africans — Internships', category: 'JOB_VACANCY', type: 'RSS', url: 'https://www.opportunitiesforafricans.com/category/internships/feed/', domain: 'opportunitiesforafricans.com', enabled: true },
  { id: 'src-opdesk-internships', name: 'Opportunity Desk — Internships', category: 'JOB_VACANCY', type: 'RSS', url: 'https://opportunitydesk.org/category/internships/feed/', domain: 'opportunitydesk.org', enabled: true },
  { id: 'src-hotnigerianjobs', name: 'HotNigerianJobs', category: 'JOB_VACANCY', type: 'RSS', url: 'https://www.hotnigerianjobs.com/feed/', domain: 'hotnigerianjobs.com', enabled: true },
  { id: 'src-opdesk-grants', name: 'Opportunity Desk — Grants', category: 'GRANT_HACKATHON', type: 'RSS', url: 'https://opportunitydesk.org/category/grants/feed/', domain: 'opportunitydesk.org', enabled: true },
  { id: 'src-ofa-grants', name: 'Opportunities For Africans — Grants', category: 'GRANT_HACKATHON', type: 'RSS', url: 'https://www.opportunitiesforafricans.com/category/grants/feed/', domain: 'opportunitiesforafricans.com', enabled: true },
  { id: 'src-ofa-competitions', name: 'Opportunities For Africans — Competitions', category: 'GRANT_HACKATHON', type: 'RSS', url: 'https://www.opportunitiesforafricans.com/category/competition/feed/', domain: 'opportunitiesforafricans.com', enabled: true },
  { id: 'src-ofa-conferences', name: 'Opportunities For Africans — Conferences', category: 'ACADEMIC_EVENT', type: 'RSS', url: 'https://www.opportunitiesforafricans.com/category/conference/feed/', domain: 'opportunitiesforafricans.com', enabled: true },
];
/** Sources that are dead (404/410/403) or not education-specific; disabled once during upgrade. */
const RETIRED_SOURCE_IDS = new Set([
  'src-myjobmag-ng',
  'src-remoteok',
  'src-devpost-hackathons',
  'src-premiumtimes-edu',
]);

/** An open call students can act on (vs. a news report about it). */
const OPEN_CALL_SIGNALS =
  /\b(apply|application(s)? (is |are )?open|call for|deadline|register|registration|now open|nominations?|sign up|enrol(l)?)\b/i;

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
    private readonly adminJobs: AdminJobsService,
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

  /**
   * Fallback relevance check (used before AI, and as the only gate if AI is unavailable):
   * must look education-related, and off-topic stories need a strong education signal.
   */
  private isEducationRelevant(c: ScrapedRawCandidate): boolean {
    const titleHay = c.title;
    // Menu / navigation links scraped from HTML pages ("Job Vacancies", "Job Search Advice")
    // aren't listings: a real headline has at least 4 words.
    if (titleHay.trim().split(/\s+/).length < 4) return false;
    const titleEdu = EDUCATION_SIGNALS.test(titleHay);
    // Politics / crime / security / sport headlines only pass if the HEADLINE is about education.
    if (OFF_TOPIC_SIGNALS.test(titleHay) && !titleEdu) return false;
    // News feeds mix in general stories: the headline itself must be about education.
    if (c.category === OpportunityCategory.NEWS) return titleEdu;
    // Specialist sources (scholarships, jobs, grants, events) are on-topic by nature; still
    // require an education/opportunity signal somewhere in the text.
    return titleEdu || EDUCATION_SIGNALS.test(`${c.title} ${c.snippet}`) || CATEGORY_HINTS.some((h) => h.pattern.test(titleHay));
  }

  /**
   * Drops stale items: news older than 45 days, opportunities older than 180 days, and any
   * listing whose headline only mentions past years (e.g. "Conference 2015").
   */
  private isFresh(c: ScrapedRawCandidate): boolean {
    const now = Date.now();
    const maxAgeDays = c.category === OpportunityCategory.NEWS ? 45 : 180;
    if (c.publishedAt) {
      const published = new Date(c.publishedAt).getTime();
      if (!Number.isNaN(published) && now - published > maxAgeDays * 86_400_000) return false;
    }
    const years = (c.title.match(/\b20\d{2}\b/g) || []).map(Number);
    if (years.length > 0) {
      const currentYear = new Date().getFullYear();
      // Keep if any year mentioned is this year or later (e.g. "2026/2027" intakes).
      if (!years.some((y) => y >= currentYear)) return false;
    }
    return true;
  }

  /** Best-guess category from the text, so a news feed can still yield a scholarship / event. */
  private guessCategory(c: ScrapedRawCandidate): OpportunityCategory {
    const hay = `${c.title} ${c.snippet}`;
    const isOpenCall = OPEN_CALL_SIGNALS.test(hay);
    const hint = CATEGORY_HINTS.find((h) => h.pattern.test(c.title));

    // Specialist feeds (scholarship / job / grant / event sites) list open opportunities:
    // keep their category unless the headline clearly belongs to another opportunity type.
    if (c.category !== OpportunityCategory.NEWS) {
      if (hint && hint.category !== c.category) {
        return hint.category;
      }
      return c.category;
    }

    // News feeds: only promote to an opportunity when it's an actual open call
    // (e.g. "applications open"); reports like "winners announced" stay news.
    if (hint && (hint.category === OpportunityCategory.ACADEMIC_EVENT || isOpenCall)) {
      return hint.category;
    }
    return OpportunityCategory.NEWS;
  }

  /**
   * One-time upgrade of the stored source list: adds the verified recommended feeds that are
   * missing and disables dead / non-education sources. Runs again only if the version bumps,
   * so sources the admin removes or disables later stay that way.
   */
  private async ensureRecommendedSources(
    configId: string | undefined,
    current: ResearchSourceConfig[],
  ): Promise<ResearchSourceConfig[]> {
    const alreadyUpgraded = current.some(
      (src: any) => Number(src?.recommendedVersion || 0) >= RECOMMENDED_SOURCES_VERSION,
    );
    if (alreadyUpgraded || !configId) return current;

    const existingIds = new Set(current.map((src) => src.id));
    const upgraded: ResearchSourceConfig[] = current.map((src) =>
      RETIRED_SOURCE_IDS.has(src.id) ? { ...src, enabled: false } : src,
    );
    for (const rec of RECOMMENDED_SOURCES) {
      if (!existingIds.has(rec.id)) {
        upgraded.push({ ...rec, recommendedVersion: RECOMMENDED_SOURCES_VERSION } as any);
      }
    }
    // Mark the upgrade as done even if every recommended source already existed.
    if (!upgraded.some((src: any) => src?.recommendedVersion)) {
      (upgraded[0] as any).recommendedVersion = RECOMMENDED_SOURCES_VERSION;
    }
    await this.prisma.platformConfig.update({
      where: { id: configId },
      data: { aiResearchSourcesJson: upgraded as unknown as object },
    });
    this.logger.log(
      `[OpportunitiesResearch] Upgraded research sources (v${RECOMMENDED_SOURCES_VERSION}): +${upgraded.length - current.length} feeds, retired ${current.filter((src) => RETIRED_SOURCE_IDS.has(src.id) && src.enabled).length}`,
    );
    return upgraded;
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

  /**
   * Starts a research run in the background and returns at once (a full run fetches every enabled
   * source and runs AI classification, which takes minutes: far longer than an HTTP request should).
   * The console polls the runs list for progress. Only one manual run at a time.
   */
  async startResearchInBackground(
    actorId: string | null,
    params: { categories?: string[]; customQuery?: string; maxPerSource?: number } = {},
  ) {
    const running = await this.prisma.aiResearchRun.findFirst({
      where: { runType: 'OPPORTUNITIES', status: 'RUNNING', createdAt: { gte: new Date(Date.now() - 30 * 60 * 1000) } },
      select: { id: true, createdAt: true },
    });
    if (running) {
      return {
        success: true,
        started: false,
        alreadyRunning: true,
        runId: running.id,
        message: 'An AI research run is already in progress. New items will appear in Pending Review when it finishes.',
      };
    }
    const job = await this.adminJobs.enqueue('AI_RESEARCH', 'AI research', actorId, async () => {
      const result: any = await this.runResearch(actorId, params);
      const created = Number(result?.itemsCreated ?? result?.created ?? result?.run?.itemsCreated ?? 0);
      return {
        summary:
          result?.message ||
          (created > 0 ? `${created} new item${created === 1 ? '' : 's'} added to Pending Review.` : 'Finished. No new items this time.'),
      };
    });
    return {
      success: true,
      started: true,
      jobId: job.jobId,
      message: 'AI research started in the background. You can keep working; you will be notified when it finishes.',
    };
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

    const storedSources = Array.isArray(config?.aiResearchSourcesJson)
      ? (config.aiResearchSourcesJson as unknown as ResearchSourceConfig[])
      : [];
    const allSources = await this.ensureRecommendedSources(config?.id, storedSources);

    const requestedCategories =
      params.categories && params.categories.length > 0
        ? params.categories.map((c) => this.toOpportunityCategory(c))
        : ALL_CATEGORIES;

    // Any enabled source can yield any category (e.g. an education-news feed announcing a
    // scholarship), so scan all enabled sources and keep only items that END UP in a requested
    // category after classification.
    const selectedSources = allSources.filter((s) => s.enabled);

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
        // Fetch deeper than the final per-source cap: many feed items are filtered out as
        // off-topic, and we still want up to `maxPerSource` good ones from each source.
        const scanDepth = Math.min(30, maxPerSource * 4);
        const items =
          src.type === 'HTML'
            ? await this.scrapeHtmlSource(src, scanDepth)
            : await this.scrapeRssSource(src, scanDepth);
        const relevant = items
          .filter((item) => this.isEducationRelevant(item) && this.isFresh(item))
          .map((item) => ({ ...item, category: this.guessCategory(item) }));
        scrapedCandidates.push(...relevant.slice(0, maxPerSource * 2));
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
        // Honour the admin's focus topic strictly (previously fell back to ALL items when
        // nothing matched, which surfaced unrelated stories).
        filtered = matched;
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
    // Pre-filter by the categories the admin asked for (AI may still re-classify below).
    // Share the verification batch fairly between categories so busy news feeds don't crowd
    // out jobs, events and grants.
    const perCategoryCap = Math.max(4, Math.ceil(24 / requestedCategories.length));
    const perCategoryCount = new Map<OpportunityCategory, number>();
    const batchToVerify = freshCandidates.filter((c) => {
      if (!requestedCategories.includes(c.category)) return false;
      const used = perCategoryCount.get(c.category) || 0;
      if (used >= perCategoryCap) return false;
      perCategoryCount.set(c.category, used + 1);
      return true;
    });

    if (batchToVerify.length > 0) {
      const imageEnrichPromise = this.enrichCandidatesWithImages(
        batchToVerify,
        4,
      ).catch(() => undefined);

      let aiResults: Array<{
        index: number;
        keep: boolean;
        category?: string;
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
          systemPrompt: `You are StudentSpark's Education Research & Verification AI. StudentSpark is an education app for Nigerian/African secondary-school, polytechnic and university students, teachers and lecturers.

STRICT RELEVANCE — set "keep": false for anything that is NOT directly about education or student/graduate opportunities. Reject: politics, elections, crime/security (gunmen, kidnapping), infrastructure, diplomacy, sports, entertainment, celebrity, general business/economy — even if it comes from an "education" feed. Also reject clickbait, spam, and expired listings.
KEEP only: scholarships/fellowships/bursaries; admissions, JAMB/WAEC/NECO and exam news; school, university and education-policy news (ASUU strikes, TETFund, NELFUND student loans, fees, curriculum); internships, graduate-trainee and entry-level jobs; academic conferences/workshops/webinars; grants, hackathons and student competitions.

CATEGORY — classify each kept item into exactly one:
- "SCHOLARSHIP": an OPEN scholarship/fellowship students can apply for now.
- "JOB_VACANCY": an open job/internship/graduate-trainee role people can apply for.
- "GRANT_HACKATHON": an open grant, hackathon or competition people can apply/register for.
- "ACADEMIC_EVENT": a conference, workshop, webinar or academic event people can attend/register for.
- "NEWS": education news/reports (including news ABOUT scholarships, results, winners or policies that is not itself an open call).
Allowed categories for this run: ${requestedCategories.join(', ')}. If an item's correct category is not allowed, set "keep": false.

Return ONLY valid JSON:
{
  "items": [
    {
      "index": 0,
      "keep": true,
      "category": "NEWS",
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

      const aiAvailable = aiResults.length > 0;
      for (let i = 0; i < batchToVerify.length; i++) {
        const cand = batchToVerify[i];
        const ai = aiMap.get(i);
        if (ai && ai.keep === false) continue;
        // AI responded but skipped this item: treat as not verified.
        if (aiAvailable && !ai) continue;

        const aiCategory = ai?.category ? this.toOpportunityCategory(String(ai.category)) : null;
        const finalCategory = aiCategory || cand.category;
        if (!requestedCategories.includes(finalCategory)) continue;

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
              category: finalCategory,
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
              aiConfidenceScore: ai
                ? Math.min(100, Math.max(0, Number(ai?.aiConfidenceScore) || 70))
                : 40,
              aiVerificationNotes: decodeHtmlEntities(
                ai?.aiVerificationNotes ||
                (aiAvailable
                  ? `Curated from verified source (${cand.sourceDomain}). Pending editorial review.`
                  : `AI verification unavailable — passed keyword education filter only (${cand.sourceDomain}). Review carefully.`),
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
