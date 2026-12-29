-- One-time cleanup: delete bookings that have no total.
--
-- scripts/migrate.js re-runs every file in this folder on each `npm run
-- migrate`, so this DELETE must only ever run once. Otherwise a later run would
-- wipe any booking that legitimately has no total yet. The marker table below
-- records that it already ran.
CREATE TABLE IF NOT EXISTS one_off_migrations (
  name TEXT PRIMARY KEY,
  ran_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  rows_affected INT
);

DO $$
DECLARE
  removed INT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM one_off_migrations WHERE name = '007_remove_bookings_without_total') THEN
    DELETE FROM bookings WHERE total IS NULL;
    GET DIAGNOSTICS removed = ROW_COUNT;
    INSERT INTO one_off_migrations (name, rows_affected) VALUES ('007_remove_bookings_without_total', removed);
    RAISE NOTICE 'Removed % bookings without a total', removed;
  END IF;
END $$;
