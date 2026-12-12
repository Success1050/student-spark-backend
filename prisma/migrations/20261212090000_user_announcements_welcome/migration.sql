-- Announcements to any audience (not only school admins) + editable welcome message.
ALTER TYPE "BroadcastTargetScope" ADD VALUE IF NOT EXISTS 'ALL_USERS';
ALTER TYPE "BroadcastTargetScope" ADD VALUE IF NOT EXISTS 'ALL_INDEPENDENTS';
ALTER TYPE "BroadcastTargetScope" ADD VALUE IF NOT EXISTS 'NEW_INDEPENDENTS';
ALTER TYPE "BroadcastTargetScope" ADD VALUE IF NOT EXISTS 'ALL_SCHOOL_USERS';
ALTER TYPE "BroadcastTargetScope" ADD VALUE IF NOT EXISTS 'TERTIARY_USERS';
ALTER TYPE "BroadcastTargetScope" ADD VALUE IF NOT EXISTS 'NON_TERTIARY_USERS';
ALTER TYPE "BroadcastTargetScope" ADD VALUE IF NOT EXISTS 'SCHOOL_USERS';

ALTER TABLE "super_admin_broadcasts" ADD COLUMN IF NOT EXISTS "targetRoles" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "super_admin_broadcasts" ADD COLUMN IF NOT EXISTS "newWithinDays" INTEGER;

ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "welcomeMessageEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "welcomeMessageTitle" TEXT;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "welcomeMessageBody" TEXT;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "welcomeMessageAudience" TEXT NOT NULL DEFAULT 'INDEPENDENT';
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "welcomeMessageChannels" TEXT[] DEFAULT ARRAY['IN_APP', 'PUSH']::TEXT[];
