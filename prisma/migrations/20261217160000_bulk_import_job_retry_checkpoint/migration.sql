-- Bulk import jobs: resume checkpoint, import options (class/department mappings),
-- atomic retry guard, and an index for the daily login-slip expiry sweep.
ALTER TABLE "school_bulk_import_jobs" ADD COLUMN IF NOT EXISTS "checkpointRows" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "school_bulk_import_jobs" ADD COLUMN IF NOT EXISTS "optionsJson" JSONB;
ALTER TABLE "school_bulk_import_jobs" ADD COLUMN IF NOT EXISTS "retriedAt" TIMESTAMP(3);
ALTER TABLE "school_bulk_import_jobs" ADD COLUMN IF NOT EXISTS "retryJobId" TEXT;

-- Existing in-flight jobs saved their JSON at processedRows.
UPDATE "school_bulk_import_jobs" SET "checkpointRows" = "processedRows" WHERE "checkpointRows" = 0;

CREATE INDEX IF NOT EXISTS "school_bulk_import_jobs_finishedAt_idx"
  ON "school_bulk_import_jobs"("finishedAt");
