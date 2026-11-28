export type GameModeType =
  | 'MEMORY_MATCH'
  | 'CONCEPT_SCRAMBLE'
  | 'SPEED_MATH'
  | 'QUIZ_BATTLE_1V1'
  | 'SCHOLAR_LADDER';

export class GenerateSoloGameDto {
  mode: 'MEMORY_MATCH' | 'CONCEPT_SCRAMBLE' | 'SPEED_MATH' | 'QUIZ' | 'ORDER_IT' | 'TRUE_FALSE';
  noteId?: string;
  courseCode?: string;
  difficulty?: 'EASY' | 'MEDIUM' | 'HARD';
  /** Memory Match: number of pairs (4-8). */
  pairCount?: number;
  /** Concept Scramble: number of rounds (3-10). */
  rounds?: number;
  /** Speed Math: number of questions (10-40). */
  questionCount?: number;
  /** Whole game (Memory Match / Speed Math) or per round (Concept Scramble), in seconds. */
  timeLimitSeconds?: number;
  /** Speed Math topics: ARITHMETIC, PERCENTAGES, FRACTIONS, ALGEBRA, POWERS_ROOTS, GEOMETRY, NOTE. */
  topics?: string[];
  /** Area of concentration for general (no-note) games, e.g. "Organic chemistry" (max 80 chars). */
  focus?: string;
}

export class SubmitSoloScoreDto {
  mode: 'MEMORY_MATCH' | 'CONCEPT_SCRAMBLE' | 'SPEED_MATH' | 'QUIZ' | 'ORDER_IT' | 'TRUE_FALSE';
  score: number;
  accuracy: number;
  timeSpentSeconds: number;
  noteId?: string;
  details?: Record<string, any>;
}

export interface MemoryMatchCard {
  id: string;
  pairId: string;
  type: 'TERM' | 'DEFINITION';
  content: string;
  /** Small caption shown on the card, e.g. "Question" / "Answer". */
  label?: string;
}

export interface ConceptScrambleRound {
  id: string;
  word: string;
  category: string;
  hint: string;
  /** Main question-style clue shown for the round. */
  clue?: string;
  /** Up to 3 extra question-based hints (never letters). */
  hints?: string[];
  difficulty: 'EASY' | 'MEDIUM' | 'HARD';
  maxMistakes: number;
}

export interface SpeedMathQuestion {
  id: string;
  question: string;
  options: string[];
  correctIndex: number;
  category: string;
}

/** Order It: put the items in the right sequence. `items` is stored in the CORRECT order. */
export interface OrderItRound {
  id: string;
  /** e.g. "Put the stages of mitosis in order" */
  title: string;
  items: string[];
  category: string;
  explanation?: string;
}

/** True or False Blitz statement. */
export interface TrueFalseStatement {
  id: string;
  statement: string;
  isTrue: boolean;
  explanation?: string;
  category?: string;
}

export interface BattleQuestion {
  id: string;
  question: string;
  options: string[];
  correctIndex: number;
  explanation?: string;
  category?: string;
}

export class CreateBattleDto {
  noteId?: string;
  category?: string;
  targetOpponentUserId?: string;
}

export class JoinBattleDto {
  inviteCode: string;
}

export class InviteBattleFriendDto {
  friendUserId: string;
  inviteCode: string;
  noteTitle?: string;
}

export interface ScholarLadderTier {
  level: number;
  title: string;
  minXp: number;
  maxXp: number;
  badge: string;
  perk: string;
  isUnlocked: boolean;
  isCurrent: boolean;
}
