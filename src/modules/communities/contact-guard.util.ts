import { BadRequestException } from '@nestjs/common';

export interface ContactDetectionResult {
  blocked: boolean;
  reason?: 'PHONE' | 'EMAIL' | 'SOCIAL';
  message?: string;
}

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u00AD]/g;

const DIGIT_WORDS: Record<string, string> = {
  zero: '0',
  oh: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
};

const EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/i;

const OBFUSCATED_EMAIL_PROVIDER_RE =
  /\b[a-z0-9._%+-]+\s*(?:@|\[\s*at\s*\]|\(\s*at\s*\)|\bat\b)\s*(?:gmail|yahoo|outlook|hotmail|icloud|protonmail|proton|live|ymail|aol)\s*(?:\.|\[\s*dot\s*\]|\(\s*dot\s*\)|\bdot\b)\s*[a-z]{2,}\b/i;

const OBFUSCATED_EMAIL_GENERIC_RE =
  /\b[a-z0-9._%+-]+\s*(?:\[\s*at\s*\]|\(\s*at\s*\)|\bat\b)\s*[a-z0-9.-]{2,}\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\bdot\b)\s*(?:com|net|org|edu|gov|io|ng|co|uk)\b/i;

const SOCIAL_URL_RE =
  /\b(?:https?:\/\/)?(?:www\.)?(?:wa\.me|chat\.whatsapp\.com|api\.whatsapp\.com|t\.me|telegram\.me|telegram\.org|discord\.gg|discord\.com\/invite|instagram\.com|ig\.me|tiktok\.com|snapchat\.com|facebook\.com|fb\.me|fb\.com|twitter\.com|x\.com|linkedin\.com\/in|youtu\.be|threads\.net)\b(?:\/[^\s]*)?/i;

const SOCIAL_PLATFORM_RE =
  /\b(whatsapp|what's\s*app|watsapp|wa\s*number|wa\s*me|telegram|tele|instagram|insta|ig|snapchat|snap|tiktok|tik\s*tok|facebook|fb|twitter|discord|wechat|signal)\b/i;

const SOCIAL_INTENT_RE =
  /\b(dm\s*me|text\s*me|msg\s*me|message\s*me|add\s*me|hit\s*me\s*up|hmu|follow\s*me|my\s*handle|my\s*username|my\s*id|my\s*number|chat\s*me|reach\s*me|contact\s*me|ping\s*me|inbox\s*me|on\s*ig|on\s*wa|on\s*whatsapp|on\s*telegram|on\s*snap|on\s*tiktok|on\s*discord)\b|[:=]\s*[a-z0-9._@-]{3,}|@[a-z0-9._]{2,}/i;

const STANDALONE_HANDLE_RE = /(?:^|[\s(,;:])@([a-z0-9_][a-z0-9._]{2,29})\b/i;

const NG_PHONE_RE = /(?:\+?234|0)[\s.-]*[789][01][\s.-]*\d(?:[\s.-]*\d){7}\b/;
const GENERIC_PHONE_CANDIDATE_RE = /(?:\+\d{1,3}[\s.-]*)?(?:\(?\d{2,4}\)?[\s.-]*){2,5}\d{3,4}\b/g;

function normalizeSpelledDigitRuns(text: string): string {
  return text.replace(
    /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)(?:[\s,.-]+(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)){6,}\b/gi,
    (run) =>
      run
        .split(/[\s,.-]+/)
        .map((w) => DIGIT_WORDS[w.toLowerCase()] ?? '')
        .join(''),
  );
}

function isLikelyPhoneNumber(candidate: string, fullText: string, index: number): boolean {
  const trimmed = candidate.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return false;

  // Skip decimals like 3.1415926535 or 0.0001234567
  if (/^0\.\d+$/.test(trimmed) || /^\d+\.\d{5,}$/.test(trimmed)) return false;

  // Skip academic year ranges like 2024-2025 (8 digits, caught by length < 10 anyway)
  // or scientific / math expressions immediately attached to =, ×, *, ^
  const beforeChar = index > 0 ? fullText[index - 1] : '';
  const afterChar = fullText[index + candidate.length] || '';
  if (/[=*×^/]/.test(beforeChar) || /[=*×^/]/.test(afterChar)) return false;

  // Pure unbroken 10+ digit numbers without leading +/0 can be large physics/math constants unless 11 digits starting with 0
  const hasSeparatorOrPrefix = /^(\+|0)/.test(trimmed) || /[\s()-]/.test(trimmed);
  if (!hasSeparatorOrPrefix && digits.length !== 11) return false;

  return true;
}

/**
 * Intelligent detection for off-platform contact details (phone numbers, emails, social handles/links)
 * so learners stay protected inside StudentSpark Communities and 1v1 DMs.
 */
export function detectOffPlatformContact(rawText: string): ContactDetectionResult {
  const cleaned = String(rawText || '')
    .replace(ZERO_WIDTH_RE, '')
    // Ignore internal Live Duel Room PINs like SPK-9084
    .replace(/\bSPK-\d{4}\b/gi, '')
    .trim();

  if (!cleaned) return { blocked: false };

  // 1. Emails (direct & obfuscated)
  if (
    EMAIL_RE.test(cleaned) ||
    OBFUSCATED_EMAIL_PROVIDER_RE.test(cleaned) ||
    OBFUSCATED_EMAIL_GENERIC_RE.test(cleaned)
  ) {
    return {
      blocked: true,
      reason: 'EMAIL',
      message:
        'For student safety and to keep study discussions inside StudentSpark, sharing email addresses is not allowed in chats.',
    };
  }

  // 2. Phone numbers (Nigerian & international + spelled-out digit runs)
  const phoneNormalized = normalizeSpelledDigitRuns(cleaned);
  if (NG_PHONE_RE.test(phoneNormalized)) {
    return {
      blocked: true,
      reason: 'PHONE',
      message:
        'For student safety and to keep study discussions inside StudentSpark, sharing phone numbers is not allowed in chats.',
    };
  }

  for (const match of phoneNormalized.matchAll(GENERIC_PHONE_CANDIDATE_RE)) {
    const candidate = match[0];
    const idx = match.index ?? 0;
    if (isLikelyPhoneNumber(candidate, phoneNormalized, idx)) {
      return {
        blocked: true,
        reason: 'PHONE',
        message:
          'For student safety and to keep study discussions inside StudentSpark, sharing phone numbers is not allowed in chats.',
      };
    }
  }

  // 3. Social media links, off-platform invites, and @handles
  if (
    SOCIAL_URL_RE.test(cleaned) ||
    STANDALONE_HANDLE_RE.test(cleaned) ||
    (SOCIAL_PLATFORM_RE.test(cleaned) && SOCIAL_INTENT_RE.test(cleaned))
  ) {
    return {
      blocked: true,
      reason: 'SOCIAL',
      message:
        'For student safety and to keep study discussions inside StudentSpark, sharing external social media handles, links, or off-platform chat invites is not allowed.',
    };
  }

  return { blocked: false };
}

export function assertNoOffPlatformContact(rawText: string): void {
  const result = detectOffPlatformContact(rawText);
  if (result.blocked) {
    throw new BadRequestException({
      code: 'OFF_PLATFORM_CONTACT_BLOCKED',
      reason: result.reason,
      message: result.message,
    });
  }
}
