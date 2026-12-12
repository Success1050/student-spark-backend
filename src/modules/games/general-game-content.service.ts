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

export type PoolKind = 'MEMORY' | 'SCRAMBLE' | 'BATTLE' | 'ORDER' | 'TRUE_FALSE' | 'SPEED_MATH';

interface PoolEntry<T> {
  items: T[];
  createdAt: number;
}

const MAX_POOLS = 500;
/** Most items kept per question bank (oldest dropped first). */
const BANK_MAX = 300;
/** Where game banks are stored in topic_contents (no extra table needed). */
const BANK_EXAM_CODE = 'GAME';
const BANK_KIND = 'GAME_POOL';

const LEVEL_LABEL: Record<string, string> = {
  SECONDARY: 'secondary school',
  POLYTECHNIC: 'polytechnic',
  UNIVERSITY: 'university',
  OTHER: 'tertiary institution',
};

/**
 * AI content for "Play General" (no note) games, matched to the student's courses / class.
 * Questions go into a shared bank per (profile, game, difficulty), saved in the DB. Players are
 * served items they haven't seen recently, and the AI is only called to top the bank up.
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
  /** Recently served item keys per user + game kind (to avoid repeats across games). */
  private readonly recent = new Map<string, string[]>();
  private static readonly RECENT_MAX = 200;

  recentKeys(userId: string | undefined, kind: PoolKind): string[] {
    return userId ? this.recent.get(`${userId}|${kind}`) || [] : [];
  }

  /** Remember what a user was just served so the next game avoids it. */
  rememberServed(userId: string | undefined, kind: PoolKind, keys: string[]) {
    if (!userId || keys.length === 0) return;
    const k = `${userId}|${kind}`;
    const merged = [...(this.recent.get(k) || []), ...keys.map((x) => x.toLowerCase().trim())];
    this.recent.set(k, merged.slice(-GeneralGameContentService.RECENT_MAX));
    if (this.recent.size > 20_000) this.recent.clear();
  }

  /** Prompt suffix telling the AI what this student has already seen. */
  avoidText(avoid: string[]): string {
    if (!avoid.length) return '';
    const list = avoid.slice(-30).map((a) => `- ${a.slice(0, 90)}`).join('\n');
    return `\n\nThe student has ALREADY played these recently. Do NOT repeat or rephrase any of them; cover different facts:\n${list}`;
  }

  /** Last good AI battle questions for this user's profile (quick fallback when the AI is slow). */
  async cachedBattleQuestions(userId: string | undefined, focus?: string | null, difficulty?: GameDifficulty | null) {
    const profile = await this.getStudyProfile(userId, focus);
    const hit = this.pools.get(this.key('BATTLE', profile, difficulty || 'MIXED'));
    return hit ? shuffle(hit.items as BattleQuestion[]) : [];
  }

  /**
   * Shared question bank per (profile, game, difficulty).
   * - Each game is served from bank items this player hasn't seen recently: no AI call.
   * - The AI is only called when the unseen items run below one game's worth; its new
   *   items are added to the bank (deduplicated, capped), so the bank keeps growing and
   *   players still get questions they haven't played.
   * - The bank is saved in the DB (topic_contents, kind GAME_POOL) so it survives restarts.
   */
  private async pool<T>(
    kind: PoolKind,
    profile: StudyProfile,
    difficulty: GameDifficulty | string,
    build: (avoid: string[]) => Promise<T[]>,
    minSize: number,
    opts: { userId?: string; keyOf?: (item: T) => string } = {},
  ): Promise<T[]> {
    return this.bankPool(this.key(kind, profile, difficulty), kind, difficulty, build, minSize, opts);
  }

  /**
   * The same shared bank for games made from one note. `noteKey` should change when the
   * note is edited (e.g. id + updatedAt) so an edited note gets fresh questions.
   */
  async noteBank<T>(
    kind: PoolKind,
    noteKey: string,
    difficulty: GameDifficulty | string,
    build: (avoid: string[]) => Promise<T[]>,
    minSize: number,
    opts: { userId?: string; keyOf?: (item: T) => string } = {},
  ): Promise<T[]> {
    const key = createHash('sha1').update(`note|${noteKey}|${kind}|${difficulty}`.toLowerCase()).digest('hex');
    return this.bankPool(key, kind, difficulty, build, minSize, opts);
  }

  private async bankPool<T>(
    key: string,
    kind: PoolKind,
    difficulty: GameDifficulty | string,
    build: (avoid: string[]) => Promise<T[]>,
    minSize: number,
    opts: { userId?: string; keyOf?: (item: T) => string } = {},
  ): Promise<T[]> {
    const keyOf = (it: T) => (opts.keyOf ? opts.keyOf(it) : JSON.stringify(it)).toLowerCase().trim();
    const recent = this.recentKeys(opts.userId, kind);
    const seen = new Set(recent);

    let bank = (await this.loadBank<T>(key, kind, difficulty)) || [];
    let unseen = bank.filter((it) => !seen.has(keyOf(it)));
    if (unseen.length >= minSize) return unseen;

    // Not enough fresh items for this player: top the bank up with one AI call
    // (concurrent requests for the same bank share it).
    let job = this.inflight.get(key) as Promise<T[]> | undefined;
    if (!job) {
      const avoid = [...bank.slice(-20).map(keyOf), ...recent];
      job = (async () => {
        let items: T[] = [];
        try {
          items = await build(avoid);
        } catch (err) {
          this.logger.warn(`General ${kind} content attempt failed, retrying: ${(err as Error).message}`);
        }
        if (items.length < minSize) {
          try {
            items = await build(avoid);
          } catch (err) {
            this.logger.warn(`General ${kind} content generation failed: ${(err as Error).message}`);
          }
        }
        return items;
      })().finally(() => this.inflight.delete(key));
      this.inflight.set(key, job as Promise<unknown[]>);
    }
    const added = await job;

    if (added.length) {
      const current = ((this.pools.get(key)?.items as T[]) || bank).slice();
      const have = new Set(current.map(keyOf));
      for (const it of added) {
        const k = keyOf(it);
        if (!have.has(k)) {
          have.add(k);
          current.push(it);
        }
      }
      bank = current.slice(-BANK_MAX);
      this.rememberBank(key, bank);
      void this.saveBank(key, kind, difficulty, bank);
    }

    unseen = bank.filter((it) => !seen.has(keyOf(it)));
    if (unseen.length >= minSize) return unseen;
    // Still short (AI failed or the player has seen most of the bank): mix in the
    // freshest items so the game can still start.
    const fill = [...unseen, ...bank.filter((it) => seen.has(keyOf(it))).reverse()];
    return fill.length >= minSize ? fill : added.length ? added : bank;
  }

  private rememberBank(key: string, items: unknown[]) {
    if (!this.pools.has(key) && this.pools.size >= MAX_POOLS) {
      const oldest = this.pools.keys().next().value;
      if (oldest) this.pools.delete(oldest);
    }
    this.pools.set(key, { items, createdAt: Date.now() });
  }

  /** Bank from memory, else from the DB (loaded once per process). */
  private async loadBank<T>(key: string, kind: PoolKind, difficulty: GameDifficulty | string): Promise<T[] | null> {
    const hit = this.pools.get(key);
    if (hit) return hit.items as T[];
    try {
      const row = await this.prisma.topicContent.findFirst({
        where: { examCode: BANK_EXAM_CODE, subject: key, kind: BANK_KIND },
        select: { contentJson: true },
      });
      const items = Array.isArray((row?.contentJson as any)?.items) ? ((row!.contentJson as any).items as T[]) : [];
      this.rememberBank(key, items);
      return items;
    } catch (err) {
      this.logger.warn(`Game bank load failed (${kind}/${difficulty}): ${(err as Error).message}`);
      return null;
    }
  }

  private async saveBank(key: string, kind: PoolKind, difficulty: GameDifficulty | string, items: unknown[]) {
    try {
      const contentJson = { items } as any;
      const existing = await this.prisma.topicContent.findFirst({
        where: { examCode: BANK_EXAM_CODE, subject: key, kind: BANK_KIND },
        select: { id: true },
      });
      if (existing) {
        await this.prisma.topicContent.update({ where: { id: existing.id }, data: { contentJson } });
      } else {
        await this.prisma.topicContent.create({
          data: {
            examCode: BANK_EXAM_CODE,
            subject: key,
            topic: kind,
            kind: BANK_KIND,
            difficulty: String(difficulty || 'MIXED'),
            contentJson,
          },
        });
      }
    } catch (err) {
      this.logger.warn(`Game bank save failed (${kind}): ${(err as Error).message}`);
    }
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
      async (avoid) => {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.7,
          maxTokens: 1600,
          systemPrompt:
            'You design fair, accurate study games for Nigerian students. Facts must be correct and appropriate for the level. Reply with JSON only.',
          userPrompt: `Create 14 "match the pair" cards for ${this.describe(profile)}.
Spread them across the subjects listed.

RULES
- Every fact must be correct and suitable for this level of study.
- Each MATCH must answer ONLY its own PROMPT and clearly not fit any other prompt in the set.
- PROMPT: a key term, concept, formula, person or short question (max 7 words).
- MATCH: its meaning, value or answer (max 14 words). Do not repeat the prompt's words.
- NEVER pair a generic category label with one example.
- ${this.levelGuide(difficulty)}
- "kind" is "TERM" (term -> meaning), "QUESTION" (question -> answer) or "FORMULA" (formula -> what it calculates).

Reply ONLY with JSON: {"pairs":[{"prompt":"...","match":"...","kind":"TERM"}]}${this.avoidText(avoid)}`,
        });
        const parsed = parseAiJson(raw);
        return validateMemoryPairs(Array.isArray(parsed) ? parsed : parsed?.pairs);
      },
      8,
      { userId, keyOf: (p) => p.prompt },
    );
    // The caller picks the pairs it uses and records them as served.
    const served = shuffle(pairs).slice(0, 14);
    return { pairs: served, label: profile.label };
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
      async (avoid) => {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.7,
          maxTokens: 2000,
          systemPrompt:
            'You design fair, accurate word-guessing study games for Nigerian students. Reply with JSON only.',
          userPrompt: `Create 12 "guess the concept" rounds for ${this.describe(profile)}.
Spread them across the subjects listed.

Each ANSWER is ONE real word or standard single-word term: ${minLen}-${maxLen} letters, A-Z only. No abbreviations and no joined-up phrases (bad: LINKEDLIST, NPCLASS).
For each round give:
- "category": the subject it belongs to (max 3 words).
- "clue": a clear question describing the concept WITHOUT using the word (max 18 words).
- "hints": exactly 3 extra hints, vague to very helpful, about its meaning, use or an example. NEVER reveal letters, the letter count, or the word.
${this.levelGuide(difficulty)}

Reply ONLY with JSON: {"rounds":[{"word":"OSMOSIS","category":"Biology","clue":"...","hints":["...","...","..."]}]}${this.avoidText(avoid)}`,
        });
        const parsed = parseAiJson(raw);
        const items: any[] = Array.isArray(parsed) ? parsed : parsed?.rounds || [];
        return validateScrambleRounds(items, profile.subjects[0] || 'General', 'general-scramble');
      },
      5,
      { userId, keyOf: (r) => r.word },
    );
    // The caller picks the rounds it uses and records them as served.
    const servedRounds = shuffle(rounds).slice(0, 14);
    return { rounds: servedRounds, label: profile.label };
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
      async (avoid) => {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.7,
          maxTokens: 2400,
          systemPrompt:
            'You write competitive, fair, accurate 4-option quiz questions for Nigerian students. Reply with JSON only.',
          userPrompt: `Write ${Math.max(8, count + 4)} multiple-choice questions for a live quiz battle between classmates: ${this.describe(profile)}.
${profile.subjects.length > 1 ? 'Spread them across the subjects listed. ' : ''}${difficulty ? this.levelGuide(difficulty) : 'Mix easy, medium and hard.'}

RULES
- Exactly one correct option; the other 3 must be plausible but clearly wrong.
- Keep questions short enough to read in 5 seconds (max 25 words) and options short (max 8 words).
- Facts must be correct for this level of study.
- "explanation": one short sentence on why the answer is right.

Reply ONLY with JSON: {"questions":[{"question":"...","options":["A","B","C","D"],"correctIndex":0,"explanation":"...","category":"Biology"}]}${this.avoidText(avoid)}`,
        });
        const parsed = parseAiJson(raw);
        const items: any[] = Array.isArray(parsed) ? parsed : parsed?.questions || [];
        return validateBattleItems(items, profile.subjects[0] || 'General', 'general-battle');
      },
      Math.min(10, Math.max(5, count)),
      { userId, keyOf: (q) => q.question },
    );
    this.rememberServed(userId, 'BATTLE', questions.slice(0, count).map((q) => q.question));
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
    /** Note id + version: reuse this note's saved rounds instead of calling the AI each game. */
    noteKey?: string;
    count: number;
  }): Promise<{ rounds: OrderItRound[]; label: string }> {
    const system =
      'You design fair, accurate sequencing games for Nigerian students. Orders must be factually correct. Reply with JSON only.';
    if (o.noteContext) {
      try {
        const buildFromNote = async (avoid: string[]) => {
          const raw = await this.openai.chatCompletion({
            taskType: 'QUIZ',
            temperature: 0.5,
            maxTokens: 1800,
            systemPrompt: system,
            userPrompt: `${this.orderPrompt(o.count + 2, o.difficulty, 'using ONLY facts from the note below')}${this.avoidText(avoid)}

NOTE:
${o.noteContext}`,
          });
          const parsed = parseAiJson(raw);
          return validateOrderRounds(Array.isArray(parsed) ? parsed : parsed?.rounds, o.noteTitle || 'Note', 'order-note');
        };
        const rounds = o.noteKey
          ? await this.noteBank<OrderItRound>('ORDER', o.noteKey, o.difficulty, buildFromNote, Math.min(3, o.count), {
              userId: o.userId,
              keyOf: (r) => r.title,
            })
          : await buildFromNote(this.recentKeys(o.userId, 'ORDER'));
        if (rounds.length >= 3) {
          const served = shuffle(rounds).slice(0, o.count);
          this.rememberServed(o.userId, 'ORDER', served.map((r) => r.title));
          return { rounds: served, label: o.noteTitle || 'Your note' };
        }
      } catch (err) {
        this.logger.warn(`Order It (note) generation failed: ${(err as Error).message}`);
      }
    }
    const profile = await this.getStudyProfile(o.userId, o.focus);
    const rounds = await this.pool<OrderItRound>(
      'ORDER',
      profile,
      o.difficulty,
      async (avoid) => {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.7,
          maxTokens: 2600,
          systemPrompt: system,
          userPrompt: this.orderPrompt(10, o.difficulty, `for ${this.describe(profile)}`) + this.avoidText(avoid),
        });
        const parsed = parseAiJson(raw);
        return validateOrderRounds(Array.isArray(parsed) ? parsed : parsed?.rounds, profile.subjects[0] || 'General', 'order');
      },
      5,
      { userId: o.userId, keyOf: (r) => r.title },
    );
    const servedOrder = shuffle(rounds).slice(0, o.count);
    this.rememberServed(o.userId, 'ORDER', servedOrder.map((r) => r.title));
    return { rounds: servedOrder, label: profile.label };
  }

  /** True/False statements from a note (not cached) or general content (cached pool). */
  async trueFalseStatements(o: {
    userId?: string;
    difficulty: GameDifficulty;
    focus?: string | null;
    noteContext?: string;
    noteTitle?: string;
    /** Note id + version: reuse this note's saved statements instead of calling the AI each game. */
    noteKey?: string;
    count: number;
  }): Promise<{ statements: TrueFalseStatement[]; label: string }> {
    const system = 'You write accurate, fair true-or-false quiz statements for Nigerian students. Reply with JSON only.';
    if (o.noteContext) {
      try {
        const buildFromNote = async (avoid: string[]) => {
          const raw = await this.openai.chatCompletion({
            taskType: 'QUIZ',
            temperature: 0.5,
            maxTokens: Math.min(3500, 90 * (o.count + 4) + 200),
            systemPrompt: system,
            userPrompt: `${this.trueFalsePrompt(o.count + 4, o.difficulty, 'using ONLY facts from the note below')}${this.avoidText(avoid)}

NOTE:
${o.noteContext}`,
          });
          const parsed = parseAiJson(raw);
          return validateTrueFalse(Array.isArray(parsed) ? parsed : parsed?.statements, o.noteTitle || 'Note', 'tf-note');
        };
        const st = o.noteKey
          ? await this.noteBank<TrueFalseStatement>(
              'TRUE_FALSE',
              o.noteKey,
              o.difficulty,
              buildFromNote,
              Math.min(8, o.count),
              { userId: o.userId, keyOf: (x) => x.statement },
            )
          : await buildFromNote(this.recentKeys(o.userId, 'TRUE_FALSE'));
        if (st.length >= Math.min(8, o.count)) {
          const served = shuffle(st).slice(0, o.count);
          this.rememberServed(o.userId, 'TRUE_FALSE', served.map((x) => x.statement));
          return { statements: served, label: o.noteTitle || 'Your note' };
        }
      } catch (err) {
        this.logger.warn(`True/False (note) generation failed: ${(err as Error).message}`);
      }
    }
    const profile = await this.getStudyProfile(o.userId, o.focus);
    const statements = await this.pool<TrueFalseStatement>(
      'TRUE_FALSE',
      profile,
      o.difficulty,
      async (avoid) => {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.7,
          maxTokens: 2600,
          systemPrompt: system,
          userPrompt: this.trueFalsePrompt(30, o.difficulty, `for ${this.describe(profile)}`) + this.avoidText(avoid),
        });
        const parsed = parseAiJson(raw);
        return validateTrueFalse(Array.isArray(parsed) ? parsed : parsed?.statements, profile.subjects[0] || 'General', 'tf');
      },
      12,
      { userId: o.userId, keyOf: (st) => st.statement },
    );
    const servedTf = shuffle(statements).slice(0, o.count);
    this.rememberServed(o.userId, 'TRUE_FALSE', servedTf.map((st) => st.statement));
    return { statements: servedTf, label: profile.label };
  }
}
