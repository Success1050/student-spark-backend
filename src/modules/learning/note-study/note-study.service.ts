import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { OpenAiService } from '../../ai/services/openai.service.js';
import { PremiumStudyService } from '../premium-study.service.js';
import { MasteryService, subjectKeyOf } from '../mastery.service.js';
import { NoteViewer, isSuperAdmin, loadReadableNote, noteTopics } from './note-access.js';
import { parseAiJson } from './quiz-grading.js';

export interface StudyPack {
  version: 1;
  generatedAt: string;
  formats: { quick: string; detailed: string; simple: string };
  flashcards: { front: string; back: string; topic: string }[];
  formulaSheet: { name: string; formula: string; meaning: string }[];
  keyTerms: { term: string; definition: string }[];
}

const str = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);

/** AI sometimes returns a format as a list or object instead of a markdown string. */
export function toMarkdown(v: unknown, max: number): string {
  if (typeof v === 'string') return v.trim().slice(0, max);
  if (Array.isArray(v)) {
    return v
      .map((x) => (typeof x === 'string' ? x : x && typeof x === 'object' ? Object.values(x).join(': ') : String(x ?? '')))
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => (/^([-*•]|\d+\.)\s/.test(x) ? x : `- ${x}`))
      .join('\n')
      .slice(0, max);
  }
  if (v && typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>)
      .map(([k, val]) => `### ${k}\n${toMarkdown(val, max)}`)
      .join('\n\n')
      .slice(0, max);
  }
  return '';
}

const STOPWORDS = new Set(
  'the a an and or of to in on for with is are was were be been by as at it its this that these those what which who whom how why when where from into than then there their them they you your can could would should will does do did not no yes about explain define mean meaning between give list note please tell me my our we'.split(
    ' ',
  ),
);

const keywords = (text: string) =>
  Array.from(
    new Set(
      String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !STOPWORDS.has(w)),
    ),
  );

interface Passage {
  label: string;
  text: string;
  pageStart?: number | null;
  pageEnd?: number | null;
}

@Injectable()
export class NoteStudyService {
  private readonly logger = new Logger(NoteStudyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly openAi: OpenAiService,
    private readonly premium: PremiumStudyService,
    private readonly mastery: MasteryService,
  ) {}

  /** Note content for AI prompts (summary + topics + any remaining source slices), truncated. */
  private async noteMaterial(note: { id: string; summary: string; listsOfTopic: unknown }, maxChars: number) {
    const topics = noteTopics(note.listsOfTopic);
    const parts: string[] = [];
    const summary = str(note.summary, Math.round(maxChars * 0.6));
    if (summary) parts.push(`SUMMARY:\n${summary}`);
    if (topics.length) {
      parts.push(`TOPICS:\n${topics.map((t, i) => `${i + 1}. ${t.topic}: ${t.explanation}`).join('\n')}`);
    }
    let text = parts.join('\n\n').slice(0, maxChars);
    if (text.length < maxChars * 0.5) {
      // Short summaries: top up with source slices if they still exist.
      const chunks = await this.prisma.noteSourceChunk
        .findMany({ where: { noteId: note.id }, orderBy: { index: 'asc' }, select: { sourceText: true }, take: 6 })
        .catch(() => []);
      const extra = chunks.map((c) => c.sourceText).join('\n\n');
      if (extra) text = `${text}\n\nSOURCE TEXT:\n${extra}`.slice(0, maxChars);
    }
    return text;
  }

  async getPack(noteId: string, viewer: NoteViewer) {
    const note = await loadReadableNote(this.prisma, noteId, viewer);
    return { success: true, noteId: note.id, pack: (note.studyPackJson as unknown as StudyPack | null) ?? null };
  }

  async createPack(noteId: string, viewer: NoteViewer, opts: { regenerate?: boolean } = {}) {
    const note = await loadReadableNote(this.prisma, noteId, viewer);
    const existing = note.studyPackJson as unknown as StudyPack | null;
    if (existing && !opts.regenerate) {
      // Already made (e.g. by a classmate for a class note): free, just make sure the flashcards are in this student's deck.
      void this.addFlashcardsToDeck(viewer.id, note, existing).catch(() => undefined);
      return { success: true, noteId: note.id, pack: existing, created: false };
    }
    if (existing && opts.regenerate && note.userId !== viewer.id && !isSuperAdmin(viewer)) {
      throw new ForbiddenException('Only the note owner can regenerate its study pack.');
    }
    if (String(note.processingStatus || 'READY') !== 'READY' || !String(note.summary || '').trim()) {
      throw new BadRequestException('This note is not ready yet. Wait for its AI summary first.');
    }

    const usage = await this.premium.consume(viewer.id, 'study_pack');
    try {
      const material = await this.noteMaterial(note, 16000);
      const raw = await this.openAi.chatCompletion({
        taskType: 'SUMMARIZER',
        temperature: 0.4,
        maxTokens: 4500,
        systemPrompt: `You turn a student's lecture note into a study pack. Use ONLY the note content. Nigerian university/secondary students; clear English.
Return ONLY valid JSON:
{"formats":{"quick":"revision sheet: 8-15 markdown bullet points of must-know facts","detailed":"full markdown explanation with headings, covering every topic","simple":"explain like I'm 15: plain words, everyday examples, short paragraphs"},
"flashcards":[{"front":"question or term","back":"short answer","topic":"topic name"}],
"formulaSheet":[{"name":"","formula":"","meaning":"what each symbol means / when to use it"}],
"keyTerms":[{"term":"","definition":""}]}
Rules: 10-20 flashcards; formulaSheet is [] unless the note has formulas/equations; 5-15 keyTerms.`,
        userPrompt: `Title: ${note.title}\nCourse: ${note.courseCode}\n\n${material}`,
      });
      const pack = this.validatePack(parseAiJson<any>(raw), note.summary);
      if (!pack) throw new ServiceUnavailableException('Could not build a study pack right now. Please try again.');

      await this.prisma.note.update({ where: { id: note.id }, data: { studyPackJson: pack as any } });
      void this.addFlashcardsToDeck(viewer.id, note, pack).catch(() => undefined);
      return {
        success: true,
        noteId: note.id,
        pack,
        created: true,
        creditsSpent: usage.creditsSpent,
        ...(typeof usage.balanceAfter === 'number' ? { creditsBalance: usage.balanceAfter } : {}),
      };
    } catch (err) {
      await this.premium.rollback(usage.usageId);
      this.logger.warn(`study pack failed for note ${note.id}: ${(err as Error)?.message}`);
      if (err instanceof ServiceUnavailableException || err instanceof BadRequestException) throw err;
      throw new ServiceUnavailableException('Could not build a study pack right now. Please try again.');
    }
  }

  validatePack(parsed: any, summary: string): StudyPack | null {
    if (!parsed || typeof parsed !== 'object') return null;
    const f = parsed.formats || {};
    const formats = {
      quick: toMarkdown(f.quick, 8000),
      detailed: toMarkdown(f.detailed, 20000) || str(summary, 20000),
      simple: toMarkdown(f.simple, 10000),
    };
    const flashcards = (Array.isArray(parsed.flashcards) ? parsed.flashcards : [])
      .map((c: any) => ({ front: str(c?.front, 300), back: str(c?.back, 600), topic: str(c?.topic, 120) || 'General' }))
      .filter((c: { front: string; back: string }) => c.front && c.back)
      .slice(0, 20);
    const formulaSheet = (Array.isArray(parsed.formulaSheet) ? parsed.formulaSheet : [])
      .map((x: any) => ({ name: str(x?.name, 150), formula: str(x?.formula, 300), meaning: str(x?.meaning, 600) }))
      .filter((x: { formula: string }) => x.formula)
      .slice(0, 30);
    const keyTerms = (Array.isArray(parsed.keyTerms) ? parsed.keyTerms : [])
      .map((x: any) => ({ term: str(x?.term, 150), definition: str(x?.definition, 600) }))
      .filter((x: { term: string; definition: string }) => x.term && x.definition)
      .slice(0, 30);
    if (!formats.quick && !formats.simple && flashcards.length === 0) return null;
    if (flashcards.length < 3 && !formats.quick) return null;
    return { version: 1, generatedAt: new Date().toISOString(), formats, flashcards, formulaSheet, keyTerms };
  }

  private async addFlashcardsToDeck(
    userId: string,
    note: { id: string; courseCode: string; title: string },
    pack: StudyPack,
  ) {
    const subject = note.courseCode && note.courseCode !== 'General' ? note.courseCode : note.title;
    const subjectKey = subjectKeyOf({ courseCode: note.courseCode, subject });
    await this.mastery.addReviewItems(
      userId,
      (pack.flashcards || []).map((c) => ({
        sourceType: 'FLASHCARD' as const,
        sourceId: note.id,
        subjectKey,
        subject,
        topic: c.topic,
        question: { type: 'FLASHCARD' as const, prompt: c.front, answer: c.back },
      })),
    );
  }

  /** Split the note into small passages we can rank against the question. */
  private async passages(note: { id: string; summary: string; listsOfTopic: unknown; studyPackJson: unknown }) {
    const out: Passage[] = [];
    const chunks = await this.prisma.noteSourceChunk
      .findMany({
        where: { noteId: note.id },
        orderBy: { index: 'asc' },
        select: { sourceText: true, pageStart: true, pageEnd: true },
        take: 200,
      })
      .catch(() => []);
    for (const c of chunks) {
      const text = String(c.sourceText || '');
      for (let i = 0; i < text.length && i < 40000; i += 1200) {
        out.push({ label: 'Source', text: text.slice(i, i + 1400), pageStart: c.pageStart, pageEnd: c.pageEnd });
      }
    }
    for (const t of noteTopics(note.listsOfTopic)) {
      out.push({ label: t.topic || 'Topic', text: `${t.topic}\n${t.explanation}`.slice(0, 2500) });
    }
    const sections = String(note.summary || '')
      .split(/\n(?=#{1,4}\s)|\n\s*\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    let buf = '';
    for (const s of sections) {
      if ((buf + '\n\n' + s).length > 1200 && buf) {
        out.push({ label: 'Summary', text: buf });
        buf = s;
      } else buf = buf ? `${buf}\n\n${s}` : s;
    }
    if (buf) out.push({ label: 'Summary', text: buf.slice(0, 2500) });
    const pack = note.studyPackJson as StudyPack | null;
    if (pack?.keyTerms?.length) {
      out.push({ label: 'Key terms', text: pack.keyTerms.map((k) => `${k.term}: ${k.definition}`).join('\n').slice(0, 2500) });
    }
    if (pack?.formulaSheet?.length) {
      out.push({
        label: 'Formulas',
        text: pack.formulaSheet.map((k) => `${k.name}: ${k.formula} (${k.meaning})`).join('\n').slice(0, 2500),
      });
    }
    return out;
  }

  async ask(
    noteId: string,
    viewer: NoteViewer,
    body: { question?: string; history?: { role?: string; content?: string }[] },
  ) {
    const question = str(body?.question, 1000);
    if (question.length < 2) throw new BadRequestException('Type a question about this note.');
    const note = await loadReadableNote(this.prisma, noteId, viewer);
    if (!String(note.summary || '').trim() && !noteTopics(note.listsOfTopic).length) {
      throw new BadRequestException('This note has no content to ask about yet.');
    }
    const history = (Array.isArray(body?.history) ? body.history : [])
      .slice(-6)
      .map((m) => ({ role: m?.role === 'assistant' ? ('assistant' as const) : ('user' as const), content: str(m?.content, 1500) }))
      .filter((m) => m.content);

    // Rank passages by keyword overlap with the question (+ the previous question for follow-ups).
    const lastUser = [...history].reverse().find((m) => m.role === 'user')?.content || '';
    const qWords = keywords(question);
    const ctxWords = keywords(lastUser);
    const all = await this.passages(note);
    const scored = all.map((p, idx) => {
      const lower = p.text.toLowerCase();
      let score = 0;
      for (const w of qWords) if (lower.includes(w)) score += 2;
      for (const w of ctxWords) if (lower.includes(w)) score += 0.5;
      if (p.label !== 'Summary' && p.label !== 'Source' && qWords.some((w) => p.label.toLowerCase().includes(w))) score += 3;
      return { p, idx, score };
    });
    const ranked = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || a.idx - b.idx);
    const picked: Passage[] = [];
    let budget = 7000;
    for (const s of ranked) {
      if (budget <= 0 || picked.length >= 6) break;
      picked.push(s.p);
      budget -= s.p.text.length;
    }
    if (!picked.length) {
      // Nothing matched literally (e.g. "summarise this"): give the opening of the note.
      for (const p of all.filter((x) => x.label === 'Summary' || x.label === 'Source').slice(0, 3)) picked.push(p);
      if (!picked.length) picked.push(...all.slice(0, 3));
    }

    const excerpts = picked.map((p, i) => `[${i + 1}] (${p.label}${p.pageStart ? `, p.${p.pageStart}${p.pageEnd && p.pageEnd !== p.pageStart ? `-${p.pageEnd}` : ''}` : ''})\n${p.text}`).join('\n\n');

    const usage = await this.premium.consume(viewer.id, 'ask_note');
    try {
      const raw = await this.openAi.chatMessagesCompletion({
        taskType: 'TUTOR',
        temperature: 0.3,
        maxTokens: 900,
        messages: [
          {
            role: 'system',
            content: `You answer questions about ONE lecture note titled "${note.title}" (${note.courseCode}). Use ONLY the note excerpts below, never outside knowledge.
If the excerpts don't contain the answer, say clearly "This note doesn't cover that." and suggest what in the note is closest. Keep answers short, clear markdown for a student.
Return ONLY JSON: {"answer":"markdown","covered":true|false,"used":[excerpt numbers you used],"followUps":["2-3 short follow-up questions answerable from the note"]}

NOTE EXCERPTS:
${excerpts}`,
          },
          ...history,
          { role: 'user', content: question },
        ],
      });
      const parsed = parseAiJson<{ answer?: string; covered?: boolean; used?: number[]; followUps?: string[] }>(raw);
      const answer = str(parsed?.answer ?? raw, 6000);
      if (!answer) throw new Error('empty answer');
      const covered = parsed ? parsed.covered !== false : !/doesn.t cover/i.test(answer);
      const usedIdx = Array.isArray(parsed?.used) ? parsed!.used.map((n) => Number(n) - 1).filter((n) => n >= 0 && n < picked.length) : [];
      const usedPassages = (usedIdx.length ? usedIdx.map((i) => picked[i]) : picked).filter(Boolean);
      const citations = covered
        ? Array.from(
            new Map(
              usedPassages
                .filter((p) => p.pageStart)
                .map((p) => [`${p.pageStart}-${p.pageEnd ?? p.pageStart}`, { pageStart: p.pageStart!, pageEnd: p.pageEnd ?? p.pageStart! }]),
            ).values(),
          )
        : [];
      const sources = covered
        ? Array.from(new Set(usedPassages.map((p) => p.label).filter((l) => l !== 'Source'))).slice(0, 4)
        : [];
      const followUps = (Array.isArray(parsed?.followUps) ? parsed!.followUps : []).map((q) => str(q, 200)).filter(Boolean).slice(0, 3);
      return {
        success: true,
        answer,
        covered,
        citations,
        sources,
        followUps,
        creditsSpent: usage.creditsSpent,
        ...(typeof usage.balanceAfter === 'number' ? { creditsBalance: usage.balanceAfter } : {}),
      };
    } catch (err) {
      await this.premium.rollback(usage.usageId);
      this.logger.warn(`ask note failed for ${note.id}: ${(err as Error)?.message}`);
      throw new ServiceUnavailableException('Could not answer right now. Please try again.');
    }
  }
}
