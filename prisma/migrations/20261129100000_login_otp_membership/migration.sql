-- Remember which school membership a sign-in is for
ALTER TABLE "login_otps" ADD COLUMN IF NOT EXISTS "membershipId" TEXT;
