-- Premium study: exam tracks, mastery, spaced repetition, model answers, weekly reports

ALTER TABLE "notes" ADD COLUMN     "studyPackJson" JSONB;

ALTER TABLE "platform_configs" ADD COLUMN     "premiumStudyJson" JSONB;

ALTER TABLE "quizzes" ADD COLUMN     "completedAt" TIMESTAMP(3),
ADD COLUMN     "mode" TEXT NOT NULL DEFAULT 'PRACTICE',
ADD COLUMN     "sourceQuizId" TEXT,
ADD COLUMN     "subjectKey" TEXT,
ADD COLUMN     "timeSpentSeconds" INTEGER;

ALTER TABLE "study_tasks" ADD COLUMN     "linkId" TEXT,
ADD COLUMN     "linkMeta" JSONB,
ADD COLUMN     "linkType" TEXT,
ADD COLUMN     "reminderSentAt" TIMESTAMP(3),
ADD COLUMN     "rescheduleCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "rescheduledFrom" TIMESTAMP(3);

ALTER TABLE "users" ADD COLUMN     "drillStreak" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "lastDrillDate" TEXT,
ADD COLUMN     "longestDrillStreak" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reportParentEmail" TEXT;

CREATE TABLE "exam_track_enrollments" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "examCode" TEXT NOT NULL,
    "subjects" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "targetDate" TIMESTAMP(3),
    "targetScore" INTEGER,
    "targetInstitution" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "exam_track_enrollments_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "syllabus_topics" (
    "id" TEXT NOT NULL,
    "examCode" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "orderIndex" INTEGER NOT NULL DEFAULT 0,
    "weight" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "syllabus_topics_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "topic_contents" (
    "id" TEXT NOT NULL,
    "examCode" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "difficulty" TEXT NOT NULL DEFAULT 'MEDIUM',
    "contentJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "topic_contents_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "topic_mastery" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "subjectKey" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "correct" INTEGER NOT NULL DEFAULT 0,
    "score" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "lastPracticedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "topic_mastery_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "review_items" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL,
    "sourceId" TEXT,
    "subjectKey" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "question" JSONB NOT NULL,
    "ease" DOUBLE PRECISION NOT NULL DEFAULT 2.5,
    "intervalDays" INTEGER NOT NULL DEFAULT 0,
    "repetitions" INTEGER NOT NULL DEFAULT 0,
    "lapses" INTEGER NOT NULL DEFAULT 0,
    "dueAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastResult" BOOLEAN,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "review_items_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "drill_sessions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'DAILY',
    "subjectKey" TEXT,
    "topic" TEXT,
    "itemIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "answered" INTEGER NOT NULL DEFAULT 0,
    "correct" INTEGER NOT NULL DEFAULT 0,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "drill_sessions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "pq_model_answers" (
    "id" TEXT NOT NULL,
    "pastQuestionId" TEXT NOT NULL,
    "questionKey" TEXT NOT NULL,
    "answerJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pq_model_answers_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "weekly_study_reports" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "weekStart" TEXT NOT NULL,
    "statsJson" JSONB NOT NULL,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "weekly_study_reports_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "exam_track_enrollments_userId_examCode_key" ON "exam_track_enrollments"("userId", "examCode");

CREATE INDEX "syllabus_topics_examCode_subject_idx" ON "syllabus_topics"("examCode", "subject");

CREATE UNIQUE INDEX "syllabus_topics_examCode_subject_topic_key" ON "syllabus_topics"("examCode", "subject", "topic");

CREATE INDEX "topic_contents_examCode_subject_topic_kind_difficulty_idx" ON "topic_contents"("examCode", "subject", "topic", "kind", "difficulty");

CREATE INDEX "topic_mastery_userId_subjectKey_idx" ON "topic_mastery"("userId", "subjectKey");

CREATE UNIQUE INDEX "topic_mastery_userId_subjectKey_topic_key" ON "topic_mastery"("userId", "subjectKey", "topic");

CREATE INDEX "review_items_userId_dueAt_idx" ON "review_items"("userId", "dueAt");

CREATE INDEX "review_items_userId_subjectKey_topic_idx" ON "review_items"("userId", "subjectKey", "topic");

CREATE UNIQUE INDEX "review_items_userId_fingerprint_key" ON "review_items"("userId", "fingerprint");

CREATE INDEX "drill_sessions_userId_date_idx" ON "drill_sessions"("userId", "date");

CREATE UNIQUE INDEX "pq_model_answers_pastQuestionId_questionKey_key" ON "pq_model_answers"("pastQuestionId", "questionKey");

CREATE UNIQUE INDEX "weekly_study_reports_userId_weekStart_key" ON "weekly_study_reports"("userId", "weekStart");

CREATE INDEX "study_tasks_completed_startTime_idx" ON "study_tasks"("completed", "startTime");

ALTER TABLE "exam_track_enrollments" ADD CONSTRAINT "exam_track_enrollments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "topic_mastery" ADD CONSTRAINT "topic_mastery_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "review_items" ADD CONSTRAINT "review_items_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "drill_sessions" ADD CONSTRAINT "drill_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "weekly_study_reports" ADD CONSTRAINT "weekly_study_reports_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
