-- Documents attached to opportunity / news posts.
ALTER TABLE "curated_opportunities" ADD COLUMN IF NOT EXISTS "attachmentUrl" TEXT;
ALTER TABLE "curated_opportunities" ADD COLUMN IF NOT EXISTS "attachmentName" TEXT;
