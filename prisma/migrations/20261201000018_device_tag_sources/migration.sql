-- Device-based tag sources: a tag can now come from what the ENDPOINT is
-- (hostname, OS, server / workstation, who manages it, its directory computer
-- object, or an operator's manual assignment), not only from its bound user.
-- Servers have no bound user, so without these they could not be told apart.

-- AlterEnum
ALTER TYPE "TagSourceKind" ADD VALUE 'device_hostname';
ALTER TYPE "TagSourceKind" ADD VALUE 'device_os';
ALTER TYPE "TagSourceKind" ADD VALUE 'device_kind';
ALTER TYPE "TagSourceKind" ADD VALUE 'device_managed_by';
ALTER TYPE "TagSourceKind" ADD VALUE 'device_directory_group';
ALTER TYPE "TagSourceKind" ADD VALUE 'device_directory_ou';
ALTER TYPE "TagSourceKind" ADD VALUE 'device_manual';

-- AlterTable
ALTER TABLE "endpoints" ADD COLUMN     "device_facts" JSONB NOT NULL DEFAULT '{}';
