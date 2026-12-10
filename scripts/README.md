# Importing jobs from the spreadsheet into the `bookings` table

This covers what to run when you get an updated "Jobs and service" spreadsheet
with new appointments in it, so they end up in the live `bookings` table on
Railway with an address/zipcode filled in where possible.

Two scripts are involved:

- `scripts/import-legacy-jobs.js` - reads the xlsx, writes `INSERT` SQL.
- `scripts/backfill-addresses.js` - cross-references your Google Calendar
  history to fill in `address`/`zipcode` for rows the spreadsheet doesn't
  have them for, writes `UPDATE` SQL.

Neither script touches the database directly by default - they write a
`.sql` file for you to paste into Railway's Postgres **Data → Query** tab
and run yourself. That's deliberate: it gives you a chance to review what's
about to be written before it happens.

## 0. One-time setup (per machine)

```bash
cd /Users/omar/ApplyingPressure-API
npm install xlsx --no-save
```

`xlsx` is only needed for these one-off scripts, not the running API, so it's
installed with `--no-save` and won't end up in `package.json` or get
deployed.

## 1. Figure out the cutoff date

New appointments usually get added as new rows inside the *current* month's
sheet, not just as a whole new sheet - so re-running a full import would
recreate every booking that's already in the database. Find out where the
last import left off:

In Railway's Postgres **Data → Query** tab:

```sql
SELECT MAX(date_time) FROM bookings;
```

Use that date (say it returns `2026-09-10`) as the `--from-date` cutoff
below. Pick a date a few days *before* the actual cutoff if you're not sure
exactly where the last import stopped - duplicates are easy to clean up
(see "Cleaning up duplicates" below), but a missed row is easy to overlook.

## 2. Dry run the import

```bash
node scripts/import-legacy-jobs.js "Jobs and service (new).xlsx" --from-date=2026-09-10
```

This prints how many rows it found, a sample, and any warnings (e.g.
unparseable dates - fix those in the spreadsheet and re-run). Nothing is
written anywhere yet.

## 3. Generate the review CSV and INSERT SQL

```bash
node scripts/import-legacy-jobs.js "Jobs and service (new).xlsx" --from-date=2026-09-10 \
  --csv=new-jobs-review.csv --sql=new-jobs-import.sql
```

Open `new-jobs-review.csv` and check it looks right. Then open
`new-jobs-import.sql` and paste its `INSERT` statement(s) into Railway's
Postgres **Data → Query** tab to actually add the rows. (It batches in
groups of 200 rows per `INSERT`, so there may be more than one statement to
run if you're importing a lot at once.)

## 4. Backfill addresses from the calendar

Same cutoff, same file:

```bash
node scripts/backfill-addresses.js "Jobs and service (new).xlsx" --from-date=2026-09-10
```

This fetches your Google Calendar history, matches each new booking to a
calendar event within 90 minutes of its scheduled time, and pulls the
address out of the event's location (following Apple/Google Maps short
links where needed - see the note below). It writes:

- `address-backfill-review.csv` - what it found, and how confident each
  match is (whether the customer's name showed up in the event
  description).
- `address-backfill-update.sql` - `UPDATE bookings SET address = ...,
  zipcode = ... WHERE name = ... AND date_time = ... AND address IS NULL`
  statements, one per matched row.

Review the CSV, then paste the SQL into the same Data → Query tab to run it.
The `AND address IS NULL` guard means it's always safe to re-run - it will
never overwrite an address that's already been filled in.

### If some locations are map links

If a calendar event's location is a short link (`maps.apple/p/...`,
`maps.app.goo.gl/...`) rather than a plain address, the script can only
resolve it by actually following the link over the network, which isn't
automatic - see how the address-backfill conversation on 2026-09-18 handled
this (resolving each link via WebFetch, building a `link -> address` lookup
table, then re-running the match with that table as an override). Ask for
help redoing that if a future batch turns up a lot of unresolved links again
- run `grep -iE "https?://" address-backfill-review.csv` on the review CSV
first to see how many, if any.

## 5. Verify

```sql
SELECT COUNT(*) FROM bookings;
SELECT * FROM bookings ORDER BY id DESC LIMIT 20;
```

Or hit the live API: `GET /bookings`.

## Cleaning up duplicates

If the same batch of `INSERT` or `UPDATE` statements gets run twice by
accident, find the duplicates first:

```sql
SELECT name, phone, date_time, service, total, service_price, car_type, address, zipcode, COUNT(*)
FROM bookings
GROUP BY name, phone, date_time, service, total, service_price, car_type, address, zipcode
HAVING COUNT(*) > 1;
```

Then delete the extras, keeping the earliest copy of each:

```sql
DELETE FROM bookings a
USING bookings b
WHERE a.id > b.id
  AND a.name IS NOT DISTINCT FROM b.name
  AND a.phone IS NOT DISTINCT FROM b.phone
  AND a.date_time IS NOT DISTINCT FROM b.date_time
  AND a.service IS NOT DISTINCT FROM b.service
  AND a.total IS NOT DISTINCT FROM b.total
  AND a.service_price IS NOT DISTINCT FROM b.service_price
  AND a.car_type IS NOT DISTINCT FROM b.car_type
  AND a.address IS NOT DISTINCT FROM b.address
  AND a.zipcode IS NOT DISTINCT FROM b.zipcode;
```

## Flag reference

`scripts/import-legacy-jobs.js <path-to-xlsx> [flags]`

| Flag | Effect |
|---|---|
| `--from-year=YYYY` | Only include sheets whose name ends in this year or later |
| `--from-date=YYYY-MM-DD` | Only include rows whose appointment date is on/after this date (finer-grained than `--from-year`, use this for incremental imports) |
| `--csv=path` | Write every parsed row to a CSV for review |
| `--sql=path` | Write `INSERT` statements (batched 200 rows at a time) |
| `--apply` | Actually write to the database directly, using `DATABASE_URL` from the environment (see the main README for why the SQL-file route is usually easier - it doesn't require a working local connection to the live DB) |

`scripts/backfill-addresses.js <path-to-xlsx> [flags]`

| Flag | Effect |
|---|---|
| `--from-year=YYYY` | Same as above |
| `--from-date=YYYY-MM-DD` | Same as above |
| `--limit=N` | Only process the first N matching rows |
| `--offset=N` | Skip the first N matching rows (combine with `--limit` to do this in batches) |
