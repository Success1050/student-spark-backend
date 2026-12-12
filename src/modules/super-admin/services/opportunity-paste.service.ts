import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { OpportunityCategory } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service.js';
import { OpenAiService } from '../../ai/services/openai.service.js';
import { decodeHtmlEntities } from '../../../common/utils/html-text.util.js';

const CATEGORIES = ['JOB_VACANCY', 'SCHOLARSHIP', 'GRANT_HACKATHON', 'ACADEMIC_EVENT', 'NEWS'] as const;
const MAX_INPUT = 12_000;
const MAX_POSTS = 10;

export interface PastedOpportunityDraft {
  category: OpportunityCategory;
  title: string;
  summary: string;
  fullContent: string;
  organizationName: string;
  locationOrCountry: string;
  benefitOrSalary: string;
  eligibilitySummary: string;
  tags: string[];
  /** Website link, or mailto: when the post only gives an email. Empty = admin must add one. */
  applyUrl: string;
  howToApply: string;
  deadlineAt: string | null;
  /** Possible scam signs (fees to apply, personal bank details, too-good-to-be-true pay). */
  scamFlags: string[];
  /** Missing pieces the admin should check before publishing. */
  warnings: string[];
  possibleDuplicate: { id: string; title: string; status: string } | null;
}

const str = (v: unknown, max = 400) =>
  typeof v === 'string' ? decodeHtmlEntities(v).replace(/\s+\n/g, '\n').trim().slice(0, max) : '';

/**
 * "Paste a job post": the super admin pastes one or more posts copied from WhatsApp, Telegram,
 * email etc. The AI turns them into opportunity drafts. Nothing is saved here: the admin reviews
 * each draft and publishes it through the normal create-opportunity endpoint.
 */
@Injectable()
export class OpportunityPasteService {
  private readonly logger = new Logger(OpportunityPasteService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly openAi: OpenAiService,
  ) {}

  async parse(dto: { text?: string; defaultCategory?: string; sourceName?: string; mode?: string }) {
    const text = String(dto?.text || '').replace(/\r/g, '').trim();
    if (text.length < 30) throw new BadRequestException('Paste at least one full post (30+ characters).');
    // "News / headlines": the whole paste becomes ONE news post (e.g. a daily headlines digest).
    if (String(dto?.mode || '').toUpperCase() === 'NEWS') {
      return this.parseNewsDigest(text.slice(0, MAX_INPUT), dto?.sourceName);
    }
    const input = text.slice(0, MAX_INPUT);
    const fallbackCategory = (CATEGORIES as readonly string[]).includes(String(dto?.defaultCategory))
      ? (dto!.defaultCategory as OpportunityCategory)
      : OpportunityCategory.JOB_VACANCY;
    const today = new Date().toISOString().slice(0, 10);

    let parsed: any;
    try {
      const raw = await this.openAi.chatCompletion({
        taskType: 'RESEARCH',
        temperature: 0.15,
        maxTokens: 4500,
        systemPrompt: `You turn pasted posts (copied from WhatsApp/Telegram channels, emails or websites) into structured opportunities for StudentSpark, a Nigerian education app for students and graduates.
The text may contain ONE or SEVERAL separate posts. Split them. Ignore greetings, channel ads, "join our channel" lines, emojis-only lines and forwarded-message noise.
Never invent facts: if something is not in the post, leave it empty. Today is ${today}.
IMPORTANT FOR FULL DETAILS:
- You may lightly polish or reword sentences for clarity, but NEVER strip, summarize away, or shrink the substance. Preserve EVERY responsibility, requirement, job type, qualification, location, compensation detail, and application instruction from the original post.
- Format fullContent as clean plain text (no markdown **bold** or ### headings) using clear section headings ending with a colon (e.g. "About the Role:", "Job Type:", "Key Responsibilities:", "Requirements:", "Benefits:", "How to Apply:") and "- " bullet lines for lists.
For each post return:
- category: one of ${CATEGORIES.join(', ')} (jobs/internships/graduate trainee = JOB_VACANCY)
- title: short role or opportunity title, e.g. "Frontend Developer" or "Graduate Trainee — Access Bank"
- organizationName, locationOrCountry, benefitOrSalary (only if stated)
- summary: 2-3 clear plain sentences giving a helpful overview of the role/opportunity
- fullContent: the COMPLETE, polished post preserving all sections, responsibilities, requirements, job type, location, and how to apply in clean plain text with line breaks
- eligibilitySummary: who can apply (degree, class of degree, age, NYSC, experience, portfolio requirements)
- tags: up to 5 short tags
- applyUrl: the application/website link exactly as written; if there is no website link but an application email is mentioned anywhere in the post, return "mailto:<email>"; else ""
- howToApply: clear application instructions including email/link and required subject line if stated
- deadlineAt: YYYY-MM-DD if a closing date is stated, else null
- scamFlags: list concrete red flags (asks for money/"processing fee", personal account numbers, unrealistic pay, only a WhatsApp number, no company name). Empty list if none.
Return ONLY JSON: {"posts":[{...}]}`,
        userPrompt: input,
      });
      const cleaned = String(raw || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      parsed = JSON.parse(start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned);
    } catch (err: any) {
      this.logger.warn(`Paste parse failed: ${err?.message}`);
      throw new BadRequestException("The AI couldn't read that text. Try pasting one post at a time.");
    }

    const posts: any[] = Array.isArray(parsed?.posts) ? parsed.posts.slice(0, MAX_POSTS) : [];
    const drafts: PastedOpportunityDraft[] = [];
    for (const p of posts) {
      const title = str(p?.title, 180);
      const fullContent = str(p?.fullContent, 8000);
      if (!title || (!fullContent && !str(p?.summary))) continue;

      const category = (CATEGORIES as readonly string[]).includes(String(p?.category))
        ? (p.category as OpportunityCategory)
        : fallbackCategory;
      const howToApply = str(p?.howToApply, 500);
      let applyUrl = str(p?.applyUrl, 500);
      const emailRegex = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
      if (!applyUrl) {
        const extractedEmail =
          howToApply.match(emailRegex)?.[0] ||
          fullContent.match(emailRegex)?.[0];
        if (extractedEmail) {
          applyUrl = `mailto:${extractedEmail}`;
        }
      } else if (!/^(https?:\/\/|mailto:)/i.test(applyUrl)) {
        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(applyUrl)) {
          applyUrl = `mailto:${applyUrl}`;
        } else if (/^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(applyUrl)) {
          applyUrl = `https://${applyUrl}`;
        } else {
          const emailInField = applyUrl.match(emailRegex)?.[0];
          const urlInField = applyUrl.match(/https?:\/\/\S+/i)?.[0];
          applyUrl = urlInField || (emailInField ? `mailto:${emailInField}` : '');
        }
      }
      let deadlineAt: string | null = null;
      if (typeof p?.deadlineAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.deadlineAt)) {
        const d = new Date(`${p.deadlineAt}T23:59:00+01:00`);
        if (!Number.isNaN(d.getTime())) deadlineAt = d.toISOString();
      }
      const scamFlags = (Array.isArray(p?.scamFlags) ? p.scamFlags : []).map((f: unknown) => str(f, 160)).filter(Boolean).slice(0, 5);
      const warnings: string[] = [];
      // News is for reading: it needs no apply link or company.
      if (!applyUrl && category !== 'NEWS') warnings.push('No application link or email found: add one before publishing.');
      if (!str(p?.organizationName) && category !== 'NEWS') warnings.push('Company / organisation name is missing.');
      if (deadlineAt && new Date(deadlineAt).getTime() < Date.now()) warnings.push('The deadline has already passed.');
      if (!deadlineAt && category !== 'NEWS') warnings.push('No closing date in the post.');

      drafts.push({
        category,
        title,
        summary: str(p?.summary, 800) || fullContent.slice(0, 320),
        fullContent: fullContent || str(p?.summary, 800),
        organizationName: str(p?.organizationName, 160),
        locationOrCountry: str(p?.locationOrCountry, 120),
        benefitOrSalary: str(p?.benefitOrSalary, 160),
        eligibilitySummary: str(p?.eligibilitySummary, 1200),
        tags: (Array.isArray(p?.tags) ? p.tags : []).map((t: unknown) => str(t, 30)).filter(Boolean).slice(0, 5),
        applyUrl,
        howToApply,
        deadlineAt,
        scamFlags,
        warnings,
        possibleDuplicate: await this.findDuplicate(title, str(p?.organizationName, 160), applyUrl),
      });
    }
    if (!drafts.length) {
      throw new BadRequestException("No opportunity found in that text. Make sure you pasted the full post.");
    }
    return { success: true, sourceName: str(dto?.sourceName, 80) || null, drafts };
  }

  /**
   * News / headlines mode: keep the paste as ONE news post. The AI only tidies it (title,
   * short summary, clean list) and must keep every headline. Falls back to the raw text
   * if the AI fails, so the admin is never blocked.
   */
  private async parseNewsDigest(text: string, sourceNameRaw?: string) {
    const today = new Date().toISOString().slice(0, 10);
    const linkInText = text.match(/https?:\/\/\S+/i)?.[0] || '';
    let ai: any = null;
    try {
      const raw = await this.openAi.chatCompletion({
        taskType: 'RESEARCH',
        temperature: 0.1,
        maxTokens: 2500,
        systemPrompt: `You tidy a pasted education news post or headlines digest (copied from WhatsApp/Telegram) for StudentSpark, a Nigerian education app. Today is ${today}.
Treat the WHOLE text as ONE news post. Do not split it.
Rules:
- Keep EVERY headline / news item, in the same order. Never drop, merge or invent items or facts.
- Remove channel promotion lines ("join our channel", "follow us", "for more updates") and decorative emojis.
- Convert ALL-CAPS headlines to normal sentence case, keeping names and abbreviations (NELFUND, JAMB, UTME, NYSC, FCE, UNILORIN) in capitals.
- fullContent: plain text. If it is a list of headlines, number them "1. ...", one per line. Keep the date line if present.
- title: short, e.g. "School Headlines: 6 December 2026" (use the date in the post if given), or the main headline if it is a single story.
- summary: 1-2 plain sentences naming the biggest items.
- tags: up to 5 short tags (e.g. "NELFUND", "JAMB", "Convocation").
Return ONLY JSON: {"title":"","summary":"","fullContent":"","tags":[]}`,
        userPrompt: text,
      });
      const cleaned = String(raw || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      ai = JSON.parse(start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned);
    } catch (err: any) {
      this.logger.warn(`News digest tidy failed, using raw text: ${err?.message}`);
    }

    const firstLine = text.split('\n').map((l) => l.trim()).find(Boolean) || '';
    const plainFirstLine = firstLine.replace(/[^\p{L}\p{N}\s,.:'\-/&()]/gu, '').trim();
    const title = str(ai?.title, 180) || str(plainFirstLine, 180) || 'School news';
    const fullContent = str(ai?.fullContent, 8000) || text.slice(0, 8000);
    const summary = str(ai?.summary, 800) || fullContent.slice(0, 320);

    const draft: PastedOpportunityDraft = {
      category: OpportunityCategory.NEWS,
      title,
      summary,
      fullContent,
      organizationName: '',
      locationOrCountry: 'Nigeria',
      benefitOrSalary: '',
      eligibilitySummary: '',
      tags: (Array.isArray(ai?.tags) ? ai.tags : []).map((t: unknown) => str(t, 30)).filter(Boolean).slice(0, 5),
      applyUrl: linkInText,
      howToApply: '',
      deadlineAt: null,
      scamFlags: [],
      warnings: [],
      possibleDuplicate: await this.findDuplicate(title, '', ''),
    };
    return { success: true, sourceName: str(sourceNameRaw, 80) || null, drafts: [draft] };
  }

  /** Same title (and company, or same link) already posted in the last 90 days. */
  private async findDuplicate(title: string, org: string, applyUrl: string) {
    const since = new Date(Date.now() - 90 * 86_400_000);
    const match = await this.prisma.curatedOpportunity
      .findFirst({
        where: {
          createdAt: { gte: since },
          OR: [
            { title: { equals: title, mode: 'insensitive' }, ...(org ? { organizationName: { equals: org, mode: 'insensitive' } } : {}) },
            ...(applyUrl && !applyUrl.startsWith('mailto:') ? [{ applyUrl }] : []),
          ],
        },
        select: { id: true, title: true, status: true },
      })
      .catch(() => null);
    return match ? { id: match.id, title: match.title, status: String(match.status) } : null;
  }
}
