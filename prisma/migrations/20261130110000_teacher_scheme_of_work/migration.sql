-- Teacher Scheme of Work studio & weekly lesson note mapping

CREATE TABLE IF NOT EXISTS "teacher_schemes_of_work" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "schoolId" TEXT,
    "subjectId" TEXT NOT NULL,
    "termLabel" TEXT NOT NULL DEFAULT 'First Term',
    "title" TEXT NOT NULL,
    "weeksJson" JSONB NOT NULL DEFAULT '[]',
    "rawText" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "teacher_schemes_of_work_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "teacher_schemes_of_work_userId_idx" ON "teacher_schemes_of_work"("userId");

CREATE INDEX IF NOT EXISTS "teacher_schemes_of_work_subjectId_idx" ON "teacher_schemes_of_work"("subjectId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'teacher_schemes_of_work_userId_fkey'
  ) THEN
    ALTER TABLE "teacher_schemes_of_work"
      ADD CONSTRAINT "teacher_schemes_of_work_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'teacher_schemes_of_work_subjectId_fkey'
  ) THEN
    ALTER TABLE "teacher_schemes_of_work"
      ADD CONSTRAINT "teacher_schemes_of_work_subjectId_fkey"
      FOREIGN KEY ("subjectId") REFERENCES "school_subjects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
