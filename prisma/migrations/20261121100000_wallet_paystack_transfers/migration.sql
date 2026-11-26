-- Wallet + Paystack Transfers API & Marketplace Double-Payment Cleanup
ALTER TABLE "wallets"
  ADD COLUMN IF NOT EXISTS "paystackRecipientCode" TEXT;

ALTER TABLE "withdrawal_requests"
  ADD COLUMN IF NOT EXISTS "paystackRecipientCode" TEXT,
  ADD COLUMN IF NOT EXISTS "paystackTransferCode" TEXT,
  ADD COLUMN IF NOT EXISTS "paystackTransferRef" TEXT,
  ADD COLUMN IF NOT EXISTS "paystackTransferStatus" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "withdrawal_requests_paystackTransferRef_key"
  ON "withdrawal_requests"("paystackTransferRef");

-- Clear any legacy Paystack subaccount codes on marketplace books so royalties flow strictly through Wallet + Paystack Transfers
UPDATE "marketplace_items"
  SET "paystackSubaccountCode" = NULL
  WHERE "paystackSubaccountCode" IS NOT NULL;
