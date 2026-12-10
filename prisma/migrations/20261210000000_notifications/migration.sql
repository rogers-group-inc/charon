-- Charon business rule 22: the notification engine and alerts surface, ported from polaris
-- (notification_rules / notifications / alert_groups / notification_channels /
-- notification_deliveries / push_subscriptions / notification_rule_states) plus the
-- per-account notification preference and conflict scope.

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "conflict_scope" TEXT NOT NULL DEFAULT 'all',
ADD COLUMN     "notification_preference" TEXT NOT NULL DEFAULT 'email';

-- CreateTable
CREATE TABLE "notification_rules" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "severity" TEXT NOT NULL DEFAULT 'warning',
    "trigger" JSONB NOT NULL,
    "scope" JSONB NOT NULL DEFAULT '{}',
    "clearBehavior" TEXT NOT NULL DEFAULT 'manual',
    "clearAfterSec" INTEGER,
    "cooldownSec" INTEGER,
    "messageTemplate" TEXT,
    "requireAckNote" BOOLEAN NOT NULL DEFAULT false,
    "channels" TEXT[] DEFAULT ARRAY['in_app']::TEXT[],
    "targets" JSONB NOT NULL DEFAULT '[]',
    "emailComposition" JSONB,
    "escalation" JSONB,
    "reset" JSONB,
    "actions" JSONB,
    "severityBands" JSONB,
    "bandNotify" JSONB,
    "resetActions" JSONB,
    "repeat" JSONB,
    "groupByAsset" BOOLEAN NOT NULL DEFAULT false,
    "alertGroupId" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notification_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" TEXT NOT NULL,
    "ruleId" TEXT,
    "assetId" TEXT,
    "assetHostname" TEXT,
    "severity" TEXT NOT NULL DEFAULT 'warning',
    "message" TEXT NOT NULL,
    "regionTags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "triggeredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acknowledged" BOOLEAN NOT NULL DEFAULT false,
    "acknowledgedBy" TEXT,
    "acknowledgedAt" TIMESTAMP(3),
    "acknowledgeNote" TEXT,
    "acknowledgedVia" JSONB,
    "cleared" BOOLEAN NOT NULL DEFAULT false,
    "clearedBy" TEXT,
    "clearedAt" TIMESTAMP(3),
    "templateCtx" JSONB,
    "escalationState" JSONB,
    "escalationFired" JSONB,
    "escalationTier" INTEGER,
    "escalatedAt" TIMESTAMP(3),
    "testRun" BOOLEAN NOT NULL DEFAULT false,
    "dimension" TEXT,
    "metric" TEXT,
    "groupKey" TEXT,
    "members" JSONB,
    "dimensionCount" INTEGER,
    "alertGroupId" TEXT,
    "firstSendDueAt" TIMESTAMP(3),
    "firstSentAt" TIMESTAMP(3),
    "sendIntervalSec" INTEGER,
    "pendingChanges" JSONB,
    "nextUpdateDueAt" TIMESTAMP(3),

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alert_groups" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "scope" JSONB,
    "foldBy" TEXT NOT NULL DEFAULT 'device',
    "minFailingPercent" INTEGER,
    "messageTemplate" TEXT,
    "requireAckNote" BOOLEAN NOT NULL DEFAULT false,
    "emailComposition" JSONB,
    "actions" JSONB,
    "resetActions" JSONB,
    "escalation" JSONB,
    "repeat" JSONB,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "alert_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_channels" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "config" JSONB NOT NULL DEFAULT '{}',
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notification_channels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_deliveries" (
    "id" TEXT NOT NULL,
    "notificationId" TEXT NOT NULL,
    "channelId" TEXT,
    "transport" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "meta" JSONB,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastAttemptAt" TIMESTAMP(3),
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_subscriptions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "userAgent" TEXT,
    "surface" TEXT NOT NULL DEFAULT 'desktop',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_rule_states" (
    "id" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "assetId" TEXT NOT NULL DEFAULT '',
    "dimensionKey" TEXT NOT NULL DEFAULT '',
    "state" TEXT NOT NULL DEFAULT 'clear',
    "conditionMetSince" TIMESTAMP(3),
    "recoveredSince" TIMESTAMP(3),
    "firedAt" TIMESTAMP(3),
    "lastValue" DOUBLE PRECISION,
    "notificationId" TEXT,
    "firingSeverity" TEXT,
    "bandMetSince" JSONB,
    "metRun" INTEGER NOT NULL DEFAULT 0,
    "clearRun" INTEGER NOT NULL DEFAULT 0,
    "lastReadingAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notification_rule_states_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "notification_rules_enabled_idx" ON "notification_rules"("enabled");

-- CreateIndex
CREATE INDEX "notifications_assetId_idx" ON "notifications"("assetId");

-- CreateIndex
CREATE INDEX "notifications_cleared_acknowledged_idx" ON "notifications"("cleared", "acknowledged");

-- CreateIndex
CREATE INDEX "notifications_triggeredAt_idx" ON "notifications"("triggeredAt");

-- CreateIndex
CREATE INDEX "notifications_alertGroupId_idx" ON "notifications"("alertGroupId");

-- CreateIndex
CREATE UNIQUE INDEX "alert_groups_name_key" ON "alert_groups"("name");

-- CreateIndex
CREATE INDEX "alert_groups_enabled_idx" ON "alert_groups"("enabled");

-- CreateIndex
CREATE INDEX "notification_channels_type_idx" ON "notification_channels"("type");

-- CreateIndex
CREATE INDEX "notification_deliveries_status_idx" ON "notification_deliveries"("status");

-- CreateIndex
CREATE INDEX "notification_deliveries_notificationId_idx" ON "notification_deliveries"("notificationId");

-- CreateIndex
CREATE INDEX "notification_deliveries_channelId_idx" ON "notification_deliveries"("channelId");

-- CreateIndex
CREATE UNIQUE INDEX "push_subscriptions_endpoint_key" ON "push_subscriptions"("endpoint");

-- CreateIndex
CREATE INDEX "push_subscriptions_userId_idx" ON "push_subscriptions"("userId");

-- CreateIndex
CREATE INDEX "notification_rule_states_ruleId_idx" ON "notification_rule_states"("ruleId");

-- CreateIndex
CREATE INDEX "notification_rule_states_notificationId_idx" ON "notification_rule_states"("notificationId");

-- CreateIndex
CREATE UNIQUE INDEX "notification_rule_states_ruleId_assetId_dimensionKey_key" ON "notification_rule_states"("ruleId", "assetId", "dimensionKey");

-- AddForeignKey
ALTER TABLE "notification_rules" ADD CONSTRAINT "notification_rules_alertGroupId_fkey" FOREIGN KEY ("alertGroupId") REFERENCES "alert_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "notification_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_alertGroupId_fkey" FOREIGN KEY ("alertGroupId") REFERENCES "alert_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "notification_channels"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_rule_states" ADD CONSTRAINT "notification_rule_states_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "notification_rules"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Grouped alerts (polaris rule 75, Charon 22(e)): at most ONE live alert per
-- groupKey. The engine's overlap skip is the cheap half; this is the backstop
-- when two evaluations race the same key.
CREATE UNIQUE INDEX IF NOT EXISTS "notifications_group_key_live"
  ON "notifications" ("groupKey")
  WHERE "groupKey" IS NOT NULL AND "cleared" = false;

-- The grouped-alert first-send hold and update cadence sweeps read only the
-- live, still-held / still-pending rows.
CREATE INDEX "notifications_first_send_held" ON "notifications" ("firstSendDueAt") WHERE "firstSentAt" IS NULL AND "cleared" = false AND "firstSendDueAt" IS NOT NULL;
CREATE INDEX "notifications_group_update_due" ON "notifications" ("nextUpdateDueAt") WHERE "pendingChanges" IS NOT NULL AND "cleared" = false;
