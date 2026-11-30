ALTER TABLE "schools"
  ADD COLUMN IF NOT EXISTS "admissionsOpenRoles" TEXT[] NOT NULL DEFAULT ARRAY['STUDENT']::TEXT[],
  ADD COLUMN IF NOT EXISTS "admissionsHiringNote" TEXT;

ALTER TABLE "admission_applications"
  ADD COLUMN IF NOT EXISTS "applicantRole" TEXT NOT NULL DEFAULT 'STUDENT',
  ADD COLUMN IF NOT EXISTS "homeAddress" TEXT,
  ADD COLUMN IF NOT EXISTS "qualificationOrExperience" TEXT,
  ADD COLUMN IF NOT EXISTS "subjectsOrSpecialty" TEXT,
  ADD COLUMN IF NOT EXISTS "yearsOfExperience" TEXT,
  ADD COLUMN IF NOT EXISTS "guarantorName" TEXT,
  ADD COLUMN IF NOT EXISTS "guarantorPhone" TEXT;
