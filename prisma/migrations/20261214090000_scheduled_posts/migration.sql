-- Scheduled publishing for opportunity / news posts
ALTER TABLE "curated_opportunities" ADD COLUMN IF NOT EXISTS "scheduledFor" TIMESTAMP(3);
ALTER TABLE "curated_opportunities" ADD COLUMN IF NOT EXISTS "scheduledNotify" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "curated_opportunities" ADD COLUMN IF NOT EXISTS "scheduledById" TEXT;
CREATE INDEX IF NOT EXISTS "curated_opportunities_scheduledFor_idx" ON "curated_opportunities"("scheduledFor");

-- Default posting times (Nigeria time) and how many posts go out at each time
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "postScheduleSlots" TEXT[] NOT NULL DEFAULT ARRAY['08:00', '12:00', '18:00']::TEXT[];
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "postSchedulePerSlot" INTEGER NOT NULL DEFAULT 1;
