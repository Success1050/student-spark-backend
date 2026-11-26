-- Day 19: SuperAdmin Portal, Granular Subscriptions, AI Opportunities, School Vacancies & E-Library Curation

-- 1. Extend existing enums
ALTER TYPE "SchoolModule" ADD VALUE IF NOT EXISTS 'INTER_SCHOOL_OLYMPIADS';
ALTER TYPE "SchoolModule" ADD VALUE IF NOT EXISTS 'INSTITUTION_VACANCIES';
ALTER TYPE "SchoolModule" ADD VALUE IF NOT EXISTS 'SUG_GOVERNANCE';
ALTER TYPE "SchoolModule" ADD VALUE IF NOT EXISTS 'COURSE_REP_PORTAL';
ALTER TYPE "SchoolModule" ADD VALUE IF NOT EXISTS 'LECTURER_ROYALTIES';
ALTER TYPE "SchoolModule" ADD VALUE IF NOT EXISTS 'PROMOTIONS_ENGINE';
ALTER TYPE "SchoolModule" ADD VALUE IF NOT EXISTS 'PARENT_TERMINAL_REPORTS';

ALTER TYPE "MarketplaceItemStatus" ADD VALUE IF NOT EXISTS 'REMOVED';

-- 2. Create new enums idempotently
DO $$ BEGIN
    CREATE TYPE "InstitutionCategory" AS ENUM ('ALL', 'TERTIARY', 'NON_TERTIARY');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE "SchoolSubscriptionStatus" AS ENUM ('ACTIVE', 'TRIAL', 'EXPIRED', 'SUSPENDED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE "OpportunityCategory" AS ENUM ('SCHOLARSHIP', 'NEWS', 'JOB_VACANCY', 'ACADEMIC_EVENT', 'GRANT_HACKATHON');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE "OpportunityStatus" AS ENUM ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'ARCHIVED');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE "OpportunityTargetScope" AS ENUM ('ALL', 'TERTIARY_ONLY', 'NON_TERTIARY_ONLY', 'INDEPENDENT_ONLY', 'SPECIFIC_SCHOOLS');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE "SchoolVacancyType" AS ENUM ('TEACHING', 'NON_TEACHING', 'INTERNSHIP', 'CAMPUS_JOB', 'FELLOWSHIP');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE "SchoolVacancyAudience" AS ENUM ('ALL_SCHOOL', 'STUDENTS_ONLY', 'STAFF_ONLY');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE "BroadcastPriority" AS ENUM ('NORMAL', 'IMPORTANT', 'URGENT');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE "BroadcastTargetScope" AS ENUM ('ALL_ADMINS', 'TERTIARY_ADMINS', 'NON_TERTIARY_ADMINS', 'SPECIFIC_SCHOOLS');
EXCEPTION WHEN duplicate_object THEN null;
END $$;

-- 3. Extend platform_configs
ALTER TABLE "platform_configs"
    ADD COLUMN IF NOT EXISTS "paystackConvenienceFeeKobo" INTEGER NOT NULL DEFAULT 30000,
    ADD COLUMN IF NOT EXISTS "aiProvider" TEXT NOT NULL DEFAULT 'OPENAI',
    ADD COLUMN IF NOT EXISTS "aiTutorModel" TEXT NOT NULL DEFAULT 'gpt-4o-mini',
    ADD COLUMN IF NOT EXISTS "aiSummarizerModel" TEXT NOT NULL DEFAULT 'gpt-4o-mini',
    ADD COLUMN IF NOT EXISTS "aiQuizModel" TEXT NOT NULL DEFAULT 'gpt-4o-mini',
    ADD COLUMN IF NOT EXISTS "aiResearchModel" TEXT NOT NULL DEFAULT 'gpt-4o-mini',
    ADD COLUMN IF NOT EXISTS "geminiApiKeyOverride" TEXT,
    ADD COLUMN IF NOT EXISTS "aiResearchSourcesJson" JSONB,
    ADD COLUMN IF NOT EXISTS "aiBookSourcesJson" JSONB,
    ADD COLUMN IF NOT EXISTS "aiResearchAutoEnabled" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "aiResearchIntervalHours" INTEGER NOT NULL DEFAULT 24,
    ADD COLUMN IF NOT EXISTS "maintenanceMode" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "maintenanceMessage" TEXT,
    ADD COLUMN IF NOT EXISTS "allowPublicSignups" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS "requireSuperAdminOtp" BOOLEAN NOT NULL DEFAULT true;

-- 4. Extend school_subscription_tiers
ALTER TABLE "school_subscription_tiers"
    ADD COLUMN IF NOT EXISTS "institutionCategory" "InstitutionCategory" NOT NULL DEFAULT 'ALL',
    ADD COLUMN IF NOT EXISTS "isDefaultFree" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "maxStaffSeats" INTEGER NOT NULL DEFAULT 50,
    ADD COLUMN IF NOT EXISTS "trialDays" INTEGER NOT NULL DEFAULT 0;

-- 5. Extend schools
ALTER TABLE "schools"
    ADD COLUMN IF NOT EXISTS "subscriptionStatus" "SchoolSubscriptionStatus" NOT NULL DEFAULT 'ACTIVE',
    ADD COLUMN IF NOT EXISTS "billingCycle" TEXT NOT NULL DEFAULT 'free',
    ADD COLUMN IF NOT EXISTS "autoRenew" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "customFreeModules" "SchoolModule"[] DEFAULT ARRAY[]::"SchoolModule"[],
    ADD COLUMN IF NOT EXISTS "customFreeModulesExpiresAt" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "suspendedAt" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "suspendedById" TEXT,
    ADD COLUMN IF NOT EXISTS "suspensionReason" TEXT,
    ADD COLUMN IF NOT EXISTS "ratingScore" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- 6. Extend users
ALTER TABLE "users"
    ADD COLUMN IF NOT EXISTS "isSuperAdminActive" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS "superAdminPermissionTier" TEXT,
    ADD COLUMN IF NOT EXISTS "invitedBySuperAdminId" TEXT,
    ADD COLUMN IF NOT EXISTS "lastLoginAt" TIMESTAMP(3);

-- 7. Extend marketplace_items
ALTER TABLE "marketplace_items"
    ADD COLUMN IF NOT EXISTS "isPlatformOwned" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "isAiFetched" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "sourceProvider" TEXT,
    ADD COLUMN IF NOT EXISTS "originalSourceUrl" TEXT,
    ADD COLUMN IF NOT EXISTS "sourceUrlHash" TEXT,
    ADD COLUMN IF NOT EXISTS "licenseType" TEXT,
    ADD COLUMN IF NOT EXISTS "aiQualityScore" INTEGER,
    ADD COLUMN IF NOT EXISTS "aiReviewNotes" TEXT,
    ADD COLUMN IF NOT EXISTS "moderationReason" TEXT,
    ADD COLUMN IF NOT EXISTS "moderatedById" TEXT,
    ADD COLUMN IF NOT EXISTS "moderatedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_items_sourceUrlHash_key"
ON "marketplace_items"("sourceUrlHash");

-- 8. Create curated_opportunities table
CREATE TABLE IF NOT EXISTS "curated_opportunities" (
    "id" TEXT NOT NULL,
    "category" "OpportunityCategory" NOT NULL DEFAULT 'SCHOLARSHIP',
    "status" "OpportunityStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "fullContent" TEXT,
    "organizationName" TEXT,
    "locationOrCountry" TEXT,
    "benefitOrSalary" TEXT,
    "eligibilitySummary" TEXT,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "applyUrl" TEXT NOT NULL,
    "sourceName" TEXT,
    "sourceDomain" TEXT,
    "sourceUrlHash" TEXT NOT NULL,
    "imageUrl" TEXT,
    "deadlineAt" TIMESTAMP(3),
    "eventStartAt" TIMESTAMP(3),
    "isPinned" BOOLEAN NOT NULL DEFAULT false,
    "isAiResearched" BOOLEAN NOT NULL DEFAULT true,
    "aiConfidenceScore" INTEGER NOT NULL DEFAULT 0,
    "aiVerificationNotes" TEXT,
    "targetScope" "OpportunityTargetScope" NOT NULL DEFAULT 'ALL',
    "targetSchoolIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "publishedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "viewsCount" INTEGER NOT NULL DEFAULT 0,
    "applyClicksCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "curated_opportunities_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "curated_opportunities_sourceUrlHash_key"
ON "curated_opportunities"("sourceUrlHash");

CREATE INDEX IF NOT EXISTS "curated_opportunities_status_category_publishedAt_idx"
ON "curated_opportunities"("status", "category", "publishedAt");

CREATE INDEX IF NOT EXISTS "curated_opportunities_targetScope_idx"
ON "curated_opportunities"("targetScope");

-- 9. Create ai_research_runs table
CREATE TABLE IF NOT EXISTS "ai_research_runs" (
    "id" TEXT NOT NULL,
    "runType" TEXT NOT NULL DEFAULT 'OPPORTUNITIES',
    "triggeredById" TEXT,
    "categories" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "customQuery" TEXT,
    "sourcesScanned" INTEGER NOT NULL DEFAULT 0,
    "itemsFound" INTEGER NOT NULL DEFAULT 0,
    "itemsQueued" INTEGER NOT NULL DEFAULT 0,
    "duplicatesSkipped" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "errorLog" TEXT,
    "providerUsed" TEXT,
    "modelUsed" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "ai_research_runs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ai_research_runs_runType_createdAt_idx"
ON "ai_research_runs"("runType", "createdAt");

-- 10. Create school_vacancies table
CREATE TABLE IF NOT EXISTS "school_vacancies" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "postedById" TEXT,
    "title" TEXT NOT NULL,
    "departmentOrUnit" TEXT,
    "vacancyType" "SchoolVacancyType" NOT NULL DEFAULT 'TEACHING',
    "description" TEXT NOT NULL,
    "requirements" TEXT,
    "salaryOrStipend" TEXT,
    "applicationEmailOrLink" TEXT,
    "deadlineAt" TIMESTAMP(3),
    "targetAudience" "SchoolVacancyAudience" NOT NULL DEFAULT 'ALL_SCHOOL',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "school_vacancies_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "school_vacancies_schoolId_isActive_createdAt_idx"
ON "school_vacancies"("schoolId", "isActive", "createdAt");

-- 11. Create super_admin_broadcasts table
CREATE TABLE IF NOT EXISTS "super_admin_broadcasts" (
    "id" TEXT NOT NULL,
    "senderId" TEXT,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "priority" "BroadcastPriority" NOT NULL DEFAULT 'NORMAL',
    "targetScope" "BroadcastTargetScope" NOT NULL DEFAULT 'ALL_ADMINS',
    "targetSchoolIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "recipientCount" INTEGER NOT NULL DEFAULT 0,
    "deliveredChannels" TEXT[] DEFAULT ARRAY['IN_APP', 'PUSH', 'EMAIL']::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "super_admin_broadcasts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "super_admin_broadcasts_createdAt_idx"
ON "super_admin_broadcasts"("createdAt");

-- 12. Create school_subscription_history table
CREATE TABLE IF NOT EXISTS "school_subscription_history" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "previousTierId" TEXT,
    "newTierId" TEXT,
    "action" TEXT NOT NULL,
    "amountPaidNaira" INTEGER NOT NULL DEFAULT 0,
    "startDate" TIMESTAMP(3),
    "endDate" TIMESTAMP(3),
    "performedById" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "school_subscription_history_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "school_subscription_history_schoolId_createdAt_idx"
ON "school_subscription_history"("schoolId", "createdAt");

-- 13. Foreign Keys
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_items_moderatedById_fkey') THEN
        ALTER TABLE "marketplace_items"
            ADD CONSTRAINT "marketplace_items_moderatedById_fkey"
            FOREIGN KEY ("moderatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'curated_opportunities_reviewedById_fkey') THEN
        ALTER TABLE "curated_opportunities"
            ADD CONSTRAINT "curated_opportunities_reviewedById_fkey"
            FOREIGN KEY ("reviewedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_research_runs_triggeredById_fkey') THEN
        ALTER TABLE "ai_research_runs"
            ADD CONSTRAINT "ai_research_runs_triggeredById_fkey"
            FOREIGN KEY ("triggeredById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_vacancies_schoolId_fkey') THEN
        ALTER TABLE "school_vacancies"
            ADD CONSTRAINT "school_vacancies_schoolId_fkey"
            FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_vacancies_postedById_fkey') THEN
        ALTER TABLE "school_vacancies"
            ADD CONSTRAINT "school_vacancies_postedById_fkey"
            FOREIGN KEY ("postedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'super_admin_broadcasts_senderId_fkey') THEN
        ALTER TABLE "super_admin_broadcasts"
            ADD CONSTRAINT "super_admin_broadcasts_senderId_fkey"
            FOREIGN KEY ("senderId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_subscription_history_schoolId_fkey') THEN
        ALTER TABLE "school_subscription_history"
            ADD CONSTRAINT "school_subscription_history_schoolId_fkey"
            FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_subscription_history_previousTierId_fkey') THEN
        ALTER TABLE "school_subscription_history"
            ADD CONSTRAINT "school_subscription_history_previousTierId_fkey"
            FOREIGN KEY ("previousTierId") REFERENCES "school_subscription_tiers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_subscription_history_newTierId_fkey') THEN
        ALTER TABLE "school_subscription_history"
            ADD CONSTRAINT "school_subscription_history_newTierId_fkey"
            FOREIGN KEY ("newTierId") REFERENCES "school_subscription_tiers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_subscription_history_performedById_fkey') THEN
        ALTER TABLE "school_subscription_history"
            ADD CONSTRAINT "school_subscription_history_performedById_fkey"
            FOREIGN KEY ("performedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
