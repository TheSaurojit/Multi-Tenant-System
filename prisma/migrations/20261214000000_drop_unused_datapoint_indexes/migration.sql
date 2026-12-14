-- Prefix (workspaceId, category) is already served by "DataPoint_workspaceId_cat_date_id_export_idx".
DROP INDEX IF EXISTS "DataPoint_workspaceId_category_idx";
-- No query looks up by organizationId + date without workspaceId. "DataPoint_organizationId_category_idx"
-- stays to support the Organization foreign key cascade.
DROP INDEX IF EXISTS "DataPoint_organizationId_date_idx";
