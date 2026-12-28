-- A completed job can be corrected afterwards in the field app (service,
-- upsells, final price, walkaround notes).
--   booking_original_service  what the booking's service read before the app
--                             first changed it, so corrections start from it
--   edited_at / edited_by     the last correction
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS booking_original_service TEXT;
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS edited_by TEXT;
