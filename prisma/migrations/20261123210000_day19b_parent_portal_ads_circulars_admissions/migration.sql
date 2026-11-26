-- Day 19B: Parent / Guardian Portal, Multi-Channel Circulars, Independent-Only School Ads & Admissions Directory

-- 1. Add PARENT to UserRole enum
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'PARENT';

-- 2. Create new enums idempotently
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'SchoolAdStatus') THEN
    CREATE TYPE "SchoolAdStatus" AS ENUM ('PENDING_REVIEW', 'ACTIVE', 'PAUSED', 'REJECTED', 'EXPIRED');
  END IF;
END$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'AdmissionApplicationStatus') THEN
    CREATE TYPE "AdmissionApplicationStatus" AS ENUM ('SUBMITTED', 'UNDER_REVIEW', 'ACCEPTED', 'REJECTED');
  END IF;
END$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'CircularTargetAudience') THEN
    CREATE TYPE "CircularTargetAudience" AS ENUM ('ALL_PARENTS_AND_STUDENTS', 'PARENTS_ONLY', 'STUDENTS_ONLY', 'STAFF_ONLY', 'SPECIFIC_CLASSES');
  END IF;
END$$;

-- 3. Add Public Admissions Directory & Profile fields to schools
ALTER TABLE "schools"
  ADD COLUMN IF NOT EXISTS "tagline" TEXT,
  ADD COLUMN IF NOT EXISTS "aboutDescription" TEXT,
  ADD COLUMN IF NOT EXISTS "bannerUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "galleryImages" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "websiteUrl" TEXT,
  ADD COLUMN IF NOT EXISTS "stateOrRegion" TEXT,
  ADD COLUMN IF NOT EXISTS "admissionsOpen" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "admissionsSessionLabel" TEXT,
  ADD COLUMN IF NOT EXISTS "admissionsRequirements" TEXT,
  ADD COLUMN IF NOT EXISTS "admissionsFeeNaira" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "admissionsDeadlineAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "tuitionRangeLabel" TEXT,
  ADD COLUMN IF NOT EXISTS "facilitiesList" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- 4. Create parent_child_links
CREATE TABLE IF NOT EXISTS "parent_child_links" (
  "id" TEXT NOT NULL,
  "parentId" TEXT NOT NULL,
  "studentId" TEXT NOT NULL,
  "schoolId" TEXT NOT NULL,
  "relationship" TEXT NOT NULL DEFAULT 'Parent / Guardian',
  "accessCode" TEXT,
  "isPrimary" BOOLEAN NOT NULL DEFAULT true,
  "canViewGrades" BOOLEAN NOT NULL DEFAULT true,
  "canViewAttendance" BOOLEAN NOT NULL DEFAULT true,
  "canViewFees" BOOLEAN NOT NULL DEFAULT true,
  "linkedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "parent_child_links_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "parent_child_links_parentId_studentId_key" ON "parent_child_links"("parentId", "studentId");
CREATE INDEX IF NOT EXISTS "parent_child_links_parentId_idx" ON "parent_child_links"("parentId");
CREATE INDEX IF NOT EXISTS "parent_child_links_studentId_idx" ON "parent_child_links"("studentId");
CREATE INDEX IF NOT EXISTS "parent_child_links_schoolId_idx" ON "parent_child_links"("schoolId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'parent_child_links_parentId_fkey') THEN
    ALTER TABLE "parent_child_links"
      ADD CONSTRAINT "parent_child_links_parentId_fkey"
      FOREIGN KEY ("parentId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'parent_child_links_studentId_fkey') THEN
    ALTER TABLE "parent_child_links"
      ADD CONSTRAINT "parent_child_links_studentId_fkey"
      FOREIGN KEY ("studentId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'parent_child_links_schoolId_fkey') THEN
    ALTER TABLE "parent_child_links"
      ADD CONSTRAINT "parent_child_links_schoolId_fkey"
      FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END$$;

-- 5. Create school_circulars
CREATE TABLE IF NOT EXISTS "school_circulars" (
  "id" TEXT NOT NULL,
  "schoolId" TEXT NOT NULL,
  "authorId" TEXT,
  "referenceNo" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "category" TEXT NOT NULL DEFAULT 'GENERAL',
  "priority" "BroadcastPriority" NOT NULL DEFAULT 'NORMAL',
  "targetAudience" "CircularTargetAudience" NOT NULL DEFAULT 'ALL_PARENTS_AND_STUDENTS',
  "targetClassIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "channels" TEXT[] NOT NULL DEFAULT ARRAY['IN_APP', 'PUSH', 'EMAIL', 'WHATSAPP_SMS', 'PRINTABLE']::TEXT[],
  "attachmentUrl" TEXT,
  "recipientCount" INTEGER NOT NULL DEFAULT 0,
  "emailSentCount" INTEGER NOT NULL DEFAULT 0,
  "smsWhatsappQueueJson" JSONB,
  "isPinned" BOOLEAN NOT NULL DEFAULT false,
  "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "school_circulars_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "school_circulars_schoolId_publishedAt_idx" ON "school_circulars"("schoolId", "publishedAt");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_circulars_schoolId_fkey') THEN
    ALTER TABLE "school_circulars"
      ADD CONSTRAINT "school_circulars_schoolId_fkey"
      FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_circulars_authorId_fkey') THEN
    ALTER TABLE "school_circulars"
      ADD CONSTRAINT "school_circulars_authorId_fkey"
      FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END$$;

-- 6. Create school_ad_campaigns
CREATE TABLE IF NOT EXISTS "school_ad_campaigns" (
  "id" TEXT NOT NULL,
  "schoolId" TEXT NOT NULL,
  "createdById" TEXT,
  "reviewedById" TEXT,
  "headline" TEXT NOT NULL,
  "subheadline" TEXT,
  "description" TEXT NOT NULL,
  "bannerImageUrl" TEXT,
  "ctaLabel" TEXT NOT NULL DEFAULT 'Explore & Apply',
  "ctaUrlOrAction" TEXT,
  "targetStates" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "highlightTags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "status" "SchoolAdStatus" NOT NULL DEFAULT 'ACTIVE',
  "rejectionReason" TEXT,
  "impressionsCount" INTEGER NOT NULL DEFAULT 0,
  "clicksCount" INTEGER NOT NULL DEFAULT 0,
  "applicationsCount" INTEGER NOT NULL DEFAULT 0,
  "startsAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "endsAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "school_ad_campaigns_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "school_ad_campaigns_status_createdAt_idx" ON "school_ad_campaigns"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "school_ad_campaigns_schoolId_status_idx" ON "school_ad_campaigns"("schoolId", "status");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_ad_campaigns_schoolId_fkey') THEN
    ALTER TABLE "school_ad_campaigns"
      ADD CONSTRAINT "school_ad_campaigns_schoolId_fkey"
      FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_ad_campaigns_createdById_fkey') THEN
    ALTER TABLE "school_ad_campaigns"
      ADD CONSTRAINT "school_ad_campaigns_createdById_fkey"
      FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_ad_campaigns_reviewedById_fkey') THEN
    ALTER TABLE "school_ad_campaigns"
      ADD CONSTRAINT "school_ad_campaigns_reviewedById_fkey"
      FOREIGN KEY ("reviewedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END$$;

-- 7. Create admission_applications
CREATE TABLE IF NOT EXISTS "admission_applications" (
  "id" TEXT NOT NULL,
  "applicationNumber" TEXT NOT NULL,
  "schoolId" TEXT NOT NULL,
  "applicantUserId" TEXT,
  "sourceAdId" TEXT,
  "applicantFullName" TEXT NOT NULL,
  "applicantEmail" TEXT NOT NULL,
  "applicantPhone" TEXT NOT NULL,
  "dateOfBirth" TEXT,
  "gender" TEXT,
  "applyingForClassOrLevel" TEXT NOT NULL,
  "preferredDepartment" TEXT,
  "previousSchoolName" TEXT,
  "academicSummaryOrGrades" TEXT,
  "guardianName" TEXT,
  "guardianPhone" TEXT,
  "guardianEmail" TEXT,
  "statementOfInterest" TEXT,
  "documentUrls" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "status" "AdmissionApplicationStatus" NOT NULL DEFAULT 'SUBMITTED',
  "adminDecisionNotes" TEXT,
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "admission_applications_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "admission_applications_applicationNumber_key" ON "admission_applications"("applicationNumber");
CREATE INDEX IF NOT EXISTS "admission_applications_schoolId_status_createdAt_idx" ON "admission_applications"("schoolId", "status", "createdAt");
CREATE INDEX IF NOT EXISTS "admission_applications_applicantUserId_idx" ON "admission_applications"("applicantUserId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'admission_applications_schoolId_fkey') THEN
    ALTER TABLE "admission_applications"
      ADD CONSTRAINT "admission_applications_schoolId_fkey"
      FOREIGN KEY ("schoolId") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'admission_applications_applicantUserId_fkey') THEN
    ALTER TABLE "admission_applications"
      ADD CONSTRAINT "admission_applications_applicantUserId_fkey"
      FOREIGN KEY ("applicantUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'admission_applications_reviewedById_fkey') THEN
    ALTER TABLE "admission_applications"
      ADD CONSTRAINT "admission_applications_reviewedById_fkey"
      FOREIGN KEY ("reviewedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END$$;
