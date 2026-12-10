// Cross-references legacy spreadsheet rows (which have no address/zipcode) against
// this Google Calendar's historical events (which do, in their `location` field) by
// matching appointment date/time. Produces a review CSV and UPDATE SQL - does not
// touch the database itself.
//
// Usage:
//   node scripts/backfill-addresses.js "Jobs and service (2).xlsx" --from-year=2024 --limit=200

const { google } = require("googleapis");
const keys = require("../applying-pressure-388505-61bbc5c65b27.json");
const { parseWorkbook } = require("./import-legacy-jobs");

const filePath = process.argv[2];
const fromYearArg = process.argv.find((a) => a.startsWith("--from-year="));
const fromYear = fromYearArg ? parseInt(fromYearArg.slice("--from-year=".length), 10) : null;
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const limit = limitArg ? parseInt(limitArg.slice("--limit=".length), 10) : null;
const offsetArg = process.argv.find((a) => a.startsWith("--offset="));
const offset = offsetArg ? parseInt(offsetArg.slice("--offset=".length), 10) : 0;
const fromDateArg = process.argv.find((a) => a.startsWith("--from-date="));
const fromDate = fromDateArg ? fromDateArg.slice("--from-date=".length) : null;

if (!filePath) {
  console.error("Usage: node scripts/backfill-addresses.js <path-to-xlsx> [--from-year=YYYY] [--from-date=YYYY-MM-DD] [--limit=N] [--offset=N]");
  process.exit(1);
}

const MATCH_TOLERANCE_MS = 90 * 60 * 1000; // 90 minutes

// Some historical events store a map link (e.g. Apple Maps) instead of a plain
// address, with the real address URL-encoded inside an "address" query param.
// Pull that out and decode it so we get real text, not a raw URL.
function resolveAddress(location) {
  if (!location) return null;
  try {
    // a few calendar entries have stray literal spaces pasted into the URL itself
    const url = new URL(location.replace(/\s+/g, ""));
    const addressParam = url.searchParams.get("address");
    if (addressParam) return addressParam;
  } catch {
    // not a URL - plain address text, use as-is
  }
  return location;
}

function extractZipcode(address) {
  if (!address) return null;
  const matches = address.match(/\b\d{5}(-\d{4})?\b/g);
  return matches ? matches[matches.length - 1] : null;
}

function firstNameToken(name) {
  // "Dennis (GA)" -> "dennis", "N/A (LCG)" -> null (not a real name to match on)
  const token = name.replace(/\(.*?\)/g, "").trim().split(/\s+/)[0];
  return token && token.toLowerCase() !== "n/a" ? token.toLowerCase() : null;
}

async function fetchCalendarEvents() {
  const jwtClient = new google.auth.JWT({
    email: keys.client_email,
    key: keys.private_key,
    scopes: ["https://www.googleapis.com/auth/calendar"],
  });
  await new Promise((resolve, reject) => jwtClient.authorize((err) => (err ? reject(err) : resolve())));
  const calendar = google.calendar({ version: "v3", auth: jwtClient });

  let events = [];
  let pageToken;
  do {
    const res = await calendar.events.list({
      calendarId: "applyingpressureaq@gmail.com",
      timeMin: new Date("2022-01-01").toISOString(),
      timeMax: new Date().toISOString(),
      singleEvents: true,
      orderBy: "startTime",
      maxResults: 2500,
      pageToken,
    });
    events = events.concat(res.data.items || []);
    pageToken = res.data.nextPageToken;
  } while (pageToken);

  return events
    .filter((e) => e.start && (e.start.dateTime || e.start.date) && e.location)
    .map((e) => ({
      start: new Date(e.start.dateTime || e.start.date).getTime(),
      location: e.location,
      description: e.description || "",
    }));
}

function findMatch(record, events) {
  const target = new Date(record.date_time).getTime();
  let best = null;
  let bestDelta = Infinity;
  for (const ev of events) {
    const delta = Math.abs(ev.start - target);
    if (delta <= MATCH_TOLERANCE_MS && delta < bestDelta) {
      best = ev;
      bestDelta = delta;
    }
  }
  if (!best) return null;

  const name = firstNameToken(record.name);
  const nameMatches = name ? best.description.toLowerCase().includes(name) : null;
  return { event: best, deltaMinutes: Math.round(bestDelta / 60000), nameMatches };
}

async function main() {
  let { records } = parseWorkbook(filePath, { fromYear });
  if (fromDate) {
    const cutoff = new Date(fromDate).getTime();
    records = records.filter((r) => r.date_time && new Date(r.date_time).getTime() >= cutoff);
  }
  const sliced = limit != null ? records.slice(offset, offset + limit) : records.slice(offset);
  const targetRecords = sliced.filter((r) => r.date_time);

  console.log(`Fetching calendar history...`);
  const events = await fetchCalendarEvents();
  console.log(`Fetched ${events.length} calendar events with a location set.`);

  const results = targetRecords.map((r) => {
    const match = findMatch(r, events);
    if (!match) return { ...r, matched: false };
    const resolvedAddress = resolveAddress(match.event.location);
    return {
      ...r,
      matched: true,
      matched_location: resolvedAddress,
      matched_zipcode: extractZipcode(resolvedAddress),
      match_delta_minutes: match.deltaMinutes,
      match_name_confirmed: match.nameMatches,
    };
  });

  const matched = results.filter((r) => r.matched);
  const withZip = matched.filter((r) => r.matched_zipcode);
  const nameConfirmed = matched.filter((r) => r.match_name_confirmed === true);
  const nameContradicted = matched.filter((r) => r.match_name_confirmed === false);

  console.log(`\n${targetRecords.length} rows checked.`);
  console.log(`${matched.length} matched a calendar event within ${MATCH_TOLERANCE_MS / 60000} minutes.`);
  console.log(`${withZip.length} of those had an extractable zipcode.`);
  console.log(`${nameConfirmed.length} matches had the customer's first name appear in the event description (higher confidence).`);
  console.log(`${nameContradicted.length} matches did NOT have the name appear - worth a manual look, could be a wrong match.`);

  const fs = require("fs");
  const suffix = `${offset}-${offset + targetRecords.length}`;
  const csvPath = `address-backfill-review-${suffix}.csv`;
  const sqlPath = `address-backfill-update-${suffix}.sql`;

  const csvFields = ["name", "date_time", "service", "total", "matched", "matched_location", "matched_zipcode", "match_delta_minutes", "match_name_confirmed"];
  const escape = (v) => (v == null ? "" : `"${v.toString().replace(/"/g, '""')}"`);
  const csvLines = [csvFields.join(",")].concat(
    results.map((r) => csvFields.map((f) => escape(r[f])).join(",")),
  );
  fs.writeFileSync(csvPath, csvLines.join("\n"));
  console.log(`\nWrote ${results.length} rows to ${csvPath} for review.`);

  const sqlLines = matched
    .filter((r) => r.matched_zipcode || r.matched_location)
    .map((r) => {
      const loc = r.matched_location ? `'${r.matched_location.replace(/'/g, "''")}'` : "NULL";
      const zip = r.matched_zipcode ? `'${r.matched_zipcode}'` : "NULL";
      return `UPDATE bookings SET address = ${loc}, zipcode = ${zip} WHERE name = '${r.name.replace(/'/g, "''")}' AND date_time = '${r.date_time}' AND address IS NULL;`;
    });
  fs.writeFileSync(sqlPath, sqlLines.join("\n"));
  console.log(`Wrote ${sqlLines.length} UPDATE statements to ${sqlPath} (not run - review first).`);
}

main().catch((err) => {
  console.error("Backfill failed:", err);
  process.exit(1);
});
