import { BadRequestException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { isDeliverableEmail } from './credentials.util.js';

/**
 * One email can own a personal account plus one account per school. Each keeps its OWN
 * password, and two accounts with the same email may not share a password, so the password
 * always tells sign-in which account is meant.
 */

const ROLE_LABELS: Record<string, string> = {
  STUDENT: 'Student',
  TEACHER: 'Teacher',
  PARENT: 'Parent',
  SCHOOL_ADMIN: 'School Admin',
  FINANCE_OFFICER: 'Bursar',
  SCHOOL_FINANCE: 'Bursar',
  SUPER_ADMIN: 'Platform Admin',
};

/** Label for the "which account?" picker. Expects memberships (with school) and school included. */
export function describeAccountForPicker(u: any) {
  const membership = u.memberships?.find((m: any) => m.isDefault) || u.memberships?.[0] || null;
  const school = membership?.school || u.school || null;
  const role = String(membership?.role || u.role || 'STUDENT').toUpperCase();
  const roleLabel = ROLE_LABELS[role] || role.replace(/_/g, ' ').toLowerCase();
  return {
    accountId: u.id as string,
    kind: school ? ('school' as const) : ('personal' as const),
    role,
    roleLabel,
    schoolName: (school?.name as string | undefined) ?? null,
    label: school ? `${school.name} · ${roleLabel}` : 'Personal account',
  };
}

export const PASSWORD_REUSED_MESSAGE =
  'You already use this password for another StudentSpark account with the same email. Choose a different password.';

/** Throws if another account with this email already uses `password`. */
export async function assertPasswordNotUsedBySameEmail(
  prisma: { user: { findMany: (args: any) => Promise<any[]> } },
  email: string | null | undefined,
  password: string,
  excludeUserId?: string | null,
) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || !isDeliverableEmail(clean)) return;
  const others = await prisma.user.findMany({
    where: {
      email: clean,
      deletedAt: null,
      passwordHash: { not: null },
      ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
    },
    select: { passwordHash: true },
    take: 10,
  });
  for (const o of others) {
    if (o.passwordHash && (await bcrypt.compare(password, o.passwordHash))) {
      throw new BadRequestException(PASSWORD_REUSED_MESSAGE);
    }
  }
}
