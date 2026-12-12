-- Screen opened when an announcement / welcome notification is tapped.
ALTER TABLE "super_admin_broadcasts" ADD COLUMN IF NOT EXISTS "openTarget" TEXT;
ALTER TABLE "platform_configs" ADD COLUMN IF NOT EXISTS "welcomeMessageOpenTarget" TEXT NOT NULL DEFAULT 'NOTIFICATIONS';
