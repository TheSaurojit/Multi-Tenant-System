-- Cluster-wide CSV export concurrency limit (works across Vercel instances).
--
-- Tries the slots 0..slot_count-1 in random order and takes the first free one
-- with a TRANSACTION-level advisory lock, so the slot is held exactly as long as
-- the export's transaction (BEGIN ... COPY ... COMMIT) and is released
-- automatically on COMMIT, ROLLBACK, or a dropped connection. Transaction-level
-- locks are safe behind PgBouncer / Neon / Supavisor transaction pooling;
-- session-level advisory locks are not.
--
-- A plpgsql loop is used instead of `SELECT ... WHERE pg_try_advisory_xact_lock(...) LIMIT 1`
-- because Postgres does not guarantee LIMIT stops evaluation before extra locks are taken.
--
-- Returns the acquired slot number, or NULL when every slot is busy.
CREATE OR REPLACE FUNCTION try_acquire_export_slot(lock_namespace integer, slot_count integer)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  candidate integer;
BEGIN
  FOR candidate IN
    SELECT g FROM generate_series(0, slot_count - 1) AS g ORDER BY random()
  LOOP
    IF pg_try_advisory_xact_lock(lock_namespace, candidate) THEN
      RETURN candidate;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
