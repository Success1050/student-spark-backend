/**
 * Shared quiz helpers for note quizzes: question normalisation, answer checking, grading and the
 * public quiz row shape. Pure functions (no Nest imports) so quizzes.service can use them too.
 */

export type NoteQuizQuestionType = 'MCQ' | 'TRUE_FALSE' | 'FILL';

export interface NoteQuizQuestion {
  question_number: number;
  question: string;
  options: string[];
  correct_answer: string;
  explanation: string;
  topic: string;
  difficulty: 'easy' | 'medium' | 'hard';
  marks: number;
  /** Missing = MCQ (older quizzes). */
  type?: NoteQuizQuestionType;
  /** FILL only: every accepted answer (case/space-insensitive). */
  accepted_answers?: string[];
}

/** Saved inside the quiz's questions Json (extra top-level key: old apps ignore it). */
export interface NoteQuizAttempt {
  answers?: (string | null)[];
  results?: boolean[];
  submittedAt?: string;
  timeSpentSeconds?: number | null;
  /** Timed exams: when the server started the clock. */
  startedAt?: string;
  late?: boolean;
}

export interface NoteQuizPayload {
  quiz_metadata?: Record<string, any>;
  questions?: NoteQuizQuestion[];
  study_tips?: string[];
  attempt?: NoteQuizAttempt;
  [k: string]: unknown;
}

/** Lower-case, collapse spaces, drop surrounding punctuation. */
export function normalizeAnswer(v: unknown): string {
  return String(v ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s"'`.,;:!?()[\]]+|[\s"'`.,;:!?()[\]]+$/g, '');
}

export function questionType(q: Partial<NoteQuizQuestion>): NoteQuizQuestionType {
  const t = String(q?.type || '').toUpperCase();
  return t === 'TRUE_FALSE' || t === 'FILL' ? t : 'MCQ';
}

export function isAnswerCorrect(q: NoteQuizQuestion, answer: unknown): boolean {
  if (answer === null || answer === undefined || String(answer).trim() === '') return false;
  const type = questionType(q);
  if (type === 'FILL') {
    const accepted = [q.correct_answer, ...(Array.isArray(q.accepted_answers) ? q.accepted_answers : [])]
      .map(normalizeAnswer)
      .filter(Boolean);
    return accepted.includes(normalizeAnswer(answer));
  }
  if (type === 'TRUE_FALSE') return normalizeAnswer(answer) === normalizeAnswer(q.correct_answer);
  // MCQ: exact option text (what the app has always sent); tolerate spacing/case.
  return String(answer) === String(q.correct_answer) || normalizeAnswer(answer) === normalizeAnswer(q.correct_answer);
}

export function gradeQuiz(questions: NoteQuizQuestion[], answers: (string | null)[]) {
  let correctCount = 0;
  let totalMarks = 0;
  let totalPossibleMarks = 0;
  const results = questions.map((q, i) => {
    const marks = Number(q.marks) || 1;
    totalPossibleMarks += marks;
    const ok = isAnswerCorrect(q, answers[i]);
    if (ok) {
      correctCount += 1;
      totalMarks += marks;
    }
    return ok;
  });
  const percentage = totalPossibleMarks > 0 ? Math.round((totalMarks / totalPossibleMarks) * 100) : 0;
  return { results, correctCount, totalMarks, totalPossibleMarks, percentage };
}

/**
 * Validate / repair AI-generated questions so every question has a type, options, a correct
 * answer that matches an option, an explanation and a topic. Invalid questions are dropped.
 */
export function sanitizeQuestions(raw: unknown, fallbackTopic: string): NoteQuizQuestion[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: NoteQuizQuestion[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const q = item as Record<string, any>;
    const text = String(q.question || '').trim();
    if (!text) continue;
    const type = questionType(q);
    let options: string[] = Array.isArray(q.options) ? q.options.map((o: unknown) => String(o ?? '').trim()).filter(Boolean) : [];
    let correct = String(q.correct_answer ?? '').trim();
    let accepted: string[] | undefined;

    if (type === 'TRUE_FALSE') {
      options = ['True', 'False'];
      const c = normalizeAnswer(correct);
      if (c === 'true' || c === 't' || c === 'a') correct = 'True';
      else if (c === 'false' || c === 'f' || c === 'b') correct = 'False';
      else continue;
    } else if (type === 'FILL') {
      accepted = [correct, ...(Array.isArray(q.accepted_answers) ? q.accepted_answers : [])]
        .map((a: unknown) => String(a ?? '').trim())
        .filter(Boolean);
      accepted = Array.from(new Map(accepted.map((a) => [normalizeAnswer(a), a])).values()).slice(0, 8);
      if (!accepted.length) continue;
      correct = accepted[0];
      options = [];
    } else {
      if (options.length < 2) continue;
      options = options.slice(0, 6);
      if (!options.includes(correct)) {
        // Letter answers ("B") or near matches.
        const letter = correct.match(/^\(?([A-Fa-f])\)?[.):]?$/);
        const byLetter = letter ? options[letter[1].toUpperCase().charCodeAt(0) - 65] : undefined;
        const byNorm = options.find((o) => normalizeAnswer(o) === normalizeAnswer(correct));
        const match = byLetter || byNorm;
        if (!match) continue;
        correct = match;
      }
    }

    const difficulty = ['easy', 'medium', 'hard'].includes(String(q.difficulty).toLowerCase())
      ? (String(q.difficulty).toLowerCase() as 'easy' | 'medium' | 'hard')
      : 'medium';
    const explanation = String(q.explanation || '').trim() || `The correct answer is "${correct}".`;
    const topic = String(q.topic || '').trim().slice(0, 120) || fallbackTopic || 'General';

    out.push({
      question_number: out.length + 1,
      question: text,
      options,
      correct_answer: correct,
      explanation,
      topic,
      difficulty,
      marks: Math.max(1, Math.min(10, Number(q.marks) || 1)),
      type,
      ...(accepted ? { accepted_answers: accepted } : {}),
    });
  }
  return out;
}

/** The public quiz shape used across the app (same as QuizzesService has always returned). */
export function formatQuizRow<
  T extends {
    userId: string;
    noteId: string | null;
    courseCode: string;
    questions: unknown;
    timeLimit: number;
    createdAt: Date;
  },
>(quiz: T) {
  return {
    ...quiz,
    user_id: quiz.userId,
    note_id: quiz.noteId,
    course_code: quiz.courseCode,
    quiz_data: quiz.questions,
    time_limit: quiz.timeLimit,
    created_at: quiz.createdAt.toISOString(),
  };
}

/** Extract a JSON object from an AI response (tolerates code fences / leading text). */
export function parseAiJson<T>(raw: string): T | null {
  const text = String(raw || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  try {
    return JSON.parse(text) as T;
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}
