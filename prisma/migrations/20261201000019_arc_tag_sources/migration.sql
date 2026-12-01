-- Azure Arc: two device tag sources fed by the Arc machine mirror — the
-- machine's Azure resource tags and its resource group. (The mirror itself
-- needs no schema change: an Arc machine is a DirectoryObject of kind
-- `device`, and the integration type is a plain string column.)

-- AlterEnum
ALTER TYPE "TagSourceKind" ADD VALUE 'device_arc_tag';
ALTER TYPE "TagSourceKind" ADD VALUE 'device_arc_resource_group';
