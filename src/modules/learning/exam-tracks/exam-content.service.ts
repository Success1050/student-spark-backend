import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { OpenAiService } from '../../ai/services/openai.service.js';
import { MasteryService } from '../mastery.service.js';

export type Difficulty = 'EASY' | 'MEDIUM' | 'HARD';
export const DIFFICULTIES: Difficulty[] = ['EASY', 'MEDIUM', 'HARD'];

/** One pooled question (shared by every student). Options are already shuffled on insert. */
export interface PoolQuestion {
  prompt: string;
  options: string[];
  answerIndex: number;
  explanation: string;
}

export interface LessonContent {
  summary: string;
  keyPoints: string[];
  workedExample: { question: string; solution: string } | null;
  commonMistakes: string[];
  examTips: string[];
}

/** A pool row reference: TopicContent id + question index inside it. */
export interface PoolRow {
  id: string;
  subject: string;
  topic: string;
  difficulty: string;
  questions: PoolQuestion[];
}

/** Max questions we ever generate per (exam, subject, topic, difficulty). Beyond that we reuse. */
export const POOL_CAP = 60;
const BATCH = 12;

const clean = (v: unknown, max: number) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

function parseJson(raw: string): any {
  const cleaned = String(raw || '').replace(/```(json)?/gi, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.search(/[[{]/);
    const end = Math.max(cleaned.lastIndexOf('}'), cleaned.lastIndexOf(']'));
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error('AI reply was not valid JSON');
  }
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Strict MCQ validation: 4 distinct options, a valid answer index, no duplicates (in batch or pool). */
export function validateQuestions(items: unknown, seen: Set<string>): (PoolQuestion & { t?: number })[] {
  const out: (PoolQuestion & { t?: number })[] = [];
  for (const item of Array.isArray(items) ? items : []) {
    const prompt = clean(item?.q ?? item?.question ?? item?.prompt, 400);
    const options: string[] = Array.isArray(item?.options) ? item.options.map((o: unknown) => clean(o, 160)) : [];
    const answer = Number(item?.answer ?? item?.answerIndex ?? item?.correctIndex);
    if (prompt.length < 8 || options.length !== 4 || options.some((o) => !o)) continue;
    if (new Set(options.map((o) => o.toLowerCase())).size !== 4) continue;
    if (!Number.isInteger(answer) || answer < 0 || answer > 3) continue;
    if (options.some((o) => /^(all|none) of the above$/i.test(o))) continue;
    const fp = MasteryService.fingerprint(prompt);
    if (seen.has(fp)) continue;
    seen.add(fp);
    const correct = options[answer];
    const shuffled = shuffle(options);
    out.push({
      prompt,
      options: shuffled,
      answerIndex: shuffled.indexOf(correct),
      explanation: clean(item?.explanation, 400),
      ...(Number.isInteger(Number(item?.t)) ? { t: Number(item.t) } : {}),
    });
  }
  return out;
}

const LEVEL_GUIDE: Record<Difficulty, string> = {
  EASY: 'EASY: direct recall of definitions and basic facts, one-step questions.',
  MEDIUM: 'MEDIUM: typical exam standard, application of concepts, short calculations where relevant.',
  HARD: 'HARD: the toughest questions seen in the real exam: multi-step reasoning, tricky distractors.',
};

const SYSTEM =
  'You are an experienced Nigerian examiner who writes accurate, exam-standard questions that match the official syllabus. Every fact and answer must be correct. Reply with JSON only.';

/**
 * AI content for exam tracks. Everything is generated once and stored in TopicContent so it is
 * shared by every student preparing for the same exam (AI cost stays tiny as usage grows).
 */
@Injectable()
export class ExamContentService {
  private readonly logger = new Logger(ExamContentService.name);
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly openai: OpenAiService,
  ) {}

  /** Run once per key at a time (two students opening the same topic share one AI call). */
  private once<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key) as Promise<T> | undefined;
    if (existing) return existing;
    const p = fn().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private examLabel(exam: string) {
    return exam === 'UNIVERSITY' ? 'Nigerian university' : exam === 'WAEC' ? 'WAEC/NECO SSCE' : 'JAMB UTME';
  }

  // ---------------------------------------------------------------- lessons

  async getLesson(exam: string, subject: string, topic: string): Promise<LessonContent | null> {
    const row = await this.prisma.topicContent.findFirst({
      where: { examCode: exam, subject, topic, kind: 'LESSON' },
      orderBy: { createdAt: 'asc' },
    });
    return row ? (row.contentJson as unknown as LessonContent) : null;
  }

  async getOrCreateLesson(exam: string, subject: string, topic: string): Promise<LessonContent> {
    const existing = await this.getLesson(exam, subject, topic);
    if (existing) return existing;
    return this.once(`lesson|${exam}|${subject}|${topic}`, async () => {
      const again = await this.getLesson(exam, subject, topic);
      if (again) return again;
      const raw = await this.openai.chatCompletion({
        taskType: 'QUIZ',
        temperature: 0.4,
        maxTokens: 1400,
        systemPrompt: SYSTEM,
        userPrompt: `Write a short revision lesson for ${this.examLabel(exam)} ${subject}, topic: "${topic}".
Aim it at a student revising for the exam. Plain text only (no markdown); for maths write powers as x^2 and roots as sqrt().
JSON:
{"summary":"clear explanation, max 130 words","keyPoints":["5-7 short facts/formulas the exam tests"],"workedExample":{"question":"an exam-style question","solution":"step-by-step solution, max 90 words"},"commonMistakes":["3-4 mistakes students make"],"examTips":["2-3 tips for answering questions on this topic"]}`,
      });
      const p = parseJson(raw);
      const list = (v: unknown, n: number, max: number) =>
        (Array.isArray(v) ? v : []).map((x) => clean(x, max)).filter(Boolean).slice(0, n);
      const lesson: LessonContent = {
        summary: clean(p?.summary, 1200),
        keyPoints: list(p?.keyPoints, 8, 240),
        workedExample:
          p?.workedExample?.question && p?.workedExample?.solution
            ? { question: clean(p.workedExample.question, 500), solution: clean(p.workedExample.solution, 900) }
            : null,
        commonMistakes: list(p?.commonMistakes, 5, 240),
        examTips: list(p?.examTips, 4, 240),
      };
      if (lesson.summary.length < 40 || lesson.keyPoints.length < 2) {
        throw new Error('AI lesson failed validation');
      }
      await this.prisma.topicContent.create({
        data: { examCode: exam, subject, topic, kind: 'LESSON', difficulty: 'MEDIUM', contentJson: lesson as any },
      });
      return lesson;
    });
  }

  // ---------------------------------------------------------------- question pools

  async poolRows(exam: string, subject: string, topics?: string[], difficulty?: string): Promise<PoolRow[]> {
    const rows = await this.prisma.topicContent.findMany({
      where: {
        examCode: exam,
        subject,
        kind: 'QUESTIONS',
        ...(topics ? { topic: { in: topics } } : {}),
        ...(difficulty ? { difficulty } : {}),
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, subject: true, topic: true, difficulty: true, contentJson: true },
    });
    return rows.map((r) => ({
      id: r.id,
      subject: r.subject,
      topic: r.topic,
      difficulty: r.difficulty,
      questions: Array.isArray((r.contentJson as any)?.questions) ? ((r.contentJson as any).questions as PoolQuestion[]) : [],
    }));
  }

  /** Generate one batch for a single topic into the shared pool. Returns how many were added. */
  async generateTopicBatch(exam: string, subject: string, topic: string, difficulty: Difficulty): Promise<number> {
    return this.once(`q|${exam}|${subject}|${topic}|${difficulty}`, async () => {
      const existing = await this.poolRows(exam, subject, [topic]);
      const seen = new Set(existing.flatMap((r) => r.questions.map((q) => MasteryService.fingerprint(q.prompt))));
      const sameLevel = existing.filter((r) => r.difficulty === difficulty).reduce((n, r) => n + r.questions.length, 0);
      if (sameLevel >= POOL_CAP) return 0;
      const avoid = existing
        .flatMap((r) => r.questions.map((q) => q.prompt.slice(0, 70)))
        .slice(-15)
        .map((p) => `- ${p}`)
        .join('\n');
      const raw = await this.openai.chatCompletion({
        taskType: 'QUIZ',
        temperature: 0.7,
        maxTokens: 2600,
        systemPrompt: SYSTEM,
        userPrompt: `Write ${BATCH} multiple-choice questions for ${this.examLabel(exam)} ${subject}, topic: "${topic}".
${LEVEL_GUIDE[difficulty]}
RULES
- Match the real exam's style and the syllabus level. Exactly 4 options, one correct, distractors plausible.
- No "all/none of the above". Plain text; powers as x^2, roots as sqrt().
- "answer" is the 0-based index of the correct option. "explanation": why it is correct / the working, max 40 words.
${avoid ? `- Do NOT repeat these existing questions:\n${avoid}\n` : ''}JSON: {"questions":[{"q":"...","options":["A","B","C","D"],"answer":0,"explanation":"..."}]}`,
      });
      const valid = validateQuestions(parseJson(raw)?.questions, seen).map(({ t: _t, ...q }) => q);
      if (!valid.length) throw new Error('AI questions failed validation');
      await this.prisma.topicContent.create({
        data: { examCode: exam, subject, topic, kind: 'QUESTIONS', difficulty, contentJson: { questions: valid } as any },
      });
      return valid.length;
    });
  }

  /**
   * One AI call that writes questions for several topics at once (used to fill a mock exam when
   * many topics have no pool yet). Stores each topic's questions in its own pool row.
   */
  async generateMixedBatch(exam: string, subject: string, wants: { topic: string; count: number }[]): Promise<number> {
    if (!wants.length) return 0;
    const existing = await this.poolRows(exam, subject, wants.map((w) => w.topic));
    const seen = new Set(existing.flatMap((r) => r.questions.map((q) => MasteryService.fingerprint(q.prompt))));
    const list = wants.map((w, i) => `${i + 1}. ${w.topic} (${w.count})`).join('\n');
    const total = wants.reduce((n, w) => n + w.count, 0);
    // Show the AI what already exists so it writes NEW questions instead of near-copies.
    const avoid = existing
      .flatMap((r) => r.questions.map((q) => String(q.prompt || '').replace(/\s+/g, ' ').slice(0, 70)))
      .slice(-60);
    const raw = await this.openai.chatCompletion({
      taskType: 'QUIZ',
      temperature: 0.7,
      maxTokens: Math.min(4000, 220 * total + 300),
      systemPrompt: SYSTEM,
      userPrompt: `Write ${total} multiple-choice questions for a ${this.examLabel(exam)} ${subject} mock exam, typical exam standard, across these topics (number of questions in brackets):
${list}
RULES
- Match the real exam's style. Exactly 4 options, one correct, distractors plausible. No "all/none of the above".
- Plain text; powers as x^2, roots as sqrt(). "answer" = 0-based index of the correct option.
- "t" = the topic number from the list. "explanation": why it is correct / the working, max 35 words.
JSON: {"questions":[{"t":1,"q":"...","options":["A","B","C","D"],"answer":0,"explanation":"..."}]}${
        avoid.length ? `\nDo NOT repeat or lightly reword any of these existing questions (test different facts, numbers and angles):\n- ${avoid.join('\n- ')}` : ''
      }`,
    });
    const valid = validateQuestions(parseJson(raw)?.questions, seen);
    const byTopic = new Map<string, PoolQuestion[]>();
    for (const { t, ...q } of valid) {
      const w = wants[(t ?? 0) - 1];
      if (!w) continue;
      const arr = byTopic.get(w.topic) || [];
      arr.push(q);
      byTopic.set(w.topic, arr);
    }
    let added = 0;
    for (const [topic, questions] of byTopic) {
      await this.prisma.topicContent.create({
        data: { examCode: exam, subject, topic, kind: 'QUESTIONS', difficulty: 'MEDIUM', contentJson: { questions } as any },
      });
      added += questions.length;
    }
    if (!added) throw new Error('AI mock questions failed validation');
    return added;
  }

  // ---------------------------------------------------------------- university courses

  /**
   * AI topic list for a subject of a school exam that isn't in our built-in syllabus
   * (e.g. WAEC Further Mathematics, Civic Education). Generated once and shared. Null if not a real subject.
   */
  async generateExamSubjectTopics(examLabel: string, subject: string): Promise<{ topic: string; weight: number }[] | null> {
    return this.once(`examsubject|${examLabel}|${subject.toLowerCase()}`, async () => {
      const raw = await this.openai.chatCompletion({
        taskType: 'QUIZ',
        temperature: 0.3,
        maxTokens: 900,
        systemPrompt: SYSTEM,
        userPrompt: `A Nigerian student is preparing for ${examLabel} in this subject: "${subject}".
If this is not a real ${examLabel} subject (or any real school subject), reply {"valid":false}.
Otherwise list the 12-25 main syllabus topics for ${examLabel} ${subject}, in teaching order. "weight" = exam importance 1-3. Topic names max 8 words.
JSON: {"valid":true,"topics":[{"topic":"...","weight":2}]}`,
      });
      const p = parseJson(raw);
      if (p?.valid === false) return null;
      const seen = new Set<string>();
      const topics: { topic: string; weight: number }[] = [];
      for (const t of Array.isArray(p?.topics) ? p.topics : []) {
        const topic = clean(t?.topic, 90).replace(/^\d+[.)]\s*/, '');
        if (topic.length < 3 || seen.has(topic.toLowerCase())) continue;
        seen.add(topic.toLowerCase());
        const w = Math.round(Number(t?.weight));
        topics.push({ topic, weight: w >= 1 && w <= 3 ? w : 2 });
      }
      return topics.length >= 5 ? topics.slice(0, 25) : null;
    });
  }

  /** AI topic list for a university course. Returns null when the course doesn't look real. */
  async generateCourseTopics(course: string): Promise<{ topic: string; weight: number }[] | null> {
    return this.once(`course|${course}`, async () => {
      const raw = await this.openai.chatCompletion({
        taskType: 'QUIZ',
        temperature: 0.3,
        maxTokens: 900,
        systemPrompt: SYSTEM,
        userPrompt: `A student is preparing for the exam of this course at a Nigerian university or polytechnic: "${course}".
If this is not a real academic course, reply {"valid":false}.
Otherwise list the 12-20 main topics as taught in Nigerian institutions, in teaching order. "weight" = exam importance 1-3. Topic names max 8 words.
JSON: {"valid":true,"topics":[{"topic":"...","weight":2}]}`,
      });
      const p = parseJson(raw);
      if (p?.valid === false) return null;
      const seen = new Set<string>();
      const topics: { topic: string; weight: number }[] = [];
      for (const t of Array.isArray(p?.topics) ? p.topics : []) {
        const topic = clean(t?.topic, 90).replace(/^\d+[.)]\s*/, '');
        if (topic.length < 3 || seen.has(topic.toLowerCase())) continue;
        seen.add(topic.toLowerCase());
        const w = Math.round(Number(t?.weight));
        topics.push({ topic, weight: w >= 1 && w <= 3 ? w : 2 });
      }
      if (topics.length < 5) throw new Error('AI course topics failed validation');
      return topics.slice(0, 25);
    });
  }
}
