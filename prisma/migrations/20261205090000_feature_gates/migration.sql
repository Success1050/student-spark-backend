-- Feature access rules (publish to marketplace / campus, opportunity apply, partner invites)
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "featureGatesJson" JSONB;
