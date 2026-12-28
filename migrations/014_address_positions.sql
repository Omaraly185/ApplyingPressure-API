-- Map position of each job address, saved the first time it is looked up, so
-- an address is sent to the lookup services once and not on every visit.
--   address_key  the address in lower case with punctuation removed
--                ("link:<url>" for a job whose location is only a maps link)
--   result       found | none | ambiguous | outside
--                (anything but "found" is looked up again after a week)
CREATE TABLE IF NOT EXISTS address_positions (
  address_key TEXT PRIMARY KEY,
  result      TEXT NOT NULL DEFAULT 'found',
  lat         DOUBLE PRECISION,
  lng         DOUBLE PRECISION,
  source      TEXT,
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
