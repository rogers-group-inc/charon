-- Micro-segmentation, phase 1: one policy shape for both enforcement surfaces
-- (the agent's host firewall and Fortinet), the service objects it references,
-- per-endpoint host-enforcement mode, the user-binding provenance columns, and
-- pending browser sign-ins for `charon-agent login`.
--
-- The old Policy shape (one tag + a Fortinet-flavored JSON spec) was stored
-- intent that nothing ever enforced or pushed. Its rows cannot be carried
-- into the new shape (there is no source/destination to derive), so they are
-- removed rather than left behind as policies matching "any → any".
DELETE FROM "policies";

-- CreateEnum
CREATE TYPE "PolicyAction" AS ENUM ('allow', 'deny');
-- CreateEnum
CREATE TYPE "PolicyTargets" AS ENUM ('host', 'fortinet', 'both');
-- CreateEnum
CREATE TYPE "ServiceProtocol" AS ENUM ('tcp', 'udp', 'icmp', 'any');
-- CreateEnum
CREATE TYPE "HostEnforcementMode" AS ENUM ('monitor', 'enforce');

-- DropForeignKey
ALTER TABLE "policies" DROP CONSTRAINT "policies_tag_id_fkey";
-- DropIndex
DROP INDEX "policies_tag_id_idx";

-- AlterTable
ALTER TABLE "endpoints" ADD COLUMN     "bound_via" TEXT,
ADD COLUMN     "host_enforcement_mode" "HostEnforcementMode" NOT NULL DEFAULT 'monitor',
ADD COLUMN     "os_users" JSONB NOT NULL DEFAULT '[]';

-- Every binding that exists today was made by a login.
UPDATE "endpoints" SET "bound_via" = 'login' WHERE "bound_user_key" IS NOT NULL;

-- AlterTable
ALTER TABLE "policies" DROP COLUMN "spec",
DROP COLUMN "tag_id",
ADD COLUMN     "action" "PolicyAction" NOT NULL DEFAULT 'allow',
ADD COLUMN     "dst_tag_id" TEXT,
ADD COLUMN     "priority" INTEGER NOT NULL DEFAULT 100,
ADD COLUMN     "src_tag_id" TEXT,
ADD COLUMN     "targets" "PolicyTargets" NOT NULL DEFAULT 'both';

-- CreateTable
CREATE TABLE "service_objects" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "protocol" "ServiceProtocol" NOT NULL,
    "ports" TEXT,
    "builtin" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "service_objects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_login_requests" (
    "id" TEXT NOT NULL,
    "endpoint_id" TEXT NOT NULL,
    "device_code_hash" TEXT NOT NULL,
    "user_code" TEXT NOT NULL,
    "request_ip" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),
    "user_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "agent_login_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "_PolicyToServiceObject" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,
    CONSTRAINT "_PolicyToServiceObject_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE UNIQUE INDEX "service_objects_name_key" ON "service_objects"("name");
-- CreateIndex
CREATE UNIQUE INDEX "agent_login_requests_device_code_hash_key" ON "agent_login_requests"("device_code_hash");
-- CreateIndex
CREATE UNIQUE INDEX "agent_login_requests_user_code_key" ON "agent_login_requests"("user_code");
-- CreateIndex
CREATE INDEX "agent_login_requests_endpoint_id_idx" ON "agent_login_requests"("endpoint_id");
-- CreateIndex
CREATE INDEX "agent_login_requests_expires_at_idx" ON "agent_login_requests"("expires_at");
-- CreateIndex
CREATE INDEX "_PolicyToServiceObject_B_index" ON "_PolicyToServiceObject"("B");
-- CreateIndex
CREATE INDEX "policies_src_tag_id_idx" ON "policies"("src_tag_id");
-- CreateIndex
CREATE INDEX "policies_dst_tag_id_idx" ON "policies"("dst_tag_id");

-- AddForeignKey
ALTER TABLE "policies" ADD CONSTRAINT "policies_src_tag_id_fkey" FOREIGN KEY ("src_tag_id") REFERENCES "tags"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "policies" ADD CONSTRAINT "policies_dst_tag_id_fkey" FOREIGN KEY ("dst_tag_id") REFERENCES "tags"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "agent_login_requests" ADD CONSTRAINT "agent_login_requests_endpoint_id_fkey" FOREIGN KEY ("endpoint_id") REFERENCES "endpoints"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "_PolicyToServiceObject" ADD CONSTRAINT "_PolicyToServiceObject_A_fkey" FOREIGN KEY ("A") REFERENCES "policies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "_PolicyToServiceObject" ADD CONSTRAINT "_PolicyToServiceObject_B_fkey" FOREIGN KEY ("B") REFERENCES "service_objects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A starter set of service objects, so the first policy does not begin with
-- typing port numbers. All are ordinary rows (builtin only marks their
-- origin); operators may edit or delete any of them. ON CONFLICT keeps an
-- operator's own object of the same name untouched.
-- gen_random_uuid() is core in PostgreSQL 13+.
INSERT INTO "service_objects" ("id", "name", "description", "protocol", "ports", "builtin", "updatedAt") VALUES
  (gen_random_uuid()::text, 'ssh',        'Secure Shell',                     'tcp',  '22',         true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'rdp',        'Remote Desktop',                   'tcp',  '3389',       true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'winrm',      'Windows Remote Management',        'tcp',  '5985-5986',  true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'http',       'Web (HTTP)',                       'tcp',  '80',         true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'https',      'Web (HTTPS)',                      'tcp',  '443',        true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'dns-udp',    'DNS over UDP',                     'udp',  '53',         true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'dns-tcp',    'DNS over TCP',                     'tcp',  '53',         true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'ntp',        'Network Time Protocol',            'udp',  '123',        true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'smb',        'Windows file sharing',             'tcp',  '445',        true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'ldap',       'LDAP',                             'tcp',  '389',        true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'ldaps',      'LDAP over TLS',                    'tcp',  '636',        true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'kerberos',   'Kerberos',                         'tcp',  '88',         true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'mssql',      'Microsoft SQL Server',             'tcp',  '1433',       true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'postgresql', 'PostgreSQL',                       'tcp',  '5432',       true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'mysql',      'MySQL / MariaDB',                  'tcp',  '3306',       true, CURRENT_TIMESTAMP),
  (gen_random_uuid()::text, 'icmp',       'ICMP (ping and control messages)', 'icmp', NULL,         true, CURRENT_TIMESTAMP)
ON CONFLICT ("name") DO NOTHING;
