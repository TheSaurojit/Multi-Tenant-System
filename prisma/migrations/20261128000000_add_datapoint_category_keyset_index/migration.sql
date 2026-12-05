CREATE INDEX IF NOT EXISTS "DataPoint_workspaceId_category_date_id_idx"
ON "DataPoint" ("workspaceId", "category", "date" DESC, "id" DESC);
