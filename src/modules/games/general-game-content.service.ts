import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { OpenAiService } from '../ai/services/openai.service.js';
import type { BattleQuestion, ConceptScrambleRound, OrderItRound, TrueFalseStatement } from './dto/games.dto.js';
import {
  GameDifficulty,
  MemoryPair,
  parseAiJson,
  shuffle,
  validateBattleItems,
  validateMemoryPairs,
  validateOrderRounds,
  validateScrambleRounds,
  validateTrueFalse,
} from './solo-game-generators.js';

/** What a student studies, used to make "Play General" games relevant to them. */
export interface StudyProfile {
  /** e.g. "university", "polytechnic", "secondary school" */
  level: string;
  /** e.g. "SS2", "300 Level" */
  className: string | null;
  /** Courses / subjects / recent note titles, most relevant first. */
  subjects: string[];
  /** Short label for the UI, e.g. "CSC 201 · Data Structures". */
  label: string;
}

type PoolKind = 'MEMORY' | 'SCRAMBLE' | 'BATTLE' | 'ORDER' | 'TRUE_FALSE';

interface PoolEntry<T> {
  items: T[];
  createdAt: number;
}

const POOL_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_POOLS = 500;

const LEVEL_LABEL: Record<string, string> = {
  SECONDARY: 'secondary school',
  POLYTECHNIC: 'polytechnic',
  UNIVERSITY: 'university',
  OTHER: 'tertiary institution',
};

/**
 * AI content for "Play General" (no note) games, matched to the student's courses / class.
 * Pools are cached per (profile, game, difficulty) for a few hours and shared by students with
 * the same profile, so a game costs no tokens most of the time; each game samples a fresh mix.
 */
@Injectable()
export class GeneralGameContentService {
  private readonly logger = new Logger(GeneralGameContentService.name);
  private readonly pools = new Map<string, PoolEntry<unknown>>();
  private readonly inflight = new Map<string, Promise<unknown[]>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly openai: OpenAiService,
  ) {}

  /** A host / player-chosen area of concentration, e.g. "Organic chemistry" or "WAEC English". */
  static cleanFocus(focus?: string | null): string | null {
    const f = String(focus || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    return f.length >= 2 ? f : null;
  }

  static isGeneralKnowledge(focus?: string | null): boolean {
    return /^(general|general knowledge|gk|general studies)$/i.test(String(focus || '').trim());
  }

  async getStudyProfile(userId?: string, focus?: string | null): Promise<StudyProfile> {
    const base = await this.loadStudyProfile(userId);
    const f = GeneralGameContentService.cleanFocus(focus);
    if (f && GeneralGameContentService.isGeneralKnowledge(f)) {
      return {
        ...base,
        subjects: [
          'General knowledge: current affairs, Nigeria and Africa, world events, science and technology, history, geography, sports, arts, literature and everyday facts',
        ],
        label: 'General knowledge',
      };
    }
    return f ? { ...base, subjects: [f], label: f } : base;
  }

  /** Topic chips for game settings: General knowledge first, then the student's own subjects. */
  async topicSuggestions(userId?: string): Promise<{ label: string; level: string; suggestions: string[] }> {
    const profile = await this.loadStudyProfile(userId);
    const suggestions = ['General knowledge', ...profile.subjects.map((s) => s.slice(0, 40))].filter(
      (v, i, arr) => arr.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === i,
    );
    return { label: profile.label, level: profile.level, suggestions: suggestions.slice(0, 8) };
  }

  private async loadStudyProfile(userId?: string): Promise<StudyProfile> {
    const fallback: StudyProfile = {
      level: 'university or secondary school',
      className: null,
      subjects: [],
      label: 'General knowledge',
    };
    if (!userId) return fallback;
    try {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          courses: true,
          userCourses: { select: { courseCode: true }, take: 8 },
          schoolClass: { select: { name: true, levelCode: true } },
          school: { select: { institutionType: true } },
          notes: { select: { title: true }, orderBy: { createdAt: 'desc' }, take: 6 },
        },
      });
      if (!user) return fallback;
      const clean = (v: unknown) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      const subjects = Array.from(
        new Set(
          [
            ...(user.courses || []),
            ...(user.userCourses || []).map((c) => c.courseCode),
            ...(user.notes || []).map((n) => n.title),
          ]
            .map(clean)
            .filter((s) => s.length >= 2),
        ),
      ).slice(0, 8);
      const level = LEVEL_LABEL[String(user.school?.institutionType || '')] || fallback.level;
      const className = clean(user.schoolClass?.levelCode || user.schoolClass?.name) || null;
      return {
        level,
        className,
        subjects,
        label: subjects.length ? subjects.slice(0, 2).join(' · ') : 'General knowledge',
      };
    } catch (err) {
      this.logger.warn(`Study profile lookup failed: ${(err as Error).message}`);
      return fallback;
    }
  }

  private describe(profile: StudyProfile): string {
    const who = `a ${profile.level} student${profile.className ? ` in ${profile.className}` : ''} in Nigeria`;
    return profile.subjects.length
      ? `${who} studying: ${profile.subjects.join('; ')}`
      : `${who} (no courses listed — use broad, useful general knowledge: sciences, English, maths, current affairs, study skills, Nigerian civics)`;
  }

  private key(kind: PoolKind, profile: StudyProfile, difficulty: GameDifficulty | string) {
    const raw = [kind, difficulty, profile.level, profile.className || '', ...[...profile.subjects].sort()].join('|');
    return createHash('sha1').update(raw.toLowerCase()).digest('hex');
  }

  /** Returns a cached pool or builds one (concurrent requests share the same AI call). */
  private async pool<T>(
    kind: PoolKind,
    profile: StudyProfile,
    difficulty: GameDifficulty | string,
    build: () => Promise<T[]>,
    minSize: number,
  ): Promise<T[]> {
    const key = this.key(kind, profile, difficulty);
    const hit = this.pools.get(key);
    if (hit && Date.now() - hit.createdAt < POOL_TTL_MS && hit.items.length >= minSize) return hit.items as T[];

    const running = this.inflight.get(key);
    if (running) return (await running) as T[];

    // One retry: AI calls occasionally time out or return unusable JSON.
    const attempt = async () => {
      try {
        const first = await build();
        if (first.length >= minSize) return first;
      } catch (err) {
        this.logger.warn(`General ${kind} content attempt failed, retrying: ${(err as Error).message}`);
      }
      return build();
    };
    const job = attempt()
      .then((items) => {
        if (items.length >= minSize) {
          if (this.pools.size >= MAX_POOLS) {
            const oldest = this.pools.keys().next().value;
            if (oldest) this.pools.delete(oldest);
          }
          this.pools.set(key, { items, createdAt: Date.now() });
        }
        return items;
      })
      .catch((err) => {
        this.logger.warn(`General ${kind} content generation failed: ${(err as Error).message}`);
        return [] as T[];
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, job as Promise<unknown[]>);
    return job;
  }

  private levelGuide(difficulty: GameDifficulty | string) {
    return difficulty === 'EASY'
      ? 'EASY: core, foundational ideas.'
      : difficulty === 'HARD'
        ? 'HARD: finer details, distinctions, numbers and less obvious facts.'
        : 'MEDIUM: important ideas a good student should know.';
  }

  async memoryPairs(
    userId: string | undefined,
    difficulty: GameDifficulty,
    focus?: string | null,
  ): Promise<{ pairs: MemoryPair[]; label: string }> {
    const profile = await this.getStudyProfile(userId, focus);
    const pairs = await this.pool<MemoryPair>(
      'MEMORY',
      profile,
      difficulty,
      async () => {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.7,
          maxTokens: 1600,
          systemPrompt:
            'You design fair, accurate study games for Nigerian students. Facts must be correct and appropriate for the level. Reply with JSON only.',
          userPrompt: `Create 18 "match the pair" cards for ${this.describe(profile)}.
Spread them across the subjects listed.

RULES
- Every fact must be correct and suitable for this level of study.
- Each MATCH must answer ONLY its own PROMPT and clearly not fit any other prompt in the set.
- PROMPT: a key term, concept, formula, person or short question (max 7 words).
- MATCH: its meaning, value or answer (max 14 words). Do not repeat the prompt's words.
- NEVER pair a generic category label with one example.
- ${this.levelGuide(difficulty)}
- "kind" is "TERM" (term -> meaning), "QUESTION" (question -> answer) or "FORMULA" (formula -> what it calculates).

Reply ONLY with JSON: {"pairs":[{"prompt":"...","match":"...","kind":"TERM"}]}`,
        });
        const parsed = parseAiJson(raw);
        return validateMemoryPairs(Array.isArray(parsed) ? parsed : parsed?.pairs);
      },
      8,
    );
    return { pairs: shuffle(pairs), label: profile.label };
  }

  async scrambleRounds(
    userId: string | undefined,
    difficulty: GameDifficulty,
    focus?: string | null,
  ): Promise<{ rounds: ConceptScrambleRound[]; label: string }> {
    const profile = await this.getStudyProfile(userId, focus);
    const [minLen, maxLen] = difficulty === 'EASY' ? [4, 7] : difficulty === 'HARD' ? [7, 12] : [5, 10];
    const rounds = await this.pool<ConceptScrambleRound>(
      'SCRAMBLE',
      profile,
      difficulty,
      async () => {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.7,
          maxTokens: 2000,
          systemPrompt:
            'You design fair, accurate word-guessing study games for Nigerian students. Reply with JSON only.',
          userPrompt: `Create 14 "guess the concept" rounds for ${this.describe(profile)}.
Spread them across the subjects listed.

Each ANSWER is ONE real word or standard single-word term: ${minLen}-${maxLen} letters, A-Z only. No abbreviations and no joined-up phrases (bad: LINKEDLIST, NPCLASS).
For each round give:
- "category": the subject it belongs to (max 3 words).
- "clue": a clear question describing the concept WITHOUT using the word (max 18 words).
- "hints": exactly 3 extra hints, vague to very helpful, about its meaning, use or an example. NEVER reveal letters, the letter count, or the word.
${this.levelGuide(difficulty)}

Reply ONLY with JSON: {"rounds":[{"word":"OSMOSIS","category":"Biology","clue":"...","hints":["...","...","..."]}]}`,
        });
        const parsed = parseAiJson(raw);
        const items: any[] = Array.isArray(parsed) ? parsed : parsed?.rounds || [];
        return validateScrambleRounds(items, profile.subjects[0] || 'General', 'general-scramble');
      },
      5,
    );
    return { rounds: shuffle(rounds), label: profile.label };
  }

  /** General multiple-choice questions for live battles (host's profile picks the subjects). */
  async battleQuestions(
    userId: string | undefined,
    count: number,
    opts: { difficulty?: GameDifficulty | null; focus?: string | null } = {},
  ): Promise<BattleQuestion[]> {
    const profile = await this.getStudyProfile(userId, opts.focus);
    const difficulty = opts.difficulty || null;
    const questions = await this.pool<BattleQuestion>(
      'BATTLE',
      profile,
      difficulty || 'MIXED',
      async () => {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.7,
          maxTokens: 3500,
          systemPrompt:
            'You write competitive, fair, accurate 4-option quiz questions for Nigerian students. Reply with JSON only.',
          userPrompt: `Write 24 multiple-choice questions for a live quiz battle between classmates: ${this.describe(profile)}.
${profile.subjects.length > 1 ? 'Spread them across the subjects listed. ' : ''}${difficulty ? this.levelGuide(difficulty) : 'Mix easy, medium and hard.'}

RULES
- Exactly one correct option; the other 3 must be plausible but clearly wrong.
- Keep questions short enough to read in 5 seconds (max 25 words) and options short (max 8 words).
- Facts must be correct for this level of study.
- "explanation": one short sentence on why the answer is right.

Reply ONLY with JSON: {"questions":[{"question":"...","options":["A","B","C","D"],"correctIndex":0,"explanation":"...","category":"Biology"}]}`,
        });
        const parsed = parseAiJson(raw);
        const items: any[] = Array.isArray(parsed) ? parsed : parsed?.questions || [];
        return validateBattleItems(items, profile.subjects[0] || 'General', 'general-battle');
      },
      10,
    );
    // Fresh option order and ids for every game, so a reused pool doesn't look identical.
    return shuffle(questions)
      .slice(0, count)
      .map((q, i) => {
        const answer = q.options[q.correctIndex];
        const options = shuffle([...q.options]);
        return { ...q, id: `general-battle-${i + 1}-${Date.now() % 100000}`, options, correctIndex: options.indexOf(answer) };
      });
  }

  /** Steps per Order It round by difficulty. */
  private orderSize(difficulty: GameDifficulty | string) {
    return difficulty === 'EASY' ? '3-4' : difficulty === 'HARD' ? '5-6' : '4-5';
  }

  private orderPrompt(count: number, difficulty: GameDifficulty | string, source: string) {
    return `Create ${count} "put these in the right order" rounds ${source}.
Each round: a short instruction ("title", max 14 words, e.g. "Put the stages of mitosis in order") and ${this.orderSize(difficulty)} short "items" (max 10 words each) listed in the CORRECT order.
Good sequences: biological / chemical processes, historical events by date, steps of a method or algorithm, stages of a cycle, grammar or essay structure, life cycles, order of operations, size or rank orders.
RULES
- The correct order must be factual and unambiguous (no two valid orders).
- Items must be distinct and must not contain numbers or words that give the order away ("first", "finally", step numbers, years unless the round is about dates).
- "explanation": one short sentence on why that order is correct.
- ${this.levelGuide(difficulty)}

Reply ONLY with JSON: {"rounds":[{"title":"...","items":["...","...","..."],"category":"Biology","explanation":"..."}]}`;
  }

  private trueFalsePrompt(count: number, difficulty: GameDifficulty | string, source: string) {
    return `Write ${count} quick TRUE-or-FALSE statements ${source}.
RULES
- Each statement is short (max 22 words), clear and unambiguous: definitely true or definitely false.
- About half true and half false. False ones should be plausible (a common misconception, a swapped fact, a wrong number), never silly.
- No trick wording, no double negatives, no "always/never" traps unless they are the actual point.
- "explanation": one short sentence giving the correct fact.
- ${this.levelGuide(difficulty)}

Reply ONLY with JSON: {"statements":[{"statement":"...","isTrue":true,"explanation":"...","category":"Physics"}]}`;
  }

  /** Order It rounds from a note (not cached) or general content matched to the student (cached pool). */
  async orderRounds(o: {
    userId?: string;
    difficulty: GameDifficulty;
    focus?: string | null;
    noteContext?: string;
    noteTitle?: string;
    count: number;
  }): Promise<{ rounds: OrderItRound[]; label: string }> {
    const system =
      'You design fair, accurate sequencing games for Nigerian students. Orders must be factually correct. Reply with JSON only.';
    if (o.noteContext) {
      try {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.5,
          maxTokens: 1800,
          systemPrompt: system,
          userPrompt: `${this.orderPrompt(o.count + 2, o.difficulty, 'using ONLY facts from the note below')}

NOTE:
${o.noteContext}`,
        });
        const parsed = parseAiJson(raw);
        const rounds = validateOrderRounds(Array.isArray(parsed) ? parsed : parsed?.rounds, o.noteTitle || 'Note', 'order-note');
        if (rounds.length >= 3) return { rounds: shuffle(rounds).slice(0, o.count), label: o.noteTitle || 'Your note' };
      } catch (err) {
        this.logger.warn(`Order It (note) generation failed: ${(err as Error).message}`);
      }
    }
    const profile = await this.getStudyProfile(o.userId, o.focus);
    const rounds = await this.pool<OrderItRound>(
      'ORDER',
      profile,
      o.difficulty,
      async () => {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.7,
          maxTokens: 2600,
          systemPrompt: system,
          userPrompt: this.orderPrompt(14, o.difficulty, `for ${this.describe(profile)}`),
        });
        const parsed = parseAiJson(raw);
        return validateOrderRounds(Array.isArray(parsed) ? parsed : parsed?.rounds, profile.subjects[0] || 'General', 'order');
      },
      5,
    );
    return { rounds: shuffle(rounds).slice(0, o.count), label: profile.label };
  }

  /** True/False statements from a note (not cached) or general content (cached pool). */
  async trueFalseStatements(o: {
    userId?: string;
    difficulty: GameDifficulty;
    focus?: string | null;
    noteContext?: string;
    noteTitle?: string;
    count: number;
  }): Promise<{ statements: TrueFalseStatement[]; label: string }> {
    const system = 'You write accurate, fair true-or-false quiz statements for Nigerian students. Reply with JSON only.';
    if (o.noteContext) {
      try {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.5,
          maxTokens: Math.min(3500, 90 * (o.count + 4) + 200),
          systemPrompt: system,
          userPrompt: `${this.trueFalsePrompt(o.count + 4, o.difficulty, 'using ONLY facts from the note below')}

NOTE:
${o.noteContext}`,
        });
        const parsed = parseAiJson(raw);
        const st = validateTrueFalse(Array.isArray(parsed) ? parsed : parsed?.statements, o.noteTitle || 'Note', 'tf-note');
        if (st.length >= Math.min(8, o.count)) return { statements: shuffle(st).slice(0, o.count), label: o.noteTitle || 'Your note' };
      } catch (err) {
        this.logger.warn(`True/False (note) generation failed: ${(err as Error).message}`);
      }
    }
    const profile = await this.getStudyProfile(o.userId, o.focus);
    const statements = await this.pool<TrueFalseStatement>(
      'TRUE_FALSE',
      profile,
      o.difficulty,
      async () => {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.7,
          maxTokens: 3800,
          systemPrompt: system,
          userPrompt: this.trueFalsePrompt(44, o.difficulty, `for ${this.describe(profile)}`),
        });
        const parsed = parseAiJson(raw);
        return validateTrueFalse(Array.isArray(parsed) ? parsed : parsed?.statements, profile.subjects[0] || 'General', 'tf');
      },
      12,
    );
    return { statements: shuffle(statements).slice(0, o.count), label: profile.label };
  }
}
