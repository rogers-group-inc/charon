-- Charon rule 22(j): quiet time, ported from polaris (its business rule 92) —
-- an automation's own quietTime, global quiet_time_schedules, held alerts and
-- the quiet-time summary runs.

-- AlterTable
ALTER TABLE "notification_rules" ADD COLUMN     "quietTime" JSONB;

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "quietHeldAt" TIMESTAMP(3),
ADD COLUMN     "quietSource" JSONB,
ADD COLUMN     "quietSummarizedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "quiet_time_schedules" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "scope" JSONB NOT NULL DEFAULT '{}',
    "quiet" JSONB NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "quiet_time_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quiet_time_summaries" (
    "id" TEXT NOT NULL,
    "sourceKind" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "sourceName" TEXT NOT NULL,
    "coveredFrom" TIMESTAMP(3) NOT NULL,
    "coveredTo" TIMESTAMP(3) NOT NULL,
    "notificationIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "listedCount" INTEGER NOT NULL DEFAULT 0,
    "recurringCount" INTEGER NOT NULL DEFAULT 0,
    "details" JSONB NOT NULL DEFAULT '{}',
    "recipients" JSONB NOT NULL DEFAULT '[]',
    "channelId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "quiet_time_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "quiet_time_schedules_enabled_idx" ON "quiet_time_schedules"("enabled");

-- CreateIndex
CREATE INDEX "quiet_time_summaries_status_idx" ON "quiet_time_summaries"("status");

-- CreateIndex
CREATE INDEX "quiet_time_summaries_createdAt_idx" ON "quiet_time_summaries"("createdAt");


-- The summary job's one query per tick: "which held alerts still owe a
-- summary?". PARTIAL on purpose — the set is tiny (one quiet night's worth)
-- against a table that keeps every alert ever raised, and an alert whose
-- summary went out leaves it. Prisma cannot express a partial index, so this
-- lives in the migration SQL alone and a schema diff reports it as drift
-- forever; that is expected (same posture as notifications_group_key_live).
CREATE INDEX IF NOT EXISTS "notifications_quiet_pending"
  ON "notifications" ("quietHeldAt")
  WHERE "quietHeldAt" IS NOT NULL AND "quietSummarizedAt" IS NULL;
