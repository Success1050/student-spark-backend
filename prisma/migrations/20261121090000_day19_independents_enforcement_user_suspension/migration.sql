-- AlterTable: PlatformConfig billing enforcement switches (default FREE / unenforced for launch)
ALTER TABLE "platform_configs"
  ADD COLUMN IF NOT EXISTS "enforceInstitutionSubscriptions" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "enforceIndependentSubscriptions" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable: SubscriptionPlan modular configuration & daily quota limits
ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "yearlyPriceNaira" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "isDefaultFree" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "enabledModules" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "dailyNoteLimit" INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS "dailyStudyPlanLimit" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "dailyQuizLimit" INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS "dailyPqLimit" INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS "dailyAiTutorLimit" INTEGER NOT NULL DEFAULT 15;

-- AlterTable: User individual account suspension & independent custom free feature overrides
ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "isSuspended" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "suspendedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "suspendedById" TEXT,
  ADD COLUMN IF NOT EXISTS "suspensionReason" TEXT,
  ADD COLUMN IF NOT EXISTS "customFreeFeatures" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "customFreeFeaturesExpiresAt" TIMESTAMP(3);

-- Populate idempotent defaults for seeded free / premium / pro individual plans
UPDATE "subscription_plans"
SET
  "isDefaultFree" = true,
  "yearlyPriceNaira" = 0,
  "enabledModules" = ARRAY['AI_STUDY_TOOLS','STUDY_PLANNER','STUDY_COMMUNITIES','ELIBRARY_MARKETPLACE','GAMES_ARCADE'],
  "dailyNoteLimit" = 2,
  "dailyStudyPlanLimit" = 1,
  "dailyQuizLimit" = 2,
  "dailyPqLimit" = 2,
  "dailyAiTutorLimit" = 15
WHERE "code" = 'free';

UPDATE "subscription_plans"
SET
  "isDefaultFree" = false,
  "yearlyPriceNaira" = 27000,
  "enabledModules" = ARRAY['AI_STUDY_TOOLS','STUDY_PLANNER','PQ_PREDICTOR','VISION_OCR','STUDY_COMMUNITIES','ELIBRARY_MARKETPLACE','GAMES_ARCADE','INTER_SCHOOL_OLYMPIADS'],
  "dailyNoteLimit" = 5,
  "dailyStudyPlanLimit" = 3,
  "dailyQuizLimit" = 5,
  "dailyPqLimit" = 5,
  "dailyAiTutorLimit" = 50
WHERE "code" = 'premium';

UPDATE "subscription_plans"
SET
  "isDefaultFree" = false,
  "yearlyPriceNaira" = 45000,
  "enabledModules" = ARRAY['AI_STUDY_TOOLS','STUDY_PLANNER','PQ_PREDICTOR','VISION_OCR','STUDY_COMMUNITIES','ELIBRARY_MARKETPLACE','GAMES_ARCADE','INTER_SCHOOL_OLYMPIADS'],
  "dailyNoteLimit" = -1,
  "dailyStudyPlanLimit" = -1,
  "dailyQuizLimit" = -1,
  "dailyPqLimit" = -1,
  "dailyAiTutorLimit" = -1
WHERE "code" = 'pro';
