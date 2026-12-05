-- Super admin rule per personal feature: school plan can cover it, or personal plans only
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "personalFeatureCoverageJson" JSONB;
