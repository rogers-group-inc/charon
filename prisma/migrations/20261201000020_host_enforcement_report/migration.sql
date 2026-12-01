-- Host firewall enforcement: what each agent last reported doing with its
-- segmentation policies (monitoring / applied / rolled back / error / held).

-- AlterTable
ALTER TABLE "endpoints" ADD COLUMN     "host_enforcement_report" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "host_enforcement_report_at" TIMESTAMP(3);
