import { BadRequestException } from '@nestjs/common';
import { randomInt } from 'crypto';

/**
 * Unique, random first-login password for each newly created account (shown once on the
 * credential slip / welcome email; the user must change it on first login).
 * Unambiguous characters only (no 0/O, 1/l/I) so it's easy to type from a printed slip.
 */
export function generateInitialPassword(prefix = 'Spk'): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 8; i++) out += chars[randomInt(chars.length)];
  return `${prefix}!${out}${randomInt(10, 99)}`;
}

/** Domains we used to auto-generate for accounts. They don't receive mail, so login OTPs fail. */
const NON_DELIVERABLE = /(\.studentspark\.ng|@studentspark\.ng|\.spark|\.local|\.test|\.invalid|\.example|@example\.com)$/i;

/**
 * Every account signs in with an emailed one-time code, so it MUST have a real inbox
 * (Gmail, Yahoo, Outlook, school mail...). Validates and normalizes; throws a friendly error.
 */
export function requireDeliverableEmail(raw: string | null | undefined, label = 'Email'): string {
  const email = String(raw || '').trim().toLowerCase();
  if (!email) {
    throw new BadRequestException(
      `${label} is required. Use a real email address (e.g. name@gmail.com) — sign-in codes are sent there.`,
    );
  }
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)) {
    throw new BadRequestException(`${label} "${email}" is not a valid email address.`);
  }
  if (NON_DELIVERABLE.test(email)) {
    throw new BadRequestException(
      `${label} "${email}" can't receive emails. Use a real address such as name@gmail.com.`,
    );
  }
  return email;
}

export function isDeliverableEmail(raw: string | null | undefined): boolean {
  try {
    requireDeliverableEmail(raw);
    return true;
  } catch {
    return false;
  }
}
