-- What a detailer recorded while doing a job in the field app: when they
-- arrived, how long the detail took, the walkaround notes, the checklist and
-- the photos (damage found on arrival, before and after). All in this one table.
--
-- One report per job. The job itself stays in the bookings table (the report
-- points at it); a job that had no booking row gets one when it is completed.
CREATE TABLE IF NOT EXISTS job_reports (
  id SERIAL PRIMARY KEY,
  job_key TEXT NOT NULL UNIQUE,                 -- the field app's job id: calendar event id, or "booking-<id>"
  booking_id INTEGER REFERENCES bookings(id) ON DELETE SET NULL,
  detailer_email TEXT,
  detailer_name TEXT,
  -- the job as the detailer saw it, kept so the report still reads on its own
  customer TEXT,
  phone TEXT,
  address TEXT,
  vehicle TEXT,
  vehicle_type TEXT,
  service TEXT,
  quote NUMERIC(10, 2),
  scheduled_at TIMESTAMPTZ,
  -- the workflow
  arrived_at TIMESTAMPTZ,
  arrived_distance_m INTEGER,                   -- how far from the address when "Arrived" was pressed
  arrived_override BOOLEAN NOT NULL DEFAULT false, -- pressed "arrived anyway" while far away
  detailing_started_at TIMESTAMPTZ,
  detailing_finished_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ NOT NULL,
  worked_minutes INTEGER,                       -- detailing started -> job completed
  booking_notes TEXT,                           -- notes that came with the booking
  inspection_notes TEXT,                        -- condition / damage noted on arrival
  checklist JSONB NOT NULL DEFAULT '[]',        -- [{ section, task, done }]
  before_photos_skipped INTEGER,                -- required shots not taken
  after_photos_skipped INTEGER,
  -- The pictures live in this same row. photo_list is the light index
  -- ([{ kind, shot }]: kind is damage / before / after, shot is which one, e.g.
  -- "front") and is what lists read. photos holds the images themselves
  -- ({ "before/front": { mime, data (base64) } }) and is only read when one
  -- picture is asked for, so listing reports never loads them.
  photo_list JSONB NOT NULL DEFAULT '[]',
  photos JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS job_reports_booking_id_idx ON job_reports (booking_id);
