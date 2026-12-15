-- Per-booking trips. Each booking gets its own tracking link (tracking_token) and
-- a trip status, so a customer can only ever see the detailer while the detailer
-- is on the way to THEM.
--   trip_status: 'scheduled'  hasn't left yet
--                'on_the_way' sharing location with this customer
--                'arrived'    reached the destination, sharing stopped
--                'completed'  job finished / trip ended
-- Existing rows default to 'scheduled'; tokens are created on demand.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tracking_token TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS trip_status TEXT NOT NULL DEFAULT 'scheduled';
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS trip_started_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS trip_ended_at TIMESTAMPTZ;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS dest_lat DOUBLE PRECISION;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS dest_lng DOUBLE PRECISION;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS dest_label TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS bookings_tracking_token_idx ON bookings (tracking_token);

-- Which booking the live position currently belongs to.
ALTER TABLE detailer_location ADD COLUMN IF NOT EXISTS booking_id INT;
