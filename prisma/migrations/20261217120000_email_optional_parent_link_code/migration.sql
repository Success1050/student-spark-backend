-- Parent link code: a parent signs up with their phone number + this code to link to a child.
ALTER TABLE "student_profiles" ADD COLUMN IF NOT EXISTS "parentLinkCode" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "student_profiles_parentLinkCode_key" ON "student_profiles"("parentLinkCode");
