CREATE INDEX IF NOT EXISTS "DataPoint_workspaceId_date_id_export_idx"
ON "DataPoint" ("workspaceId", "date" DESC, "id" DESC)
INCLUDE ("category", "subCategory", "metric1", "metric2", "metric3", "region", "channel", "organizationId");
