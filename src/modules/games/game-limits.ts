/**
 * Min / max for every game's custom "how many" and "how long" settings.
 * KEEP IN SYNC with the app: student-companion-mobile-app/constants/gameLimits.ts. The server is the source of truth (it clamps everything the app sends).
 *
 * - Time per question / word / puzzle never exceeds 60s.
 * - Counts are capped so one game never asks the AI for a huge batch (token cost).
 */
export type Range = { min: number; max: number };

/** Group battles (per question / word / puzzle times). */
export const GROUP_LIMITS = {
  QUIZ: { count: { min: 5, max: 20 }, seconds: { min: 8, max: 60 } },
  SPEED_MATH: { count: { min: 5, max: 20 }, seconds: { min: 5, max: 60 } },
  SCRAMBLE: { count: { min: 3, max: 10 }, seconds: { min: 20, max: 60 } },
  ORDER_IT: { count: { min: 3, max: 8 }, seconds: { min: 20, max: 60 } },
  TRUE_FALSE: { count: { min: 10, max: 30 }, seconds: { min: 4, max: 60 } },
} as const;

/** Solo games. `seconds` is per question unless marked "whole game". */
export const SOLO_LIMITS = {
  QUIZ: { count: { min: 5, max: 20 }, seconds: { min: 8, max: 60 } },
  ORDER_IT: { count: { min: 3, max: 8 }, seconds: { min: 20, max: 60 } },
  SCRAMBLE: { count: { min: 3, max: 10 }, seconds: { min: 20, max: 60 } },
  /** whole game */
  TRUE_FALSE: { count: { min: 10, max: 30 }, seconds: { min: 30, max: 180 } },
  /** whole game; pairs are capped by the card grid */
  MEMORY: { count: { min: 4, max: 8 }, seconds: { min: 45, max: 300 } },
  /** whole game; questions are generated on the phone/server without AI */
  SPEED_MATH: { count: { min: 10, max: 40 }, seconds: { min: 30, max: 300 } },
} as const;

/** Rounds to a whole number inside the range; falls back when the value isn't a number. */
export function clampToRange(value: unknown, range: Range, fallback: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(range.max, Math.max(range.min, n));
}
