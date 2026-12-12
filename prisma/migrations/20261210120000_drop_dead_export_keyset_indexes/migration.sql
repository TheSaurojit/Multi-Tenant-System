-- Drop dead non-covering keyset indexes left behind on databases upgraded from 705be4c
DROP INDEX IF EXISTS "DataPoint_workspaceId_date_id_idx";
DROP INDEX IF EXISTS "DataPoint_workspaceId_category_date_id_idx";
