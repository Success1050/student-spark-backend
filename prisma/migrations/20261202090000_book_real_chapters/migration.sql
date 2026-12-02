-- E-library: chapters generated from the book's actual PDF text (replaces the generic template)
ALTER TABLE "marketplace_items" ADD COLUMN IF NOT EXISTS "chaptersJson" JSONB;
ALTER TABLE "marketplace_items" ADD COLUMN IF NOT EXISTS "chaptersStatus" TEXT;
ALTER TABLE "marketplace_items" ADD COLUMN IF NOT EXISTS "chaptersUpdatedAt" TIMESTAMP(3);
