-- Arcade hint wallet: purchasable hint credits + Paystack purchase log.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "gameHintCredits" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "game_hint_purchases" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "packId" TEXT NOT NULL,
    "hints" INTEGER NOT NULL,
    "amountKobo" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "game_hint_purchases_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "game_hint_purchases_reference_key" ON "game_hint_purchases"("reference");
CREATE INDEX IF NOT EXISTS "game_hint_purchases_userId_idx" ON "game_hint_purchases"("userId");
