-- The final price screen at the end of a job in the field app:
-- the service if the detailer corrected it, upsells sold on site, and the
-- price actually charged. (quote stays the price that was booked.)
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS final_service TEXT;                     -- only when changed from the booked service
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS upsells JSONB NOT NULL DEFAULT '[]';    -- [{ name, price }]
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS final_price NUMERIC(10, 2);             -- total the client paid, not including tip
