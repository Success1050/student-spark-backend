-- Super-admin controlled subscription gating for large / scanned (OCR) note uploads
ALTER TABLE "platform_configs"
  ADD COLUMN IF NOT EXISTS "requireSubscriptionForLargeNotes" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "largeNotePageThreshold" INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN IF NOT EXISTS "requireSubscriptionForOcr" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "notes"
  ADD COLUMN IF NOT EXISTS "processingErrorCode" TEXT;
