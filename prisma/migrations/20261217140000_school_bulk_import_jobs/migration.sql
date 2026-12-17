-- Background bulk import jobs (students & staff) with live progress, retryable failed rows, and 24h login slips.
CREATE TABLE IF NOT EXISTS "school_bulk_import_jobs" (
  "id" TEXT NOT NULL,
  "schoolId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "totalRows" INTEGER NOT NULL DEFAULT 0,
  "processedRows" INTEGER NOT NULL DEFAULT 0,
  "createdCount" INTEGER NOT NULL DEFAULT 0,
  "failedCount" INTEGER NOT NULL DEFAULT 0,
  "retryableCount" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB,
  "failedRowsJson" JSONB,
  "slipsJson" JSONB,
  "parentJobId" TEXT,
  "errorMessage" TEXT,
  "startedAt" TIMESTAMP(3),
  "finishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "school_bulk_import_jobs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "school_bulk_import_jobs_schoolId_createdAt_idx"
  ON "school_bulk_import_jobs"("schoolId", "createdAt");

CREATE INDEX IF NOT EXISTS "school_bulk_import_jobs_actorId_createdAt_idx"
  ON "school_bulk_import_jobs"("actorId", "createdAt");

CREATE INDEX IF NOT EXISTS "school_bulk_import_jobs_status_updatedAt_idx"
  ON "school_bulk_import_jobs"("status", "updatedAt");
