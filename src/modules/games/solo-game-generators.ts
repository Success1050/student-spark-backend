import type {
  BattleQuestion,
  ConceptScrambleRound,
  OrderItRound,
  SpeedMathQuestion,
  TrueFalseStatement,
} from './dto/games.dto.js';

/**
 * Pure helpers for the solo Arcade games: note context building, AI-output parsing /
 * validation and the procedural Speed Math generator (topic + difficulty aware).
 */

export type GameDifficulty = 'EASY' | 'MEDIUM' | 'HARD';

export const SPEED_MATH_TOPICS = [
  'ARITHMETIC',
  'PERCENTAGES',
  'FRACTIONS',
  'ALGEBRA',
  'POWERS_ROOTS',
  'GEOMETRY',
] as const;
export type SpeedMathTopic = (typeof SPEED_MATH_TOPICS)[number] | 'NOTE';

const TOPIC_LABEL: Record<(typeof SPEED_MATH_TOPICS)[number], string> = {
  ARITHMETIC: 'Mental Arithmetic',
  PERCENTAGES: 'Percentages',
  FRACTIONS: 'Fractions & Ratios',
  ALGEBRA: 'Algebra',
  POWERS_ROOTS: 'Powers & Roots',
  GEOMETRY: 'Geometry & Formulas',
};

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeDifficulty(value: unknown): GameDifficulty {
  const v = String(value || '').toUpperCase();
  return v === 'EASY' || v === 'HARD' ? v : 'MEDIUM';
}

export function shuffle<T>(array: T[]): T[] {
  const copy = [...array];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** Note text for prompts: summary + topic explanations (Markdown symbols stripped). */
export function buildNoteContext(
  note: { title: string; summary: string | null; listsOfTopic: unknown },
  maxChars = 7000,
): string {
  const topics = Array.isArray(note.listsOfTopic)
    ? (note.listsOfTopic as any[])
        .filter((t) => t?.topic)
        .map((t) => `- ${t.topic}: ${t.explanation || ''}`)
        .join('\n')
    : '';
  const raw = `TITLE: ${note.title}\n\nSUMMARY:\n${note.summary || ''}\n\nKEY TOPICS:\n${topics}`;
  return raw
    .replace(/[*_`#>]+/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .slice(0, maxChars);
}

/** Extracts the first JSON object/array from an AI reply (tolerates code fences / prose). */
export function parseAiJson(raw: string): any {
  const cleaned = String(raw || '').replace(/```(json)?/gi, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.search(/[[{]/);
    const end = Math.max(cleaned.lastIndexOf('}'), cleaned.lastIndexOf(']'));
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('AI reply was not valid JSON');
  }
}

const normalizeWords = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 3);

export type MemoryPair = { prompt: string; match: string; kind: 'TERM' | 'QUESTION' | 'FORMULA' };

/**
 * Keeps only pairs that make sense to a player: distinct prompts, the answer doesn't just
 * repeat the prompt, and no answer could equally match two prompts.
 */
export function validateMemoryPairs(rawPairs: any[]): MemoryPair[] {
  const out: MemoryPair[] = [];
  const seenPrompts = new Set<string>();
  const seenMatches = new Set<string>();
  for (const p of rawPairs || []) {
    const prompt = String(p?.prompt ?? p?.term ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const match = String(p?.match ?? p?.definition ?? '').replace(/\s+/g, ' ').trim().slice(0, 110);
    if (prompt.length < 2 || match.length < 2) continue;
    const pk = prompt.toLowerCase();
    const mk = match.toLowerCase();
    if (seenPrompts.has(pk) || seenMatches.has(mk)) continue;
    // Answer must not simply contain the prompt (too easy / meaningless).
    const promptWords = normalizeWords(prompt);
    const matchWords = new Set(normalizeWords(match));
    if (promptWords.length > 0 && promptWords.every((w) => matchWords.has(w))) continue;
    const kindRaw = String(p?.kind || '').toUpperCase();
    const kind: MemoryPair['kind'] =
      kindRaw === 'QUESTION' || kindRaw === 'FORMULA' ? kindRaw : 'TERM';
    seenPrompts.add(pk);
    seenMatches.add(mk);
    out.push({ prompt, match, kind });
  }
  return out;
}

export const MEMORY_CARD_LABELS: Record<MemoryPair['kind'], { prompt: string; match: string }> = {
  TERM: { prompt: 'Term', match: 'Meaning' },
  QUESTION: { prompt: 'Question', match: 'Answer' },
  FORMULA: { prompt: 'Formula', match: 'What it gives' },
};

// ---------------------------------------------------------------- Speed Math

const rnd = (min: number, max: number) => Math.floor(Math.random() * (max - min + 1)) + min;
const pick = <T>(arr: readonly T[]): T => arr[Math.floor(Math.random() * arr.length)];

function formatNumber(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 100) / 100);
}

/** Builds 4 options with plausible, distinct distractors. */
function buildOptions(answer: number | string, distractors: Array<number | string>) {
  const ans = typeof answer === 'number' ? formatNumber(answer) : answer;
  const set = new Set<string>();
  for (const d of distractors) {
    const v = typeof d === 'number' ? formatNumber(d) : d;
    if (v !== ans && !set.has(v)) set.add(v);
    if (set.size === 3) break;
  }
  let bump = 1;
  while (set.size < 3 && typeof answer === 'number') {
    const v = formatNumber(answer + bump * (bump % 2 === 0 ? -1 : 1) * Math.max(1, Math.round(Math.abs(answer) * 0.1)));
    if (v !== ans) set.add(v);
    bump++;
  }
  const options = shuffle([ans, ...Array.from(set)]);
  return { options, correctIndex: options.indexOf(ans) };
}

type MathGen = (d: GameDifficulty) => { question: string; answer: number | string; distractors: Array<number | string> };

const SCALE = { EASY: 0, MEDIUM: 1, HARD: 2 } as const;

const GENERATORS: Record<(typeof SPEED_MATH_TOPICS)[number], MathGen[]> = {
  ARITHMETIC: [
    (d) => {
      const a = [rnd(3, 12), rnd(6, 19), rnd(12, 35)][SCALE[d]];
      const b = [rnd(2, 9), rnd(3, 12), rnd(7, 19)][SCALE[d]];
      const ans = a * b;
      return { question: `${a} × ${b} = ?`, answer: ans, distractors: [ans + a, ans - b, ans + 10, ans - 10] };
    },
    (d) => {
      const a = [rnd(10, 60), rnd(40, 250), rnd(150, 999)][SCALE[d]];
      const b = [rnd(5, 40), rnd(25, 180), rnd(100, 750)][SCALE[d]];
      const plus = Math.random() > 0.5;
      const ans = plus ? a + b : a - b;
      return { question: `${a} ${plus ? '+' : '−'} ${b} = ?`, answer: ans, distractors: [ans + 10, ans - 10, ans + 1, ans - 9] };
    },
    (d) => {
      const b = [rnd(2, 9), rnd(3, 12), rnd(6, 19)][SCALE[d]];
      const ans = [rnd(2, 10), rnd(4, 15), rnd(8, 30)][SCALE[d]];
      return { question: `${b * ans} ÷ ${b} = ?`, answer: ans, distractors: [ans + 1, ans - 1, ans + b, ans * 2] };
    },
  ],
  PERCENTAGES: [
    (d) => {
      const pct = pick([[10, 20, 25, 50], [5, 15, 30, 40, 60, 75], [12, 35, 45, 65, 85, 120]][SCALE[d]]);
      const base = pick([[40, 60, 80, 100, 200], [120, 160, 240, 300, 420], [180, 360, 480, 750, 960]][SCALE[d]]);
      const ans = (pct * base) / 100;
      return { question: `${pct}% of ${base} = ?`, answer: ans, distractors: [ans + base / 10, ans - base / 20, ans * 2, ans + 5] };
    },
    (d) => {
      const price = pick([[100, 200, 500], [400, 800, 1200, 2500], [1500, 3200, 4800, 6400]][SCALE[d]]);
      const off = pick([[10, 20, 50], [15, 25, 30], [12, 35, 45]][SCALE[d]]);
      const ans = price - (price * off) / 100;
      return {
        question: `₦${price} with ${off}% off = ₦?`,
        answer: ans,
        distractors: [(price * off) / 100, price - off, ans + price / 10, ans - price / 20],
      };
    },
    (d) => {
      const whole = pick([[20, 50, 100], [40, 80, 120, 250], [60, 150, 240, 400]][SCALE[d]]);
      const part = (whole * pick([10, 20, 25, 40, 50, 75])) / 100;
      const ans = (part / whole) * 100;
      return { question: `${part} is what % of ${whole}?`, answer: `${formatNumber(ans)}%`, distractors: [`${formatNumber(ans + 5)}%`, `${formatNumber(ans - 5)}%`, `${formatNumber(ans * 2)}%`, `${formatNumber(ans / 2)}%`] };
    },
  ],
  FRACTIONS: [
    (d) => {
      const den = pick([[2, 4], [3, 4, 5, 6], [6, 7, 8, 9, 12]][SCALE[d]]);
      const num = rnd(1, den - 1);
      const base = den * [rnd(2, 10), rnd(4, 20), rnd(8, 40)][SCALE[d]];
      const ans = (num * base) / den;
      return { question: `${num}/${den} of ${base} = ?`, answer: ans, distractors: [ans + num, ans - num, base / den, ans + den] };
    },
    (d) => {
      const den = pick([[2, 4, 10], [3, 4, 5, 6], [7, 8, 9, 12]][SCALE[d]]);
      const a = rnd(1, den - 1);
      const b = rnd(1, den - 1);
      const sum = a + b;
      const g = gcd(sum, den);
      const ans = sum % den === 0 ? String(sum / den) : `${sum / g}/${den / g}`;
      return {
        question: `${a}/${den} + ${b}/${den} = ?`,
        answer: ans,
        distractors: [`${sum}/${den * 2}`, `${a + b + 1}/${den}`, `${Math.max(1, sum - 1)}/${den}`, `${sum}/${den + 1}`],
      };
    },
    (d) => {
      const r1 = rnd(1, [3, 5, 7][SCALE[d]]);
      const r2 = rnd(1, [3, 5, 7][SCALE[d]]);
      const total = (r1 + r2) * [rnd(2, 6), rnd(3, 12), rnd(5, 20)][SCALE[d]];
      const ans = (total * r1) / (r1 + r2);
      return {
        question: `Share ${total} in ratio ${r1}:${r2}. First share = ?`,
        answer: ans,
        distractors: [(total * r2) / (r1 + r2), total / 2, ans + r1, ans - r2],
      };
    },
  ],
  ALGEBRA: [
    (d) => {
      const x = [rnd(1, 9), rnd(2, 15), rnd(-12, 20)][SCALE[d]] || 3;
      const a = [rnd(2, 5), rnd(2, 9), rnd(3, 13)][SCALE[d]];
      const b = [rnd(1, 10), rnd(1, 25), rnd(-30, 40)][SCALE[d]];
      const c = a * x + b;
      return {
        question: `${a}x ${b >= 0 ? '+' : '−'} ${Math.abs(b)} = ${c}, x = ?`,
        answer: x,
        distractors: [x + 1, x - 1, -x, x + 2],
      };
    },
    (d) => {
      const x = [rnd(1, 6), rnd(2, 9), rnd(-6, 12)][SCALE[d]] || 2;
      const a = rnd(2, 5);
      const b = rnd(1, 9);
      const ans = a * x * x + b;
      return { question: `If x = ${x}, ${a}x² + ${b} = ?`, answer: ans, distractors: [a * x + b, ans + a, (a * x) ** 2 + b, ans - b] };
    },
    (d) => {
      const m = [rnd(1, 5), rnd(-6, 9), rnd(-12, 15)][SCALE[d]] || 2;
      const c = rnd(-10, 10);
      return {
        question: `Slope of y = ${m}x ${c >= 0 ? '+' : '−'} ${Math.abs(c)} is ?`,
        answer: m,
        distractors: [c, -m, m + 1, m * 2],
      };
    },
  ],
  POWERS_ROOTS: [
    (d) => {
      const base = [rnd(2, 5), rnd(2, 9), rnd(3, 12)][SCALE[d]];
      const exp = [2, rnd(2, 3), rnd(2, 4)][SCALE[d]];
      const ans = base ** exp;
      return { question: `${base}${superscript(exp)} = ?`, answer: ans, distractors: [base * exp, base ** (exp + 1), ans - base, ans + base] };
    },
    (d) => {
      const r = [rnd(2, 10), rnd(6, 16), rnd(12, 30)][SCALE[d]];
      return { question: `√${r * r} = ?`, answer: r, distractors: [r + 1, r - 1, r * 2, r + 2] };
    },
    (d) => {
      const r = [rnd(2, 4), rnd(2, 6), rnd(3, 10)][SCALE[d]];
      return { question: `∛${r ** 3} = ?`, answer: r, distractors: [r + 1, r - 1, r * r, r * 3] };
    },
  ],
  GEOMETRY: [
    (d) => {
      const l = [rnd(2, 10), rnd(5, 20), rnd(12, 40)][SCALE[d]];
      const w = [rnd(2, 10), rnd(3, 15), rnd(8, 30)][SCALE[d]];
      return { question: `Area of rectangle ${l} × ${w} = ?`, answer: l * w, distractors: [2 * (l + w), l * w + l, l + w, l * w - w] };
    },
    (d) => {
      const l = [rnd(2, 10), rnd(5, 20), rnd(12, 40)][SCALE[d]];
      const w = [rnd(2, 10), rnd(3, 15), rnd(8, 30)][SCALE[d]];
      return { question: `Perimeter of rectangle ${l} × ${w} = ?`, answer: 2 * (l + w), distractors: [l * w, l + w, 2 * l + w, 2 * (l + w) + 2] };
    },
    (d) => {
      const b = [rnd(2, 10), rnd(4, 20), rnd(10, 36)][SCALE[d]] * 2;
      const h = [rnd(2, 10), rnd(3, 16), rnd(8, 30)][SCALE[d]];
      return { question: `Triangle area: base ${b}, height ${h} = ?`, answer: (b * h) / 2, distractors: [b * h, (b * h) / 2 + h, b + h, (b * h) / 4] };
    },
    (d) => {
      const angleA = [rnd(30, 70), rnd(25, 90), rnd(17, 110)][SCALE[d]];
      const angleB = rnd(20, 160 - angleA);
      const ans = 180 - angleA - angleB;
      return { question: `Triangle angles ${angleA}° and ${angleB}°. Third = ?`, answer: `${ans}°`, distractors: [`${ans + 10}°`, `${ans - 10}°`, `${360 - angleA - angleB}°`, `${ans + 5}°`] };
    },
  ],
};

function gcd(a: number, b: number): number {
  return b === 0 ? Math.abs(a) : gcd(b, a % b);
}

function superscript(n: number): string {
  const map: Record<string, string> = { '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹' };
  return String(n).split('').map((c) => map[c] || c).join('');
}

/** Procedural questions for the selected topics, evenly mixed, no duplicate questions. */
export function generateSpeedMathQuestions(
  topics: Array<(typeof SPEED_MATH_TOPICS)[number]>,
  difficulty: GameDifficulty,
  count: number,
): SpeedMathQuestion[] {
  const chosen = topics.length > 0 ? topics : [...SPEED_MATH_TOPICS];
  const questions: SpeedMathQuestion[] = [];
  const seen = new Set<string>();
  let guard = 0;
  while (questions.length < count && guard < count * 20) {
    guard++;
    const topic = chosen[questions.length % chosen.length];
    const gen = pick(GENERATORS[topic]);
    const q = gen(difficulty);
    if (seen.has(q.question)) continue;
    seen.add(q.question);
    const { options, correctIndex } = buildOptions(q.answer, q.distractors);
    if (correctIndex < 0 || options.length < 4) continue;
    questions.push({
      id: `math-${questions.length + 1}-${Date.now() % 100000}`,
      question: q.question,
      options,
      correctIndex,
      category: TOPIC_LABEL[topic],
    });
  }
  return shuffle(questions);
}

/** Validates AI-made multiple-choice items (e.g. formula questions from a note). */
export function validateMcqItems(items: any[], category: string): SpeedMathQuestion[] {
  const out: SpeedMathQuestion[] = [];
  for (const item of items || []) {
    const question = String(item?.question || '').trim().slice(0, 140);
    const options = Array.isArray(item?.options)
      ? item.options.map((o: any) => String(o).trim().slice(0, 40)).filter(Boolean)
      : [];
    const correctIndex = Number(item?.correctIndex);
    if (!question || options.length !== 4 || new Set(options).size !== 4) continue;
    if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) continue;
    // Re-shuffle so the answer isn't always in the AI's favourite slot.
    const answer = options[correctIndex];
    const shuffled = shuffle(options as string[]);
    out.push({
      id: `note-math-${out.length + 1}-${Date.now() % 100000}`,
      question,
      options: shuffled,
      correctIndex: shuffled.indexOf(answer),
      category: String(item?.category || category).slice(0, 30),
    });
  }
  return out;
}

/**
 * Validates AI "guess the concept" rounds: one A-Z word, a question-style clue and up to 3
 * hints, none of which may contain the word itself.
 */
export function validateScrambleRounds(
  items: any[],
  category: string,
  idPrefix = 'ai-scramble',
): ConceptScrambleRound[] {
  const seen = new Set<string>();
  const out: ConceptScrambleRound[] = [];
  for (const item of items || []) {
    const word = String(item?.word || '').toUpperCase().replace(/[^A-Z]/g, '');
    const leaks = (text: string) => text.toUpperCase().replace(/[^A-Z]/g, '').includes(word);
    const clue = String(item?.clue || item?.hint || '').trim().slice(0, 160);
    const hints = (Array.isArray(item?.hints) ? item.hints : [])
      .map((h: any) => String(h).trim().slice(0, 140))
      .filter((h: string) => h && !leaks(h))
      .slice(0, 3);
    if (word.length < 4 || word.length > 14 || seen.has(word) || !clue || leaks(clue)) continue;
    seen.add(word);
    out.push({
      id: `${idPrefix}-${out.length + 1}`,
      word,
      category: String(item?.category || category).slice(0, 30),
      hint: clue,
      clue,
      hints,
      difficulty: word.length > 9 ? 'HARD' : word.length > 6 ? 'MEDIUM' : 'EASY',
      maxMistakes: 6,
    });
  }
  return out;
}

/** Validates AI multiple-choice battle questions (4 distinct options, answer re-shuffled). */
export function validateBattleItems(items: any[], category: string, idPrefix = 'battle-ai'): BattleQuestion[] {
  const out: BattleQuestion[] = [];
  const seen = new Set<string>();
  for (const item of items || []) {
    const question = String(item?.question || '').trim().slice(0, 220);
    const options = Array.isArray(item?.options)
      ? item.options.map((o: any) => String(o).trim().slice(0, 90)).filter(Boolean)
      : [];
    const correctIndex = Number(item?.correctIndex);
    if (!question || seen.has(question.toLowerCase())) continue;
    if (options.length !== 4 || new Set(options.map((o: string) => o.toLowerCase())).size !== 4) continue;
    if (!Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex > 3) continue;
    seen.add(question.toLowerCase());
    const answer = options[correctIndex];
    const shuffled = shuffle(options as string[]);
    out.push({
      id: `${idPrefix}-${out.length + 1}-${Date.now() % 100000}`,
      question,
      options: shuffled,
      correctIndex: shuffled.indexOf(answer),
      explanation: String(item?.explanation || '').trim().slice(0, 220),
      category: String(item?.category || category).slice(0, 40),
    });
  }
  return out;
}

/** Order It rounds: a short instruction and 3-6 distinct steps/events in the CORRECT order. */
export function validateOrderRounds(items: any[], category: string, idPrefix = 'order'): OrderItRound[] {
  const out: OrderItRound[] = [];
  const seen = new Set<string>();
  for (const item of items || []) {
    const title = String(item?.title || item?.prompt || '').trim().slice(0, 140);
    const steps: string[] = (Array.isArray(item?.items) ? item.items : Array.isArray(item?.steps) ? item.steps : [])
      .map((x: any) => String(x).replace(/^\s*\d+[.)]\s*/, '').trim().slice(0, 80))
      .filter(Boolean);
    if (!title || steps.length < 3 || steps.length > 6) continue;
    if (new Set(steps.map((x) => x.toLowerCase())).size !== steps.length) continue;
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `${idPrefix}-${out.length + 1}-${Date.now() % 100000}`,
      title,
      items: steps,
      category: String(item?.category || category).slice(0, 40),
      explanation: String(item?.explanation || '').trim().slice(0, 220) || undefined,
    });
  }
  return out;
}

/** True/False statements: short, unambiguous, with a boolean answer. */
export function validateTrueFalse(items: any[], category: string, idPrefix = 'tf'): TrueFalseStatement[] {
  const out: TrueFalseStatement[] = [];
  const seen = new Set<string>();
  for (const item of items || []) {
    const statement = String(item?.statement || item?.text || '').trim().slice(0, 200);
    const raw = item?.isTrue ?? item?.answer ?? item?.true;
    const isTrue = typeof raw === 'boolean' ? raw : /^(true|t|yes)$/i.test(String(raw)) ? true : /^(false|f|no)$/i.test(String(raw)) ? false : null;
    if (!statement || isTrue === null || statement.length < 8) continue;
    const key = statement.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `${idPrefix}-${out.length + 1}-${Date.now() % 100000}`,
      statement,
      isTrue,
      explanation: String(item?.explanation || '').trim().slice(0, 200) || undefined,
      category: String(item?.category || category).slice(0, 40),
    });
  }
  return out;
}
