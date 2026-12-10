CREATE INDEX IF NOT EXISTS "DataPoint_workspaceId_cat_date_id_export_idx"
ON "DataPoint" ("workspaceId", "category", "date" DESC, "id" DESC)
INCLUDE ("subCategory", "metric1", "metric2", "metric3", "region", "channel", "organizationId");
