// The "Jobs and services" Google Sheet: one tab per month ("Dec 26",
// "March 26"...), one row per job in columns A to L:
//
//   A Name | B Phone | C Date/Time | D Service | E Total | F Service Price |
//   G Upsell | H APD Payment (formula) | I Who Did The job | J APCM Payment
//   (formula) | K APCM | L ⭐️🆙
//
// field.js reads it (GET /field/sheet). When a job is completed in the field
// app, addJobRow() below writes that job into the month's first empty row,
// the same way the rows are filled in by hand. Only columns A to K of that one
// row are touched; the money summary to the right of the jobs is never read
// or written.
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const NY = "America/New_York";

// The tab for a month ("2026-12" -> "Dec 26"), whatever way its name is written.
function monthTab(tabs, month) {
  const want = `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(2, 4)}`; // "dec 26"
  return (
    tabs.find((t) => {
      const m = /^([a-z]+)\.?\s+'?(\d{2}|\d{4})$/i.exec(String(t).trim());
      return m && `${m[1].slice(0, 3).toLowerCase()} ${m[2].slice(-2)}` === want;
    }) || null
  );
}
// How a new month's tab is named, the way the existing ones are: "Jan 27", "March 27"...
const TAB_MONTHS = ["Jan", "Feb", "March", "April", "May", "June", "July", "Aug", "Sep", "Oct", "Nov", "Dec"];
const tabName = (month) => `${TAB_MONTHS[Number(month.slice(5)) - 1]} ${month.slice(2, 4)}`;
const TEMPLATE_TAB = "Template";
const quoted = (tab) => `'${String(tab).replace(/'/g, "''")}'`;

// "12/3/26 10:00 AM", New York time: how the Date/Time column is typed.
function sheetDate(d) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: NY, year: "2-digit", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true })
      .formatToParts(d).map((x) => [x.type, x.value]),
  );
  return `${p.month}/${p.day}/${p.year} ${p.hour}:${p.minute} ${p.dayPeriod}`;
}

// A cell typed by a person must never be read as a formula.
const plain = (v) => {
  const s = String(v == null ? "" : v).trim();
  return /^[=+\-@]/.test(s) ? `'${s}` : s;
};

// The row for one completed job, as { column letter: value }.
// job: { customer, phone, scheduledAt (Date), service, upsells [{ name, price }],
//        finalPrice, quote, detailer, manager }
function jobCells(job) {
  const upsells = job.upsells || [];
  const upsellTotal = upsells.reduce((n, u) => n + (Number(u.price) || 0), 0);
  const total = job.finalPrice != null ? job.finalPrice : job.quote;
  const digits = String(job.phone || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  // The service the way the sheet lists it: the service, then each upsell, without "$200" prices in the text.
  const service = [String(job.service || "").replace(/\$\s?\d[\d,.]*/g, "").replace(/\s{2,}/g, " ").trim(), ...upsells.map((u) => u.name)]
    .filter(Boolean)
    .filter((s, i, all) => all.findIndex((x) => x.toLowerCase() === s.toLowerCase()) === i)
    .join(", ");
  return {
    A: plain(job.customer || "Client"),
    B: digits.length === 10 ? Number(digits) : "N/A",
    C: sheetDate(job.scheduledAt),
    D: plain(service),
    E: total != null ? total : "",
    F: total != null ? Math.max(0, Math.round((total - upsellTotal) * 100) / 100) : "",
    G: upsellTotal,
    I: plain(job.detailer),
    K: plain(job.manager),
  };
}

// deps: readSheet({ spreadsheetId, range }) -> rows of displayed values,
//       listSheetTabs({ spreadsheetId }) -> tab names,
//       writeSheet({ spreadsheetId, data: [{ range, values }] })  (cells are entered as if typed)
//       copySheetTab({ spreadsheetId, from, title })  (optional: makes a month's tab from the "Template" tab)
function create({ readSheet, listSheetTabs, writeSheet, copySheetTab }) {
  let queue = Promise.resolve(); // one row at a time, so two jobs finishing together don't pick the same row

  // -> { added: true, tab, row } or { added: false, reason }
  async function addJobRowNow(job) {
    const spreadsheetId = process.env.FIELD_SHEET_ID || "";
    if (!spreadsheetId || !readSheet || !listSheetTabs || !writeSheet) return { added: false, reason: "The jobs sheet isn't connected." };
    const month = new Intl.DateTimeFormat("en-CA", { timeZone: NY, year: "numeric", month: "2-digit" }).format(job.scheduledAt).slice(0, 7);
    const tabs = await listSheetTabs({ spreadsheetId });
    let tab = monthTab(tabs, month);
    let tabCreated = false;
    if (!tab) {
      // A new month: its tab is made as a copy of the "Template" tab (headers,
      // payment formulas and the summary block, no jobs), placed after the last tab.
      const monthName = new Intl.DateTimeFormat("en-US", { timeZone: NY, month: "long", year: "numeric" }).format(job.scheduledAt);
      const template = tabs.find((t) => String(t).trim().toLowerCase() === TEMPLATE_TAB.toLowerCase());
      if (!copySheetTab || !template) return { added: false, reason: `The sheet has no tab for ${monthName}${template ? "" : ' and no "Template" tab to make one from'}.` };
      tab = tabName(month);
      await copySheetTab({ spreadsheetId, from: template, title: tab });
      tabCreated = true;
    }

    const rows = (await readSheet({ spreadsheetId, range: `${quoted(tab)}!A1:L1000` })) || [];
    // The first row under the headers with nothing in Name, Phone and Date/Time.
    let i = 1;
    while (i < rows.length && (rows[i] || []).slice(0, 3).some((c) => String(c || "").trim() !== "")) i++;
    const row = i + 1; // sheet rows count from 1
    if (row > 1000) return { added: false, reason: "The month's tab is full." };
    const cells = jobCells(job);
    const have = rows[i] || [];
    // The two payment columns are formulas already filled down the sheet;
    // only if this row has none are they added, the way the other rows have them.
    if (!String(have[7] || "").trim()) cells.H = `=SUM((G${row} * 0.5) * -1) + ((F${row} * 0.3) * -1)`;
    if (!String(have[9] || "").trim()) cells.J = `=SUM((E${row} * 0.1) * -1)`;
    await writeSheet({
      spreadsheetId,
      // a blank value (no manager on the job, say) leaves that cell as it is
      data: Object.entries(cells).filter(([, value]) => value !== "").map(([col, value]) => ({ range: `${quoted(tab)}!${col}${row}`, values: [[value]] })),
    });
    return { added: true, tab, row, ...(tabCreated ? { tabCreated: true } : {}) };
  }

  // Corrects a job's row after the job was edited in the app. The row is only
  // touched if it still holds that client (rows get moved and re-sorted by
  // hand). service: null leaves the Service cell alone (it may have been
  // rewritten by hand in shorthand).
  // -> { updated: true, tab, row } or { updated: false, reason }
  // money: false leaves Total / Service Price / Upsell alone. newCustomer /
  // newPhone rewrite the Name and Phone cells (a "(O)" style ending typed by
  // hand after the name is kept).
  async function updateJobRowNow({ tab, row, customer, service, upsells, finalPrice, money = true, newCustomer, newPhone }) {
    const spreadsheetId = process.env.FIELD_SHEET_ID || "";
    if (!spreadsheetId || !readSheet || !writeSheet) return { updated: false, reason: "The jobs sheet isn't connected." };
    const have = ((await readSheet({ spreadsheetId, range: `${quoted(tab)}!A${row}:A${row}` })) || [])[0] || [];
    const name = String(have[0] || "").trim().toLowerCase();
    const want = String(customer || "").trim().toLowerCase();
    if (!want || !name.startsWith(want)) return { updated: false, reason: `Row ${row} of ${tab} no longer holds this client, so the sheet wasn't changed. Correct it by hand.` };
    const cells = jobCells({ customer: newCustomer || customer, phone: newPhone, scheduledAt: new Date(), service: service || "", upsells, finalPrice });
    const ending = /(\s*\([^)]*\))\s*$/.exec(String(have[0] || "").slice(want.length));
    const data = [
      ...(money ? [["E", cells.E], ["F", cells.F], ["G", cells.G]] : []),
      ...(service ? [["D", cells.D]] : []),
      ...(newCustomer !== undefined ? [["A", cells.A + (ending ? ending[1] : "")], ["B", cells.B]] : []),
    ]
      .filter(([, v]) => v !== "")
      .map(([col, value]) => ({ range: `${quoted(tab)}!${col}${row}`, values: [[value]] }));
    await writeSheet({ spreadsheetId, data });
    return { updated: true, tab, row };
  }
  function updateJobRow(job) {
    const run = queue.then(() => updateJobRowNow(job));
    queue = run.catch(() => {});
    return run;
  }

  function addJobRow(job) {
    const run = queue.then(() => addJobRowNow(job));
    queue = run.catch(() => {});
    return run;
  }
  return { addJobRow, updateJobRow };
}

module.exports = { create, monthTab, tabName, jobCells, sheetDate };
