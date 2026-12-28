-- Completed jobs are also written to the "Jobs and services" Google Sheet.
-- These columns remember where, so a job is never written to the sheet twice.
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS manager TEXT;                  -- the C.O.M named on the calendar event (the sheet's APCM column)
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS sheet_tab TEXT;                -- e.g. "Dec 26"
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS sheet_row INTEGER;
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS sheet_added_at TIMESTAMPTZ;
