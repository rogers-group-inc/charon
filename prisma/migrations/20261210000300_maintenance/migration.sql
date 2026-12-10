-- Charon business rule 22(k): endpoint maintenance schedules, their realized windows and
-- the maintenance holds Charon takes around its own agent upgrades / reinstalls /
-- uninstalls, ported from polaris (maintenance_schedules / asset_maintenance_windows /
-- maintenance_holds). Open window rows silence ALERTING on the endpoint; nothing else
-- about it changes (no status parking, unlike polaris).
-- CreateTable
CREATE TABLE "maintenance_schedules" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "criteria" JSONB,
    "assetIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "schedule" JSONB NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "maintenance_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "asset_maintenance_windows" (
    "id" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "scheduleId" TEXT,
    "holdKind" TEXT,
    "scheduleName" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "endReason" TEXT,

    CONSTRAINT "asset_maintenance_windows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "maintenance_holds" (
    "id" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdBy" TEXT,

    CONSTRAINT "maintenance_holds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "maintenance_schedules_enabled_idx" ON "maintenance_schedules"("enabled");

-- CreateIndex
CREATE INDEX "asset_maintenance_windows_assetId_startedAt_idx" ON "asset_maintenance_windows"("assetId", "startedAt");

-- CreateIndex
CREATE INDEX "asset_maintenance_windows_endedAt_idx" ON "asset_maintenance_windows"("endedAt");

-- CreateIndex
CREATE INDEX "maintenance_holds_expiresAt_idx" ON "maintenance_holds"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "maintenance_holds_assetId_kind_key" ON "maintenance_holds"("assetId", "kind");

-- AddForeignKey
ALTER TABLE "asset_maintenance_windows" ADD CONSTRAINT "asset_maintenance_windows_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "endpoints"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "asset_maintenance_windows" ADD CONSTRAINT "asset_maintenance_windows_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "maintenance_schedules"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_holds" ADD CONSTRAINT "maintenance_holds_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "endpoints"("id") ON DELETE CASCADE ON UPDATE CASCADE;

