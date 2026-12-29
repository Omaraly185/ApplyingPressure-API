// One-off import of historical jobs from the "Jobs and service" spreadsheet into the
// bookings table. The spreadsheet's columns changed meaning several times across 56
// monthly sheets (2022-2026), so this maps each sheet by its own header row rather
// than by fixed column position. Run with no flags for a dry run (nothing written),
// pass --apply to actually insert.
//
// Usage:
//   npm install xlsx --no-save
//   DATABASE_URL="..." PGSSLMODE=require node scripts/import-legacy-jobs.js "Jobs and service (2).xlsx"
//   DATABASE_URL="..." PGSSLMODE=require node scripts/import-legacy-jobs.js "Jobs and service (2).xlsx" --apply

const XLSX = require("xlsx");
const moment = require("moment");

// Sheets are named like "April 22", "Jan 24", "March 24" - pull the trailing 2-digit
// year rather than relying on parsed row dates, since a few rows have unparseable
// dates but still clearly belong to their sheet's month/year.
function sheetYear(sheetName) {
  if (sheetName === "Sheet1") return 2022; // earliest sheet, holds Jan-March 2022 data
  const m = sheetName.match(/(\d{2})\s*$/);
  return m ? 2000 + parseInt(m[1], 10) : null;
}

const SKIP_SHEETS = new Set(["Template"]);
const DATE_FORMATS = [
  "M/D/YY h:mm A",
  "M/D/YYYY h:mm A",
  "MM/DD/YY h:mm A",
  "MM/DD/YYYY h:mm A",
  "M/D/YY",
  "M/D/YYYY",
];

function normalizeHeader(h) {
  return h == null ? "" : h.toString().trim().toLowerCase().replace(/[^a-z]/g, "");
}

function findColumns(headerRow) {
  const norm = headerRow.map(normalizeHeader);
  const find = (predicate) => norm.findIndex(predicate);

  const nameIdx = find((h) => h === "name") !== -1 ? find((h) => h === "name") : 0;
  const phoneIdx = find((h) => h === "phone");
  const dateIdx = find((h) => h === "datetime" || h === "date");
  const serviceIdx = find((h) => h === "service" || h === "packageservice");
  const priceIdx = find((h) => h === "price");
  const servicePriceIdx = find((h) => h === "serviceprice");
  const totalIdx = find((h) => h === "total");
  const upsellIdx = find((h) => h === "upsell");

  return {
    nameIdx,
    phoneIdx,
    dateIdx,
    serviceIdx,
    // "Service Price" (recent sheets) and "Price" (older sheets) are the same concept.
    servicePriceIdx: servicePriceIdx !== -1 ? servicePriceIdx : priceIdx,
    // Only trust the sheet's own "Total" column when a *distinct* "Service Price"
    // column also exists - that's the era where Total = Service Price + Upsell per
    // job. In older sheets, "Total" is a running monthly cash balance, not a job total.
    trustSheetTotal: servicePriceIdx !== -1 && totalIdx !== -1,
    totalIdx,
    upsellIdx,
  };
}

function parseMoney(raw) {
  if (raw == null) return null;
  const s = raw.toString().trim();
  if (s === "" || s === "N/A") return null;
  if (/free/i.test(s)) return 0;
  const cleaned = s.replace(/[$,]/g, "");
  const n = parseFloat(cleaned);
  return Number.isNaN(n) ? null : n;
}

function parsePhone(raw) {
  if (raw == null) return null;
  const s = raw.toString().trim();
  if (s === "" || s === "N/A" || s.toLowerCase() === "phone") return null;
  return s;
}

function parseDateTime(raw) {
  if (raw == null) return null;
  const s = raw.toString().trim();
  if (s === "") return null;
  const m = moment(s, DATE_FORMATS, true);
  return m.isValid() ? m.toISOString() : null;
}

function extractSheetRecords(sheetName, rows) {
  const records = [];
  const warnings = [];
  if (rows.length === 0) return { records, warnings };

  const cols = findColumns(rows[0]);

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const name = row[cols.nameIdx] != null ? row[cols.nameIdx].toString().trim() : "";
    if (!name) continue; // embedded monthly-summary rows have no name in this column

    const servicePrice = cols.servicePriceIdx !== -1 ? parseMoney(row[cols.servicePriceIdx]) : null;
    const upsell = cols.upsellIdx !== -1 ? parseMoney(row[cols.upsellIdx]) : null;
    let total;
    if (cols.trustSheetTotal) {
      total = parseMoney(row[cols.totalIdx]);
    } else {
      total = servicePrice != null ? servicePrice + (upsell || 0) : null;
    }

    const dateTimeRaw = cols.dateIdx !== -1 ? row[cols.dateIdx] : null;
    const dateTime = parseDateTime(dateTimeRaw);
    if (dateTimeRaw && !dateTime) {
      warnings.push(`${sheetName} row ${i + 1}: unparseable date "${dateTimeRaw}" for "${name}", storing as NULL`);
    }

    records.push({
      name,
      phone: cols.phoneIdx !== -1 ? parsePhone(row[cols.phoneIdx]) : null,
      date_time: dateTime,
      service: cols.serviceIdx !== -1 && row[cols.serviceIdx] != null ? row[cols.serviceIdx].toString().trim() : null,
      service_price: null,
      total,
      car_type: null,
      address: null,
      zipcode: null,
    });
  }

  return { records, warnings };
}

function parseWorkbook(path, { fromYear } = {}) {
  const wb = XLSX.readFile(path);
  let allRecords = [];
  let allWarnings = [];

  for (const sheetName of wb.SheetNames) {
    if (SKIP_SHEETS.has(sheetName)) continue;
    if (fromYear != null) {
      const year = sheetYear(sheetName);
      if (year != null && year < fromYear) continue;
    }
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, raw: false });
    const { records, warnings } = extractSheetRecords(sheetName, rows);
    allRecords = allRecords.concat(records);
    allWarnings = allWarnings.concat(warnings);
  }

  return { records: allRecords, warnings: allWarnings, sheetCount: wb.SheetNames.length - (SKIP_SHEETS.has("Template") ? 1 : 0) };
}

module.exports = { parseWorkbook };

async function main() {
  const filePath = process.argv[2];
  const apply = process.argv.includes("--apply");
  const csvArg = process.argv.find((a) => a.startsWith("--csv="));
  const csvPath = csvArg ? csvArg.slice("--csv=".length) : null;
  const sqlArg = process.argv.find((a) => a.startsWith("--sql="));
  const sqlPath = sqlArg ? sqlArg.slice("--sql=".length) : null;
  const fromYearArg = process.argv.find((a) => a.startsWith("--from-year="));
  const fromYear = fromYearArg ? parseInt(fromYearArg.slice("--from-year=".length), 10) : null;
  const fromDateArg = process.argv.find((a) => a.startsWith("--from-date="));
  const fromDate = fromDateArg ? fromDateArg.slice("--from-date=".length) : null;

  if (!filePath) {
    console.error("Usage: node scripts/import-legacy-jobs.js <path-to-xlsx> [--apply] [--csv=out.csv] [--sql=out.sql] [--from-year=YYYY] [--from-date=YYYY-MM-DD]");
    process.exit(1);
  }

  let { records: allRecords, warnings: allWarnings, sheetCount } = parseWorkbook(filePath, { fromYear });
  if (fromDate) {
    const cutoff = new Date(fromDate).getTime();
    allRecords = allRecords.filter((r) => r.date_time && new Date(r.date_time).getTime() >= cutoff);
  }

  console.log(`Parsed ${allRecords.length} job records from ${sheetCount} sheets.`);
  console.log(`\nSample (first 10):`);
  console.log(JSON.stringify(allRecords.slice(0, 10), null, 2));

  if (allWarnings.length) {
    console.log(`\n${allWarnings.length} warnings:`);
    allWarnings.slice(0, 30).forEach((w) => console.log("  " + w));
    if (allWarnings.length > 30) console.log(`  ...and ${allWarnings.length - 30} more`);
  }

  if (csvPath) {
    const fs = require("fs");
    const fields = ["name", "phone", "date_time", "service", "service_price", "total", "car_type", "address", "zipcode"];
    const labels = { service_price: "price" };
    const escape = (v) => (v == null ? "" : `"${v.toString().replace(/"/g, '""')}"`);
    const lines = [fields.map((f) => labels[f] || f).join(",")].concat(
      allRecords.map((r) => fields.map((f) => escape(r[f])).join(",")),
    );
    fs.writeFileSync(csvPath, lines.join("\n"));
    console.log(`\nWrote ${allRecords.length} rows to ${csvPath} for review.`);
  }

  if (sqlPath) {
    const fs = require("fs");
    const fields = ["name", "phone", "date_time", "service", "service_price", "total", "car_type", "address", "zipcode"];
    const sqlLiteral = (v) => {
      if (v == null) return "NULL";
      if (typeof v === "number") return v.toString();
      return `'${v.toString().replace(/'/g, "''")}'`;
    };
    const columns = fields.join(", ");
    const BATCH_SIZE = 200;
    let statements = [];
    for (let i = 0; i < allRecords.length; i += BATCH_SIZE) {
      const batch = allRecords.slice(i, i + BATCH_SIZE);
      const values = batch
        .map((r) => `  (${fields.map((f) => sqlLiteral(r[f])).join(", ")})`)
        .join(",\n");
      // Skip any row whose name + date_time already exist, so the file is safe
      // to paste even if it overlaps rows already in the table.
      const casts = { date_time: "::timestamptz", service_price: "::numeric", total: "::numeric" };
      const selectList = fields.map((f) => `v.${f}${casts[f] || ""}`).join(", ");
      statements.push(
        `INSERT INTO bookings (${columns})\nSELECT ${selectList} FROM (VALUES\n${values}\n) AS v(${columns})\n` +
          `WHERE NOT EXISTS (SELECT 1 FROM bookings b WHERE b.name = v.name AND b.date_time = v.date_time::timestamptz);`,
      );
    }
    fs.writeFileSync(sqlPath, statements.join("\n\n"));
    console.log(`\nWrote ${allRecords.length} rows as ${statements.length} INSERT statement(s) to ${sqlPath}.`);
  }

  if (!apply) {
    console.log(`\nDry run only - no rows written. Re-run with --apply to insert into the database.`);
    return;
  }

  const pool = require("../db");
  console.log(`\nInserting ${allRecords.length} rows...`);
  let inserted = 0;
  for (const r of allRecords) {
    await pool.query(
      `INSERT INTO bookings (name, phone, date_time, service, service_price, total, car_type, address, zipcode)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [r.name, r.phone, r.date_time, r.service, r.service_price, r.total, r.car_type, r.address, r.zipcode],
    );
    inserted++;
    if (inserted % 100 === 0) console.log(`  ${inserted}/${allRecords.length}`);
  }
  console.log(`Done. Inserted ${inserted} rows.`);
  await pool.end();
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Import failed:", err);
    process.exit(1);
  });
}
