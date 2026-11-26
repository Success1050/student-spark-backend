-- Background note summarization pipeline (supports full textbooks)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'NoteProcessingStatus') THEN
    CREATE TYPE "NoteProcessingStatus" AS ENUM ('QUEUED', 'PROCESSING', 'READY', 'FAILED');
  END IF;
END$$;

ALTER TABLE "notes"
  ADD COLUMN IF NOT EXISTS "processingStatus" "NoteProcessingStatus" NOT NULL DEFAULT 'READY',
  ADD COLUMN IF NOT EXISTS "processingStage" TEXT,
  ADD COLUMN IF NOT EXISTS "processingProgress" INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS "processingError" TEXT,
  ADD COLUMN IF NOT EXISTS "pageCount" INTEGER,
  ADD COLUMN IF NOT EXISTS "pagesProcessed" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "chunksTotal" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "chunksDone" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "sourceMimeType" TEXT,
  ADD COLUMN IF NOT EXISTS "sourceFilePath" TEXT,
  ADD COLUMN IF NOT EXISTS "usageRecordId" TEXT,
  ADD COLUMN IF NOT EXISTS "processingStartedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "processingFinishedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "notes_processingStatus_idx" ON "notes"("processingStatus");

CREATE TABLE IF NOT EXISTS "note_source_chunks" (
  "id" TEXT NOT NULL,
  "noteId" TEXT NOT NULL,
  "index" INTEGER NOT NULL,
  "pageStart" INTEGER,
  "pageEnd" INTEGER,
  "sourceText" TEXT NOT NULL,
  "result" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "note_source_chunks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "note_source_chunks_noteId_index_key" ON "note_source_chunks"("noteId", "index");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'note_source_chunks_noteId_fkey') THEN
    ALTER TABLE "note_source_chunks"
      ADD CONSTRAINT "note_source_chunks_noteId_fkey"
      FOREIGN KEY ("noteId") REFERENCES "notes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END$$;
