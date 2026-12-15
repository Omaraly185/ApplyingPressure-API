-- Where the detailer is heading (typed in on the detailer page).
ALTER TABLE detailer_location
  ADD COLUMN IF NOT EXISTS dest_lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS dest_lng DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS dest_label TEXT;
