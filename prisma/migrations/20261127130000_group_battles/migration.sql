-- Live group battles: super-admin controls + session log
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "groupBattleEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "groupBattleRequiresSubscription" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "groupBattleJoinRequiresSubscription" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "groupBattleFreeDailyHosts" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "groupBattleFreeMaxPlayers" INTEGER NOT NULL DEFAULT 4;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "groupBattleMaxPlayers" INTEGER NOT NULL DEFAULT 20;

CREATE TABLE IF NOT EXISTS "group_battle_sessions" (
    "id" TEXT NOT NULL,
    "hostUserId" TEXT NOT NULL,
    "pin" TEXT NOT NULL,
    "noteId" TEXT,
    "playerCount" INTEGER NOT NULL DEFAULT 0,
    "questionCount" INTEGER NOT NULL DEFAULT 0,
    "hostWasSubscribed" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'IN_PROGRESS',
    "resultsJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    CONSTRAINT "group_battle_sessions_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "group_battle_sessions_hostUserId_createdAt_idx" ON "group_battle_sessions"("hostUserId", "createdAt");
