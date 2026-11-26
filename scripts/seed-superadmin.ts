/**
 * Seeds (or promotes) a ROOT SuperAdmin account. Safe to run repeatedly (idempotent).
 *
 * Usage (on the server, from the project root, uses DATABASE_URL from .env):
 *
 *   # Choose the password yourself (recommended):
 *   SUPERADMIN_PASSWORD='YourStrongPassword!' npm run seed:superadmin
 *
 *   # Or let the script generate a strong password (printed ONCE):
 *   npm run seed:superadmin
 *
 * Optional env overrides:
 *   SUPERADMIN_EMAIL   (default: emmanuelsuccess237@gmail.com)
 *   SUPERADMIN_NAME    (default: StudentSpark SuperAdmin)
 *
 * If the account already exists its password is only changed when SUPERADMIN_PASSWORD is set
 * (or when it has no password at all), so re-running never locks you out.
 */
import 'dotenv/config';
import * as bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { PrismaClient, UserRole } from '@prisma/client';

const prisma = new PrismaClient();

const EMAIL = (process.env.SUPERADMIN_EMAIL || 'emmanuelsuccess237@gmail.com').trim().toLowerCase();
const FULL_NAME = process.env.SUPERADMIN_NAME || 'StudentSpark SuperAdmin';
const PROVIDED_PASSWORD = process.env.SUPERADMIN_PASSWORD;

function generatePassword(): string {
  // 18 random bytes -> 24 base64url chars, plus a guaranteed mix of character classes.
  return `${randomBytes(18).toString('base64url')}#9aZ`;
}

function validatePassword(pw: string) {
  if (pw.length < 10) {
    throw new Error('SUPERADMIN_PASSWORD must be at least 10 characters long.');
  }
}

async function uniqueReferralCode(): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const code = `SPARK-ADMIN-${randomBytes(3).toString('hex').toUpperCase()}`;
    const taken = await prisma.user.findUnique({ where: { referralCode: code }, select: { id: true } });
    if (!taken) return code;
  }
  throw new Error('Could not generate a unique referral code');
}

async function ensureWallet(userId: string) {
  const wallet = await prisma.wallet.findUnique({ where: { userId } });
  if (!wallet) {
    await prisma.wallet.create({
      data: { userId, availableBalanceKobo: 0, pendingBalanceKobo: 0, totalWithdrawnKobo: 0 },
    });
  }
}

async function main() {
  if (PROVIDED_PASSWORD) validatePassword(PROVIDED_PASSWORD);

  const existing = await prisma.user.findUnique({ where: { email: EMAIL } });
  let generatedPassword: string | null = null;

  if (!existing) {
    const password = PROVIDED_PASSWORD || (generatedPassword = generatePassword());
    const user = await prisma.user.create({
      data: {
        email: EMAIL,
        passwordHash: await bcrypt.hash(password, 12),
        fullName: FULL_NAME,
        username: EMAIL.split('@')[0],
        role: UserRole.SUPER_ADMIN,
        isSuperAdminActive: true,
        superAdminPermissionTier: 'ROOT',
        mustChangePassword: false,
        isSuspended: false,
        referralCode: await uniqueReferralCode(),
      },
    });
    await ensureWallet(user.id);
    console.log(`✓ Created ROOT SuperAdmin: ${user.email}`);
  } else {
    const resetPassword = Boolean(PROVIDED_PASSWORD) || !existing.passwordHash;
    let passwordHash = existing.passwordHash;
    if (resetPassword) {
      const password = PROVIDED_PASSWORD || (generatedPassword = generatePassword());
      passwordHash = await bcrypt.hash(password, 12);
    }
    const user = await prisma.user.update({
      where: { id: existing.id },
      data: {
        passwordHash,
        role: UserRole.SUPER_ADMIN,
        isSuperAdminActive: true,
        superAdminPermissionTier: 'ROOT',
        isSuspended: false,
        suspendedAt: null,
        suspensionReason: null,
      },
    });
    await ensureWallet(user.id);
    console.log(
      `✓ Existing account promoted/ensured as ROOT SuperAdmin: ${user.email}` +
        (resetPassword ? ' (password updated)' : ' (password unchanged)'),
    );
  }

  if (generatedPassword) {
    console.log('\n==================== SAVE THIS NOW ====================');
    console.log(` Email:    ${EMAIL}`);
    console.log(` Password: ${generatedPassword}`);
    console.log(' This password is shown only once. Store it in a password manager.');
    console.log('=======================================================\n');
  }
  console.log('Sign-in also requires the 6-digit code emailed to this address.');
}

main()
  .catch((err) => {
    console.error('✗ SuperAdmin seed failed:', err?.message || err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
