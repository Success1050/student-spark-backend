import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../database/prisma.service.js';
import { OpenAiService } from '../ai/services/openai.service.js';
import type { BattleQuestion, ConceptScrambleRound } from './dto/games.dto.js';
import {
  GameDifficulty,
  MemoryPair,
  parseAiJson,
  shuffle,
  validateBattleItems,
  validateMemoryPairs,
  validateScrambleRounds,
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

type PoolKind = 'MEMORY' | 'SCRAMBLE' | 'BATTLE';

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

  async getStudyProfile(userId?: string): Promise<StudyProfile> {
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

  private key(kind: PoolKind, profile: StudyProfile, difficulty: GameDifficulty) {
    const raw = [kind, difficulty, profile.level, profile.className || '', ...[...profile.subjects].sort()].join('|');
    return createHash('sha1').update(raw.toLowerCase()).digest('hex');
  }

  /** Returns a cached pool or builds one (concurrent requests share the same AI call). */
  private async pool<T>(
    kind: PoolKind,
    profile: StudyProfile,
    difficulty: GameDifficulty,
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

  private levelGuide(difficulty: GameDifficulty) {
    return difficulty === 'EASY'
      ? 'EASY: core, foundational ideas.'
      : difficulty === 'HARD'
        ? 'HARD: finer details, distinctions, numbers and less obvious facts.'
        : 'MEDIUM: important ideas a good student should know.';
  }

  async memoryPairs(userId: string | undefined, difficulty: GameDifficulty): Promise<{ pairs: MemoryPair[]; label: string }> {
    const profile = await this.getStudyProfile(userId);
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
  ): Promise<{ rounds: ConceptScrambleRound[]; label: string }> {
    const profile = await this.getStudyProfile(userId);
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
  async battleQuestions(userId: string | undefined, count: number): Promise<BattleQuestion[]> {
    const profile = await this.getStudyProfile(userId);
    const questions = await this.pool<BattleQuestion>(
      'BATTLE',
      profile,
      'MEDIUM',
      async () => {
        const raw = await this.openai.chatCompletion({
          taskType: 'QUIZ',
          temperature: 0.7,
          maxTokens: 3500,
          systemPrompt:
            'You write competitive, fair, accurate 4-option quiz questions for Nigerian students. Reply with JSON only.',
          userPrompt: `Write 24 multiple-choice questions for a live quiz battle between classmates: ${this.describe(profile)}.
Spread them across the subjects listed and mix easy, medium and hard.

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
}
