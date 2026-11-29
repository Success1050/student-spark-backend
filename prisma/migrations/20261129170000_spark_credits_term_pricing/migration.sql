-- Spark Credits wallet
ALTER TABLE "users" ADD COLUMN "sparkCredits" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "users" ADD COLUMN "autoUseCredits" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "usage_tracking" ADD COLUMN "creditsSpent" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "platform_configs" ADD COLUMN "creditsEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "platform_configs" ADD COLUMN "creditPacksJson" JSONB;
ALTER TABLE "platform_configs" ADD COLUMN "creditCostsJson" JSONB;

CREATE TABLE "credit_transactions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "delta" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "action" TEXT,
    "reference" TEXT,
    "packId" TEXT,
    "amountKobo" INTEGER,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "credit_transactions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "credit_transactions_reference_key" ON "credit_transactions"("reference");
CREATE INDEX "credit_transactions_userId_createdAt_idx" ON "credit_transactions"("userId", "createdAt");
CREATE INDEX "credit_transactions_kind_createdAt_idx" ON "credit_transactions"("kind", "createdAt");
ALTER TABLE "credit_transactions" ADD CONSTRAINT "credit_transactions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hint credits become Spark Credits (1 hint = 1 credit), recorded in the ledger.
INSERT INTO "credit_transactions" ("id", "userId", "delta", "balanceAfter", "kind", "note")
SELECT gen_random_uuid()::text, "id", "gameHintCredits", "gameHintCredits", 'MIGRATION', 'Hint credits moved to Spark Credits'
FROM "users" WHERE "gameHintCredits" > 0;
UPDATE "users" SET "sparkCredits" = "gameHintCredits", "gameHintCredits" = 0 WHERE "gameHintCredits" > 0;

-- Per-student, per-term pricing for school plans
ALTER TABLE "school_subscription_tiers" ADD COLUMN "pricingModel" TEXT NOT NULL DEFAULT 'FLAT';
ALTER TABLE "school_subscription_tiers" ADD COLUMN "pricePerStudentPerTermNaira" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "school_subscription_tiers" ADD COLUMN "minBillableStudents" INTEGER NOT NULL DEFAULT 0;
