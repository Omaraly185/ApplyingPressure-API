-- Clearer names for the two service columns of a job report:
--   booked_service   the service as it was originally booked
--   updated_service  the service after the detailer corrected it on site
--                    (empty when it wasn't changed)
-- Upsells sold on site are their own column, upsells: [{ name, price }].
-- Safe to run more than once.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'job_reports' AND column_name = 'service') THEN
    ALTER TABLE job_reports RENAME COLUMN service TO booked_service;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'job_reports' AND column_name = 'final_service') THEN
    ALTER TABLE job_reports RENAME COLUMN final_service TO updated_service;
  END IF;
END $$;
