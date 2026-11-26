/**
 * One-off clean-up of demo data that older builds seeded into real accounts:
 *   1. The fake "CSC 201" sample note that was auto-created for every new user
 *      (+ quizzes generated from it, which are deleted with it).
 *   2. Every sample E-Library book owned by the seeded demo publisher account
 *      author.publisher@studentspark.ng (created by the old built-in marketplace seeding and by
 *      prisma/seed-marketplace.ts), their purchase records, and that account itself.
 *
 * SAFE BY DEFAULT: runs as a dry run and only prints what it would delete.
 *
 *   npm run cleanup:demo            # dry run (report only)
 *   npm run cleanup:demo -- --apply # actually delete
 *
 * Uses DATABASE_URL from .env. Idempotent: running it again after --apply finds nothing.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');

// Exact values the old seeding code used (see git history of notes.service.ts / marketplace.service.ts).
const DEMO_NOTE_TITLE = 'CSC 201: Data Structures, Algorithms & Computational Complexity';
const DEMO_NOTE_COURSE = 'CSC 201';
const DEMO_PUBLISHER_EMAIL = 'author.publisher@studentspark.ng';

async function main() {
  console.log(APPLY ? '>>> APPLY MODE: data WILL be deleted\n' : '>>> DRY RUN: nothing will be deleted (add --apply)\n');

  // ---------------------------------------------------------------- 1. demo notes
  // Match the exact seeded title + course code AND no uploaded file, so a real user's own
  // upload that happens to share the title is never touched.
  const demoNotes = await prisma.note.findMany({
    where: { title: DEMO_NOTE_TITLE, courseCode: DEMO_NOTE_COURSE, fileUrl: null },
    select: { id: true, userId: true, _count: { select: { quizzes: true } } },
  });
  const quizCount = demoNotes.reduce((n, d) => n + d._count.quizzes, 0);
  console.log(`Demo "CSC 201" notes found: ${demoNotes.length} (across ${new Set(demoNotes.map((n) => n.userId)).size} users)`);
  console.log(`  Quizzes generated from them (deleted with the note): ${quizCount}`);

  // ---------------------------------------------------------------- 2. demo books
  const publisher = await prisma.user.findUnique({
    where: { email: DEMO_PUBLISHER_EMAIL },
    select: { id: true, email: true, role: true },
  });
  // This account only ever existed to own seeded demo books, so everything it owns is demo data.
  let demoBooks: Array<{ id: string; title: string; _count: { purchases: number } }> = [];
  if (publisher) {
    demoBooks = await prisma.marketplaceItem.findMany({
      where: { sellerId: publisher.id },
      select: { id: true, title: true, _count: { select: { purchases: true } } },
    });
  }
  console.log(`\nSeeded publisher account (${DEMO_PUBLISHER_EMAIL}): ${publisher ? 'FOUND' : 'not found'}`);
  console.log(`Sample books found: ${demoBooks.length}`);
  for (const b of demoBooks) {
    console.log(`  - ${b.title}  (purchase records: ${b._count.purchases})`);
  }
  if (publisher && publisher.role === 'SUPER_ADMIN') {
    console.log('  NOTE: this account is a SUPER_ADMIN, so it will be KEPT (only its books are removed).');
  }

  if (!APPLY) {
    console.log('\nDry run complete. Re-run with --apply to delete the items above.');
    return;
  }

  // ---------------------------------------------------------------- delete
  if (demoNotes.length) {
    const res = await prisma.note.deleteMany({ where: { id: { in: demoNotes.map((n) => n.id) } } });
    console.log(`\n✓ Deleted ${res.count} demo notes`);
  }
  if (demoBooks.length) {
    const res = await prisma.marketplaceItem.deleteMany({ where: { id: { in: demoBooks.map((b) => b.id) } } });
    console.log(`✓ Deleted ${res.count} sample books (and their purchase records)`);
  }
  if (publisher && publisher.role !== 'SUPER_ADMIN') {
    try {
      await prisma.user.delete({ where: { id: publisher.id } });
      console.log(`✓ Deleted seeded publisher account ${publisher.email}`);
    } catch (err: any) {
      console.log(`! Books removed, but the publisher account could not be deleted (${err?.code || err?.message}). You can suspend it from the super-admin web instead.`);
    }
  }
  console.log('\nClean-up complete.');
}

main()
  .catch((err) => {
    console.error('✗ Clean-up failed:', err?.message || err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
