-- Focus timer sessions, saved study subjects, study partners, focus goal & streak freeze

ALTER TABLE "users" ADD COLUMN     "focusDailyGoalMinutes" INTEGER NOT NULL DEFAULT 60,
ADD COLUMN     "streakFreezeWeek" TEXT;

CREATE TABLE "focus_sessions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "subject" TEXT,
    "subjectKey" TEXT,
    "topic" TEXT,
    "studyTaskId" TEXT,
    "plannedMinutes" INTEGER NOT NULL DEFAULT 25,
    "focusedSeconds" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "deepFocus" BOOLEAN NOT NULL DEFAULT false,
    "checkJson" JSONB,
    "checkScore" INTEGER,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "focus_sessions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "study_subjects" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "examDate" TIMESTAMP(3),
    "weeklyGoalMinutes" INTEGER,
    "color" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "study_subjects_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "study_partners" (
    "id" TEXT NOT NULL,
    "fromUserId" TEXT NOT NULL,
    "toUserId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "study_partners_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "focus_sessions_userId_startedAt_idx" ON "focus_sessions"("userId", "startedAt");

CREATE UNIQUE INDEX "study_subjects_userId_name_key" ON "study_subjects"("userId", "name");

CREATE INDEX "study_partners_toUserId_status_idx" ON "study_partners"("toUserId", "status");

CREATE UNIQUE INDEX "study_partners_fromUserId_toUserId_key" ON "study_partners"("fromUserId", "toUserId");

ALTER TABLE "focus_sessions" ADD CONSTRAINT "focus_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "study_subjects" ADD CONSTRAINT "study_subjects_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "study_partners" ADD CONSTRAINT "study_partners_fromUserId_fkey" FOREIGN KEY ("fromUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "study_partners" ADD CONSTRAINT "study_partners_toUserId_fkey" FOREIGN KEY ("toUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
