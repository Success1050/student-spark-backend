-- New school plan module for the exam paper generator
ALTER TYPE "SchoolModule" ADD VALUE IF NOT EXISTS 'EXAM_PAPER_GENERATOR';

-- Exam papers written by teachers and reviewed by school admins
CREATE TABLE IF NOT EXISTS "exam_papers" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "classId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "sessionId" TEXT,
    "termId" TEXT,
    "teacherName" TEXT NOT NULL DEFAULT '',
    "className" TEXT NOT NULL DEFAULT '',
    "subjectName" TEXT NOT NULL DEFAULT '',
    "sessionName" TEXT NOT NULL DEFAULT '',
    "termName" TEXT NOT NULL DEFAULT '',
    "title" TEXT NOT NULL,
    "durationText" TEXT NOT NULL DEFAULT '',
    "instructions" TEXT NOT NULL DEFAULT '',
    "difficulty" TEXT NOT NULL DEFAULT 'MEDIUM',
    "settingsJson" JSONB NOT NULL DEFAULT '{}',
    "sectionsJson" JSONB NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "reviewNote" TEXT,
    "reviewedById" TEXT,
    "reviewedByName" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "exam_papers_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "exam_papers_schoolId_status_idx" ON "exam_papers"("schoolId", "status");
CREATE INDEX IF NOT EXISTS "exam_papers_userId_idx" ON "exam_papers"("userId");
CREATE INDEX IF NOT EXISTS "exam_papers_schoolId_classId_subjectId_idx" ON "exam_papers"("schoolId", "classId", "subjectId");
