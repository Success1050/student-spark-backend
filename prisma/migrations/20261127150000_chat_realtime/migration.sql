-- Realtime chat: per-member unread state, community mute, DM delivery receipts
ALTER TABLE "community_members" ADD COLUMN IF NOT EXISTS "notificationsMuted" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS "community_members_userId_idx" ON "community_members"("userId");

ALTER TABLE "direct_messages" ADD COLUMN IF NOT EXISTS "deliveredAt" TIMESTAMP(3);
-- Messages already read were obviously delivered.
UPDATE "direct_messages" SET "deliveredAt" = "readAt" WHERE "readAt" IS NOT NULL AND "deliveredAt" IS NULL;

CREATE TABLE IF NOT EXISTS "community_channel_reads" (
    "userId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "lastReadAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "community_channel_reads_pkey" PRIMARY KEY ("userId", "channelId")
);
CREATE INDEX IF NOT EXISTS "community_channel_reads_channelId_idx" ON "community_channel_reads"("channelId");
