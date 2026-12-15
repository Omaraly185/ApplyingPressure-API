-- Latest detailer position only (one row). No location history is kept.
CREATE TABLE IF NOT EXISTS detailer_location (
  id INT PRIMARY KEY CHECK (id = 1),
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  accuracy DOUBLE PRECISION,
  heading DOUBLE PRECISION,
  speed DOUBLE PRECISION,
  sharing BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
