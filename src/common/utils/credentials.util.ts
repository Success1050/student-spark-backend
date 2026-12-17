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
const NON_DELIVERABLE = /(\.studentspark\.ng|@studentspark\.ng|\.spark|\.local|\.internal|\.test|\.invalid|\.example|@example\.com)$/i;

/**
 * Accounts created without an email (most pupils, many teachers and parents) get a unique
 * placeholder address on this domain. It can never receive mail: isDeliverableEmail() is false
 * for it and the email provider refuses to send to it.
 */
export const INTERNAL_EMAIL_DOMAIN = 'no-email.studentspark.internal';

export function isInternalEmail(raw: string | null | undefined): boolean {
  return String(raw || '').trim().toLowerCase().endsWith(`@${INTERNAL_EMAIL_DOMAIN}`);
}

/** `<slug>.<6 random chars>@no-email.studentspark.internal` (slug = login ID or name, alphanumerics only). */
export function buildInternalEmail(seed: string | null | undefined): string {
  const slug = String(seed || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40) || 'user';
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
  let rand = '';
  for (let i = 0; i < 6; i++) rand += chars[randomInt(chars.length)];
  return `${slug}.${rand}@${INTERNAL_EMAIL_DOMAIN}`;
}

/**
 * A real email when one is given (validated as before), otherwise a fresh unique internal address.
 * `isTaken` lets the caller retry on the (very unlikely) collision.
 */
export async function resolveAccountEmail(
  raw: string | null | undefined,
  seed: string | null | undefined,
  label: string,
  isTaken: (email: string) => Promise<boolean>,
): Promise<{ email: string; hasEmail: boolean }> {
  if (String(raw || '').trim()) return { email: requireDeliverableEmail(raw, label), hasEmail: true };
  for (let i = 0; i < 8; i++) {
    const email = buildInternalEmail(seed);
    if (!(await isTaken(email))) return { email, hasEmail: false };
  }
  throw new BadRequestException('Could not create the account. Please try again.');
}

/**
 * Nigerian phone number in E.164: accepts 0803..., 803..., 234803..., +234 803 ... (spaces,
 * dashes and brackets ignored). Returns "+234XXXXXXXXXX" or null when it isn't a Nigerian mobile.
 */
export function normalizeNigerianPhone(raw: string | null | undefined): string | null {
  let digits = String(raw || '').trim().replace(/[\s\-().]/g, '');
  if (!digits) return null;
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (!/^\d+$/.test(digits)) return null;
  if (digits.startsWith('234')) digits = digits.slice(3);
  if (digits.startsWith('0')) digits = digits.slice(1);
  if (!/^[789]\d{9}$/.test(digits)) return null;
  return `+234${digits}`;
}

/** Parent link code: 8 uppercase characters, no 0/O/1/I/L. */
export function generateParentLinkCode(): string {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 8; i++) out += chars[randomInt(chars.length)];
  return out;
}

export function normalizeParentLinkCode(raw: string | null | undefined): string {
  return String(raw || '').trim().toUpperCase().replace(/[\s-]/g, '');
}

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
