-- How many traffic (TomTom) requests the server has made each month, so it can
-- stay inside the free monthly allowance (sales/usage.js). One row per month.
-- Until this has run the count is kept in memory only.
CREATE TABLE IF NOT EXISTS routing_usage (
  month      TEXT PRIMARY KEY,                 -- "2027-01" (UTC)
  requests   INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
