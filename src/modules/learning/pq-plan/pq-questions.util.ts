/**
 * Extracted past-question items are stored in the shared `pq_model_answers` table under a reserved
 * questionKey, so no schema change is needed and every reader (scan, PDF analyser, model answers,
 * self-marking) uses one format.
 */
export const PQ_QUESTIONS_KEY = '__questions__';

export interface StoredPqQuestion {
  /** Stable key used by model answers / self-marking, e.g. "q1", "q2b". */
  key: string;
  number: string;
  text: string;
  options?: string[];
  marks?: number;
  topic: string;
}

export interface StoredPqQuestionsDoc {
  questions: StoredPqQuestion[];
  source: 'SCAN' | 'PDF' | 'DEPARTMENTAL' | 'WEB';
  /** Web pages the questions were taken from (source: 'WEB'). */
  sources?: Array<{ url: string; title: string }>;
  extractedAt: string;
}

const MAX_QUESTIONS = 80;

/** Validates AI output into clean questions with unique keys. */
export function normalizePqQuestions(raw: unknown, fallbackTopic = 'General'): StoredPqQuestion[] {
  if (!Array.isArray(raw)) return [];
  const used = new Set<string>();
  const out: StoredPqQuestion[] = [];
  raw.forEach((item, idx) => {
    if (!item || typeof item !== 'object' || out.length >= MAX_QUESTIONS) return;
    const o = item as Record<string, unknown>;
    const text = String(o.text ?? o.question ?? '').trim();
    if (text.length < 3) return;
    const number = String(o.number ?? o.question_number ?? idx + 1).trim().slice(0, 12) || String(idx + 1);
    let key = `q${number.toLowerCase().replace(/[^a-z0-9]+/g, '')}` || `q${idx + 1}`;
    if (key === 'q') key = `q${idx + 1}`;
    while (used.has(key)) key = `${key}_${idx + 1}`;
    used.add(key);
    const options = Array.isArray(o.options)
      ? o.options.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 8)
      : undefined;
    const marksNum = Number(o.marks);
    out.push({
      key,
      number,
      text: text.slice(0, 4000),
      ...(options && options.length >= 2 ? { options } : {}),
      ...(Number.isFinite(marksNum) && marksNum > 0 ? { marks: Math.round(marksNum * 10) / 10 } : {}),
      topic: String(o.topic ?? '').trim().slice(0, 120) || fallbackTopic,
    });
  });
  return out;
}

/**
 * Best-effort split of a plain-text paper (departmental PQ bank) into numbered questions,
 * without AI. Lines like "1.", "1)", "Q1", "Question 2" start a new question.
 */
export function splitPaperText(text: string, topic: string): StoredPqQuestion[] {
  const lines = String(text || '').split(/\r?\n/);
  const parts: Array<{ number: string; text: string[] }> = [];
  const startRe = /^\s*(?:q(?:uestion)?\.?\s*)?(\d{1,2})\s*[.):-]\s*(.*)$/i;
  for (const line of lines) {
    const m = line.match(startRe);
    if (m) parts.push({ number: m[1], text: [m[2]] });
    else if (parts.length) parts[parts.length - 1].text.push(line);
    else if (line.trim()) parts.push({ number: '1', text: [line] });
  }
  const raw = parts.map((p) => ({ number: p.number, text: p.text.join('\n').trim(), topic }));
  const qs = normalizePqQuestions(raw, topic);
  if (qs.length) return qs;
  const whole = String(text || '').trim();
  return whole ? [{ key: 'q1', number: '1', text: whole.slice(0, 4000), topic }] : [];
}
