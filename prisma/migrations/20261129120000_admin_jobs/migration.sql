-- Background super-admin tasks (institution onboarding, AI research)
CREATE TABLE IF NOT EXISTS "admin_jobs" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "actorId" TEXT,
    "summary" TEXT,
    "secretJson" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "viewedAt" TIMESTAMP(3),
    CONSTRAINT "admin_jobs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "admin_jobs_actorId_createdAt_idx" ON "admin_jobs"("actorId", "createdAt");
