-- New games (Order It, True/False Blitz) + super-admin per-game access rules
ALTER TYPE "GameMode" ADD VALUE IF NOT EXISTS 'ORDER_IT';
ALTER TYPE "GameMode" ADD VALUE IF NOT EXISTS 'TRUE_FALSE';

ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "gameAccessJson" JSONB;

CREATE TABLE IF NOT EXISTS "game_play_logs" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "gameKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "game_play_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "game_play_logs_userId_gameKey_createdAt_idx" ON "game_play_logs"("userId", "gameKey", "createdAt");
