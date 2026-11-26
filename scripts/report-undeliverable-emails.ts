/**
 * Lists accounts whose email can't receive mail (auto-generated addresses such as
 * "stu2026001@kingscollege.studentspark.ng"). These users can't get their sign-in code, so the
 * school admin must edit each one and enter a real email (e.g. Gmail).
 *
 * READ-ONLY. Usage:  npm run report:emails
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const users = await prisma.user.findMany({
    where: {
      OR: [
        { email: { endsWith: '.studentspark.ng' } },
        { email: { endsWith: '@studentspark.ng' } },
        { email: { endsWith: '.spark' } },
        { email: { endsWith: '.local' } },
      ],
      role: { not: 'SUPER_ADMIN' },
    },
    select: {
      email: true,
      fullName: true,
      role: true,
      loginId: true,
      school: { select: { name: true } },
    },
    orderBy: [{ schoolId: 'asc' }, { role: 'asc' }, { fullName: 'asc' }],
  });

  if (!users.length) {
    console.log('✓ Every account has a real email address.');
    return;
  }

  const bySchool = new Map<string, typeof users>();
  for (const u of users) {
    const key = u.school?.name || '(No school / independent)';
    bySchool.set(key, [...(bySchool.get(key) || []), u]);
  }

  console.log(`${users.length} account(s) can't receive sign-in codes:\n`);
  for (const [school, list] of bySchool) {
    console.log(`== ${school} (${list.length})`);
    for (const u of list) {
      console.log(`   ${u.role.padEnd(12)} ${(u.loginId || '-').padEnd(16)} ${u.fullName || ''}  <${u.email}>`);
    }
    console.log('');
  }
  console.log('Fix: the school admin opens each student / staff record in the app and enters a real email (e.g. Gmail).');
}

main()
  .catch((err) => {
    console.error('✗ Report failed:', err?.message || err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
