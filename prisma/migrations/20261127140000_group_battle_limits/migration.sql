-- Granular group battle limits (standard vs free tier) + host "just host" mode + participants
ALTER TABLE "platform_configs" RENAME COLUMN "groupBattleRequiresSubscription" TO "groupBattleTieToSubscription";
ALTER TABLE "platform_configs" ALTER COLUMN "groupBattleTieToSubscription" SET DEFAULT false;
-- Launch phase: limits are not tied to subscriptions until the super admin turns it on.
UPDATE "platform_configs" SET "groupBattleTieToSubscription" = false;

ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "groupBattleMinPlayers" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "groupBattleDailyHosts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "groupBattleDailyPlays" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "groupBattleFreeCanHost" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "groupBattleFreeDailyPlays" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "group_battle_sessions" ADD COLUMN IF NOT EXISTS "hostPlayed" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "group_battle_sessions" ADD COLUMN IF NOT EXISTS "participantIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
CREATE INDEX IF NOT EXISTS "group_battle_sessions_createdAt_idx" ON "group_battle_sessions"("createdAt");
