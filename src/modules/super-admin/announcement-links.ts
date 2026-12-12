/**
 * Screens an announcement / welcome message may open when the notification is tapped.
 * Values are mobile (Expo Router) routes; the web maps them to its own pages.
 */
export const ANNOUNCEMENT_LINKS: Record<string, string> = {
  NOTIFICATIONS: '/notifications',
  HOME: '/(main)/Home',
  GAMES: '/(main)/arcade',
  TOURNAMENTS: '/tournaments',
  NOTES: '/(main)/notesQuizes',
  EXAM_TRACKS: '/exam-tracks',
  DAILY_DRILL: '/drill',
  STUDY_PLAN: '/(main)/studyPlan',
  OPPORTUNITIES: '/opportunities',
  ELIBRARY: '/(main)/elibraryTab',
  PLANS: '/Plans',
  CREDITS: '/credits',
  REFERRALS: '/referrals',
  ADMIN_PORTAL: '/(main)/adminPortalTab',
};

/** Returns a known link key, or the fallback when the value isn't one we allow. */
export function cleanAnnouncementLink(value: unknown, fallback: string): string {
  const key = String(value || '').trim().toUpperCase();
  return ANNOUNCEMENT_LINKS[key] ? key : fallback;
}
