BEGIN;

-- Business rule 20 (ported from polaris rule 212 and its 20(a)-(e) clauses):
-- the browsers each account signs in from, and one-time enrollment codes.
-- New, empty tables: every account's next sign-in registers its first
-- browser. The registered-browser gate is OFF by default (Setting
-- "deviceGate" absent / CHARON_DEVICE_GATE unset), so nothing changes for an
-- install until an administrator turns it on.

CREATE TABLE "user_devices" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "name" TEXT,
    "user_agent" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "auth_provider" TEXT,
    "first_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_ip" TEXT,
    "last_session_id" TEXT,
    "previous_token_hashes" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "thumbprint" TEXT NOT NULL,
    "token_issued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "current_token_seen_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "approved_by" TEXT,
    "approved_at" TIMESTAMP(3),
    "revoked_by" TEXT,
    "revoked_at" TIMESTAMP(3),
    "revoke_kind" TEXT,

    CONSTRAINT "user_devices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "user_devices_user_id_token_hash_key" ON "user_devices"("user_id", "token_hash");
CREATE INDEX "user_devices_last_session_id_idx" ON "user_devices"("last_session_id");
CREATE INDEX "user_devices_status_idx" ON "user_devices"("status");

ALTER TABLE "user_devices" ADD CONSTRAINT "user_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "device_enrollment_codes" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "used_device_id" TEXT,

    CONSTRAINT "device_enrollment_codes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "device_enrollment_codes_code_hash_key" ON "device_enrollment_codes"("code_hash");
CREATE INDEX "device_enrollment_codes_user_id_idx" ON "device_enrollment_codes"("user_id");

ALTER TABLE "device_enrollment_codes" ADD CONSTRAINT "device_enrollment_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
