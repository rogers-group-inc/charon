-- AlterTable: per-account display timezone (polaris port)
ALTER TABLE "users" ADD COLUMN "timezone" TEXT NOT NULL DEFAULT 'auto',
ADD COLUMN "detected_timezone" TEXT;
