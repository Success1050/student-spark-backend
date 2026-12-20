-- One email may now have a personal account plus one account per school.
DROP INDEX IF EXISTS "users_email_key";
CREATE UNIQUE INDEX "users_email_schoolId_key" ON "users"("email", "schoolId");
CREATE INDEX "users_email_idx" ON "users"("email");
