// Job reports for the field app: what the detailer recorded while doing a job
// (times, walkaround notes, checklist, photos), saved when the job is completed.
// Table: job_reports (migrations/008_job_reports.sql), pictures included. Mounted by field.js.
//
//   POST /field/reports                           the report (no pictures) -> { reportId, bookingId }
//                                                 with status "in_progress" it saves the job so far (see below)
//   DELETE /field/reports/:id/photos/:kind/:shot  takes one picture off
//   PATCH /field/reports/:id                      corrects a completed job (service, upsells, final price, notes)
//   PUT  /field/reports/:id/photos/:kind/:shot    one picture, the image as the body
//   GET  /field/reports/:id/photos/:kind/:shot    one picture back
//
// A completed job always ends up in the bookings table too: the report is
// linked to its booking, and a job that had none gets a booking row.
const express = require("express");
const { notePrice } = require("./fieldParse");
const { isVisitKey } = require("./fieldVisits");

const KINDS = ["damage", "before", "after"];
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_PHOTO_BYTES = 3 * 1024 * 1024; // the app sends about 100-400 KB each
const MAX_PHOTOS_PER_REPORT = 40;

const text = (v, max) => (v == null ? null : String(v).trim().slice(0, max) || null);
const when = (v) => {
  const t = typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(t) && t > Date.parse("2020-01-01") && t < Date.now() + 7 * 86400000 ? new Date(t) : null;
};
const whole = (v, max) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.max(0, Math.min(max, Math.round(Number(v)))) : null);
const digits = (p) => String(p || "").replace(/\D/g, "").slice(-10);
// How the bookings table holds a phone number: digits only, no brackets,
// spaces or dashes ("6465550123"), without the leading 1 of a US number.
const bookingPhone = (p) => String(p || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "") || null;

// What the first bytes say the picture is (the Content-Type alone isn't trusted).
function sniff(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length > 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

// The price history of a job: what it was booked at, every price the detailer
// quoted the client, what was charged, and later corrections. Kept in the
// report's progress (priceLog), oldest first:
//   { stage: "booked" | "quoted" | "final" | "edited", at, by, service, lines, upsells, level, total, estimate }
// The app writes the entries; they are stored as sent, within these limits.
function priceLogFrom(v) {
  if (!Array.isArray(v)) return null;
  const log = v.filter((e) => e && typeof e === "object" && !Array.isArray(e)).slice(-40);
  return JSON.stringify(log).length <= 30000 ? log : null;
}

function toReport(r) {
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  return {
    id: r.id,
    status: r.status === "in_progress" ? "in_progress" : "completed",
    progress: r.status === "in_progress" && r.progress && typeof r.progress === "object" ? r.progress : {},
    bookingId: r.booking_id,
    scheduledAt: iso(r.scheduled_at), // when the job was booked for, as the calendar had it then
    detailer: r.detailer_name || r.detailer_email || "",
    arrivedAt: iso(r.arrived_at),
    arrivedDistanceM: r.arrived_distance_m,
    arrivedOverride: r.arrived_override,
    detailingStartedAt: iso(r.detailing_started_at),
    detailingFinishedAt: iso(r.detailing_finished_at),
    completedAt: iso(r.completed_at),
    workedMinutes: r.worked_minutes,
    inspectionNotes: r.inspection_notes || "",
    checklist: Array.isArray(r.checklist) ? r.checklist : [],
    beforePhotosSkipped: r.before_photos_skipped,
    afterPhotosSkipped: r.after_photos_skipped,
    finalService: r.updated_service || null,
    upsells: Array.isArray(r.upsells) ? r.upsells : [],
    finalPrice: r.final_price == null ? null : Number(r.final_price),
    quote: r.quote == null ? null : Number(r.quote), // what the client was quoted
    priceLog: r.progress && Array.isArray(r.progress.priceLog) ? r.progress.priceLog : [],
    // the drive to the next job, worked out once when the detailer arrived (fieldTravel.js)
    travel: r.progress && r.progress.travel && typeof r.progress.travel === "object" ? r.progress.travel : null,
    editedAt: r.edited_at ? new Date(r.edited_at).toISOString() : null,
    editedBy: r.edited_by || null,
    // Once a job has been corrected in the app, the report's own copy of the
    // client, car and notes is what the app shows (the calendar still has the old ones).
    job: r.edited_at ? { customer: r.customer, phone: r.phone, address: r.address, vehicle: r.vehicle, vehicleType: r.vehicle_type, notes: r.booking_notes } : null,
    photos: Array.isArray(r.photo_list) ? r.photo_list : [],
  };
}

// sheet: { addJobRow(job) } from fieldSheet.js (optional): completed jobs are also written to the Google Sheet.
// summary: { send({ id, phone, customer, completedAt }) } from fieldSummary.js (optional): texts the client their summary link, once.
module.exports = function fieldReports({ router, pool, requireUser, bookingColumns, sheet, summary }) {
  // The reports table only exists once migration 008 has run. Until then
  // nothing here breaks the rest of the field app: reads find no reports.
  let hasTables = false;
  async function tablesReady() {
    if (hasTables) return true;
    try {
      // ready once the table has the later columns too (migrations 009 to 013)
      const r = await pool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'job_reports' AND column_name IN ('photo_list', 'final_price', 'updated_service', 'sheet_row', 'progress', 'edited_at')");
      hasTables = Boolean(r.rows[0] && r.rows[0].n === 6);
    } catch (err) {
      hasTables = false;
    }
    return hasTables;
  }

  // Reports for a set of jobs, found by job id or by booking.
  // -> { byKey: Map(job id -> report), byBooking: Map(booking id -> report) }
  async function reportsFor({ jobKeys = [], bookingIds = [] }) {
    const out = { byKey: new Map(), byBooking: new Map() };
    if (!jobKeys.length && !bookingIds.length) return out;
    try {
      if (!(await tablesReady())) return out;
      const r = await pool.query(
        `SELECT id, job_key, booking_id, detailer_email, detailer_name, arrived_at, arrived_distance_m, arrived_override,
                detailing_started_at, detailing_finished_at, completed_at, worked_minutes, inspection_notes, checklist,
                before_photos_skipped, after_photos_skipped, photo_list, updated_service, upsells, final_price, quote, status, progress, edited_at, edited_by,
                customer, phone, address, vehicle, vehicle_type, booking_notes, scheduled_at
           FROM job_reports WHERE job_key = ANY($1::text[]) OR booking_id = ANY($2::int[])`,
        [jobKeys.map(String), bookingIds.filter((n) => Number.isInteger(n))],
      );
      // (the pictures themselves, the photos column, are deliberately not read here)
      for (const row of r.rows) {
        const report = toReport(row);
        out.byKey.set(row.job_key, report);
        if (row.booking_id != null) out.byBooking.set(row.booking_id, report);
      }
    } catch (err) {
      console.error("Field reports lookup failed:", err.message);
    }
    return out;
  }

  const notSetUp = (res) => res.status(503).json({ success: false, message: "Saving job reports isn't set up on the server yet (database migrations 008 to 013)." });

  // Saves (or re-saves) the report for one job. Safe to send again: there is
  // one report per job, and one booking per report.
  //
  // With status "in_progress" it saves the job so far: the app sends it as the
  // detailer moves through the workflow, with "progress" saying where they are.
  // Nothing is written to the bookings table or the Google Sheet until the
  // job is completed, and a late in-progress save never undoes a completion.
  router.post("/reports", requireUser, async (req, res) => {
    const b = req.body || {};
    const jobKey = text(b.jobKey, 200);
    const draft = b.status === "in_progress";
    const completedAt = draft ? null : when(b.completedAt);
    if (!jobKey || (!draft && !completedAt)) return res.status(400).json({ success: false, message: "A job and its completion time are required." });
    let progress = {};
    if (draft && b.progress && typeof b.progress === "object" && !Array.isArray(b.progress) && JSON.stringify(b.progress).length <= 20000) progress = b.progress;
    if (!(await tablesReady())) return notSetUp(res);

    const startedAt = when(b.detailingStartedAt);
    const scheduledAt = when(b.scheduledAt);
    // The price: the booking's when the app had one, otherwise the last "$200"
    // style amount written in the service line of the calendar note.
    // (a website booking's note has an estimate between two amounts, which is not a quote)
    const priced = notePrice(b.service).total;
    const quote = Number.isFinite(Number(b.quote)) && b.quote !== null && b.quote !== "" ? Math.min(1e6, Math.max(0, Number(b.quote))) : priced;
    const checklist = (Array.isArray(b.checklist) ? b.checklist : []).slice(0, 100).map((c) => ({
      section: text(c && c.section, 80) || "",
      task: text(c && c.task, 200) || "",
      done: Boolean(c && c.done),
    })).filter((c) => c.task);
    const price = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.min(1e6, Math.max(0, Math.round(Number(v) * 100) / 100)) : null);
    const finalPrice = price(b.finalPrice);
    const finalService = text(b.finalService, 300);
    const upsells = (Array.isArray(b.upsells) ? b.upsells : []).slice(0, 30)
      .map((u) => ({ name: text(u && u.name, 200), price: price(u && u.price) }))
      .filter((u) => u.name && u.price != null);
    const job = {
      customer: text(b.customer, 200), phone: text(b.phone, 40), address: text(b.address, 400),
      vehicle: text(b.vehicle, 200), vehicleType: text(b.vehicleType, 80), service: text(b.service, 300),
    };

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const cols = await bookingColumns();
      const existing = (await client.query("SELECT id, booking_id, status, progress FROM job_reports WHERE job_key = $1 FOR UPDATE", [jobKey])).rows[0];
      if (draft && existing && existing.status !== "in_progress") {
        await client.query("ROLLBACK"); // already completed: keep it
        return res.json({ success: true, reportId: existing.id, bookingId: existing.booking_id, completed: true });
      }

      // The booking this job belongs to: the one already linked, the one the
      // app knows about, the one made for this calendar event, or one at the
      // same time (or same day and phone). Otherwise the job is added.
      const exists = async (id) => (Number.isInteger(id) && (await client.query("SELECT 1 FROM bookings WHERE id = $1", [id])).rowCount ? id : null);
      let bookingId = existing ? await exists(existing.booking_id) : null;
      const m = /^booking-(\d+)$/.exec(jobKey);
      if (!bookingId) bookingId = await exists(m ? Number(m[1]) : Number.isInteger(b.bookingId) ? b.bookingId : null);
      if (!bookingId && cols.includes("google_event_id") && !m) {
        const r = await client.query("SELECT id FROM bookings WHERE google_event_id = $1 ORDER BY id LIMIT 1", [jobKey]);
        if (r.rowCount) bookingId = r.rows[0].id;
      }
      if (!bookingId && scheduledAt) {
        const r = await client.query(
          `SELECT id, phone, date_time FROM bookings
            WHERE date_time >= $1::timestamptz - interval '1 day' AND date_time <= $1::timestamptz + interval '1 day'`,
          [scheduledAt],
        );
        const nyDay = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
        const hit =
          r.rows.find((x) => Math.round(new Date(x.date_time) / 60000) === Math.round(scheduledAt / 60000)) ||
          (digits(job.phone).length === 10 && r.rows.find((x) => digits(x.phone) === digits(job.phone) && nyDay(x.date_time) === nyDay(scheduledAt)));
        if (hit) bookingId = hit.id;
      }
      // What the bookings table says was done: the service (the corrected one
      // if it was changed) with each upsell added on the end, e.g.
      // "Interior Gold + Pet hair removal". An upsell already in the text
      // isn't added again, so saving twice doesn't repeat it.
      const withUpsells = (base) =>
        upsells.reduce((s, u) => (s.toLowerCase().includes(u.name.toLowerCase()) ? s : s ? `${s} + ${u.name}` : u.name), String(base || "").trim());
      // When the client was texted their summary link. Kept in the completed
      // report's progress, so saving the job again never texts them twice.
      const summaryTextAt = (existing && existing.status === "completed" && existing.progress && existing.progress.summaryTextAt) || null;
      // A completed report keeps two things in progress: that, and the price
      // history (the one sent now, or else the one already saved).
      if (!draft) {
        const priceLog = priceLogFrom(b.priceLog) || (existing && existing.progress && priceLogFrom(existing.progress.priceLog)) || [];
        progress = { ...(summaryTextAt ? { summaryTextAt } : {}), ...(priceLog.length ? { priceLog } : {}) };
      }
      // The drive to the next job is worked out by the server (fieldTravel.js) and
      // kept in progress.travel: whatever the app sends, the saved one stays.
      delete progress.travel;
      if (existing && existing.progress && existing.progress.travel) progress.travel = existing.progress.travel;
      let bookingAdded = false;
      let bookingOriginalService = null; // what the booking's service read before this job changed it
      if (draft) {
        // not finished yet: the bookings table is left alone
      } else if (bookingId) {
        // The job's own booking is brought up to date with what was done and charged.
        const cur = (await client.query("SELECT service FROM bookings WHERE id = $1 FOR UPDATE", [bookingId])).rows[0];
        const before = existing && (await client.query("SELECT booking_original_service FROM job_reports WHERE id = $1", [existing.id])).rows[0].booking_original_service;
        bookingOriginalService = before || cur.service || null;
        const service = withUpsells(finalService || bookingOriginalService || job.service) || null;
        await client.query("UPDATE bookings SET service = $2, total = COALESCE($3, total) WHERE id = $1", [bookingId, service, finalPrice]);
      } else {
        // A booking added here records what was actually done and charged.
        // service_price is the booked price; total is what the client paid.
        const fields = { name: job.customer || "Client", phone: bookingPhone(job.phone), date_time: scheduledAt || completedAt, service: withUpsells(finalService || job.service) || null, service_price: quote != null ? quote : finalPrice, total: finalPrice != null ? finalPrice : quote, car_type: job.vehicle || job.vehicleType, address: job.address };
        // (a next-visit id is not a calendar event id: fieldVisits.js)
        if (cols.includes("google_event_id") && !m && !isVisitKey(jobKey)) fields.google_event_id = jobKey;
        const names = Object.keys(fields).filter((c) => c === "name" || cols.includes(c));
        const r = await client.query(
          `INSERT INTO bookings (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
          names.map((c) => fields[c]),
        );
        bookingId = r.rows[0].id;
        bookingAdded = true;
      }

      const values = [
        jobKey, bookingId, req.fieldUser.email, req.fieldUser.name || null,
        job.customer, job.phone, job.address, job.vehicle, job.vehicleType, job.service, quote, scheduledAt,
        when(b.arrivedAt), whole(b.arrivedDistanceM, 5e7), Boolean(b.arrivedOverride),
        startedAt, when(b.detailingFinishedAt), completedAt,
        startedAt && completedAt ? Math.max(1, Math.round((completedAt - startedAt) / 60000)) : null,
        text(b.bookingNotes, 5000), text(b.inspectionNotes, 5000), JSON.stringify(checklist),
        whole(b.beforePhotosSkipped, 100), whole(b.afterPhotosSkipped, 100),
        finalService, JSON.stringify(upsells), finalPrice, text(b.manager, 120),
        draft ? "in_progress" : "completed", JSON.stringify(progress), bookingOriginalService,
      ];
      const saved = await client.query(
        `INSERT INTO job_reports (job_key, booking_id, detailer_email, detailer_name, customer, phone, address, vehicle, vehicle_type, booked_service, quote, scheduled_at,
                                  arrived_at, arrived_distance_m, arrived_override, detailing_started_at, detailing_finished_at, completed_at, worked_minutes,
                                  booking_notes, inspection_notes, checklist, before_photos_skipped, after_photos_skipped,
                                  updated_service, upsells, final_price, manager, status, progress, booking_original_service)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::jsonb,$23,$24,$25,$26::jsonb,$27,$28,$29,$30::jsonb,$31)
         ON CONFLICT (job_key) DO UPDATE SET
           booking_id = EXCLUDED.booking_id, detailer_email = EXCLUDED.detailer_email, detailer_name = EXCLUDED.detailer_name,
           customer = EXCLUDED.customer, phone = EXCLUDED.phone, address = EXCLUDED.address, vehicle = EXCLUDED.vehicle,
           vehicle_type = EXCLUDED.vehicle_type, quote = EXCLUDED.quote, -- booked_service is kept as first saved
           scheduled_at = EXCLUDED.scheduled_at,
           arrived_at = EXCLUDED.arrived_at, arrived_distance_m = EXCLUDED.arrived_distance_m, arrived_override = EXCLUDED.arrived_override,
           detailing_started_at = EXCLUDED.detailing_started_at, detailing_finished_at = EXCLUDED.detailing_finished_at,
           completed_at = EXCLUDED.completed_at, worked_minutes = EXCLUDED.worked_minutes, booking_notes = EXCLUDED.booking_notes,
           inspection_notes = EXCLUDED.inspection_notes, checklist = EXCLUDED.checklist,
           before_photos_skipped = EXCLUDED.before_photos_skipped, after_photos_skipped = EXCLUDED.after_photos_skipped,
           updated_service = EXCLUDED.updated_service, upsells = EXCLUDED.upsells, final_price = EXCLUDED.final_price, manager = EXCLUDED.manager, status = EXCLUDED.status, progress = EXCLUDED.progress,
           booking_original_service = COALESCE(job_reports.booking_original_service, EXCLUDED.booking_original_service), updated_at = now()
         RETURNING id, booked_service, sheet_tab, sheet_row`,
        values,
      );
      await client.query("COMMIT");

      // The job also goes on the Google Sheet, once. If that fails the report
      // is still saved; the app shows the reason and sending it again retries.
      const rep = saved.rows[0];
      if (draft) return res.json({ success: true, reportId: rep.id, bookingId, draft: true });
      let sheetResult = rep.sheet_row ? { added: true, tab: rep.sheet_tab, row: rep.sheet_row, already: true } : { added: false, reason: "The jobs sheet isn't connected." };
      if (!rep.sheet_row && sheet) {
        try {
          sheetResult = await sheet.addJobRow({
            customer: job.customer, phone: job.phone, scheduledAt: scheduledAt || completedAt,
            service: finalService || rep.booked_service || job.service, upsells, finalPrice, quote,
            detailer: req.fieldUser.name || req.fieldUser.email, manager: text(b.manager, 120),
          });
          if (sheetResult.added) {
            await pool.query("UPDATE job_reports SET sheet_tab = $2, sheet_row = $3, sheet_added_at = now() WHERE id = $1", [rep.id, sheetResult.tab, sheetResult.row]);
          }
        } catch (err) {
          console.error("Adding the job to the sheet failed:", err.message);
          const denied = err.code === 403 || err.code === 404;
          sheetResult = { added: false, reason: denied ? "The sheet can't be edited. Share it with the API's Google service account as an Editor." : "The sheet couldn't be reached." };
        }
      }
      // The client gets a link to their job summary by text, once. If it
      // can't be sent the report is still saved, and saving again retries.
      //
      // TURNED OFF FOR NOW: completing a job does not text the client.
      // To turn it back on, delete the line marked OFF and uncomment the block under it.
      let summaryText = summaryTextAt ? { sent: true, already: true } : { sent: false, reason: "Summary texts are turned off for now." }; // OFF
      // let summaryText = summaryTextAt ? { sent: true, already: true } : { sent: false, reason: "Texting isn't set up." };
      // if (!summaryTextAt && summary) {
      //   summaryText = await summary.send({ id: rep.id, phone: job.phone, customer: job.customer, completedAt });
      //   if (summaryText.sent) {
      //     await pool
      //       .query("UPDATE job_reports SET progress = COALESCE(progress, '{}'::jsonb) || jsonb_build_object('summaryTextAt', now()) WHERE id = $1", [rep.id])
      //       .catch((err) => console.error("Noting the summary text failed:", err.message));
      //   }
      // }
      res.json({ success: true, reportId: rep.id, bookingId, bookingAdded, sheet: sheetResult, summaryText });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Saving field report failed:", err.message);
      res.status(500).json({ success: false, message: "Could not save the job report." });
    } finally {
      client.release();
    }
  });

  // One picture. Sending the same kind + shot again replaces it (a retake, or a retry).
  router.put(
    "/reports/:id/photos/:kind/:shot",
    requireUser,
    express.raw({ type: IMAGE_TYPES, limit: MAX_PHOTO_BYTES }),
    async (req, res) => {
      const id = Number(req.params.id);
      const { kind } = req.params;
      const shot = String(req.params.shot || "");
      if (!Number.isInteger(id) || !KINDS.includes(kind) || !/^[\w.-]{1,80}$/.test(shot)) {
        return res.status(400).json({ success: false, message: "That isn't a photo slot." });
      }
      const mime = Buffer.isBuffer(req.body) ? sniff(req.body) : null;
      if (!mime) return res.status(415).json({ success: false, message: "Send the photo as a JPEG, PNG or WebP image." });
      if (!(await tablesReady())) return notSetUp(res);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const row = (await client.query("SELECT photo_list FROM job_reports WHERE id = $1 FOR UPDATE", [id])).rows[0];
        if (!row) {
          await client.query("ROLLBACK");
          return res.status(404).json({ success: false, message: "No such job report." });
        }
        const others = (Array.isArray(row.photo_list) ? row.photo_list : []).filter((p) => !(p.kind === kind && p.shot === shot));
        if (others.length >= MAX_PHOTOS_PER_REPORT) {
          await client.query("ROLLBACK");
          return res.status(409).json({ success: false, message: "This job already has the most photos it can hold." });
        }
        await client.query(
          `UPDATE job_reports
              SET photos = photos || jsonb_build_object($2::text, jsonb_build_object('mime', $3::text, 'data', $4::text)),
                  photo_list = $5::jsonb, updated_at = now()
            WHERE id = $1`,
          [id, `${kind}/${shot}`, mime, req.body.toString("base64"), JSON.stringify([...others, { kind, shot }])],
        );
        await client.query("COMMIT");
        res.json({ success: true });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        console.error("Saving field photo failed:", err.message);
        res.status(500).json({ success: false, message: "Could not save the photo." });
      } finally {
        client.release();
      }
    },
  );

  // Corrects a completed job. Anything on its summary can be sent: the client
  // (customer, phone, address), the car (vehicle, vehicleType), the service
  // that was done, the upsells, the final price, the notes (bookingNotes,
  // inspectionNotes), the checklist and the times (detailingStartedAt,
  // completedAt). Only what is sent is changed. The job's booking and its row
  // on the Google Sheet are corrected to match. Pictures are changed with the
  // photo routes below.
  router.patch("/reports/:id", requireUser, async (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    if (!Number.isInteger(id)) return res.status(404).json({ success: false, message: "No such job report." });
    if (!(await tablesReady())) return notSetUp(res);
    const price = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Math.min(1e6, Math.max(0, Math.round(Number(v) * 100) / 100)) : null);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const cur = (await client.query(
        `SELECT id, status, booking_id, customer, phone, address, vehicle, vehicle_type, booking_notes, checklist, detailing_started_at, completed_at,
                booked_service, updated_service, upsells, final_price, inspection_notes, booking_original_service, sheet_tab, sheet_row
           FROM job_reports WHERE id = $1 FOR UPDATE`,
        [id],
      )).rows[0];
      if (!cur) {
        await client.query("ROLLBACK");
        return res.status(404).json({ success: false, message: "No such job report." });
      }
      if (cur.status !== "completed") {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, message: "This job isn't completed yet." });
      }
      const oldUpsells = Array.isArray(cur.upsells) ? cur.upsells : [];
      let updatedService = cur.updated_service;
      if ("finalService" in b) {
        const s = text(b.finalService, 300);
        updatedService = s && s !== cur.booked_service ? s : null; // the same as booked means "not changed"
      }
      const upsells = "upsells" in b
        ? (Array.isArray(b.upsells) ? b.upsells : []).slice(0, 30).map((u) => ({ name: text(u && u.name, 200), price: price(u && u.price) })).filter((u) => u.name && u.price != null)
        : oldUpsells;
      let finalPrice = cur.final_price == null ? null : Number(cur.final_price);
      if ("finalPrice" in b) {
        finalPrice = price(b.finalPrice);
        if (finalPrice == null) {
          await client.query("ROLLBACK");
          return res.status(400).json({ success: false, message: "Write the final price charged." });
        }
      }
      const notes = "inspectionNotes" in b ? text(b.inspectionNotes, 5000) : cur.inspection_notes;
      const bad = async (message) => {
        await client.query("ROLLBACK");
        return res.status(400).json({ success: false, message });
      };
      const customer = "customer" in b ? text(b.customer, 200) : cur.customer;
      if (!customer) return bad("The client's name can't be empty.");
      const phone = "phone" in b ? text(b.phone, 40) : cur.phone;
      const address = "address" in b ? text(b.address, 400) : cur.address;
      const vehicle = "vehicle" in b ? text(b.vehicle, 200) : cur.vehicle;
      const vehicleType = "vehicleType" in b ? text(b.vehicleType, 80) : cur.vehicle_type;
      const bookingNotes = "bookingNotes" in b ? text(b.bookingNotes, 5000) : cur.booking_notes;
      const checklist = "checklist" in b
        ? (Array.isArray(b.checklist) ? b.checklist : []).slice(0, 100).map((c) => ({ section: text(c && c.section, 80) || "", task: text(c && c.task, 200) || "", done: Boolean(c && c.done) })).filter((c) => c.task)
        : cur.checklist;
      const startedAt = "detailingStartedAt" in b ? when(b.detailingStartedAt) : cur.detailing_started_at;
      const completedAt = "completedAt" in b ? when(b.completedAt) : cur.completed_at;
      if (!completedAt) return bad("The finish time isn't a valid time.");
      if ("detailingStartedAt" in b && !startedAt) return bad("The start time isn't a valid time.");
      if (startedAt && new Date(completedAt) <= new Date(startedAt)) return bad("The finish time must be after the start time.");
      const workedMinutes = startedAt ? Math.max(1, Math.round((new Date(completedAt) - new Date(startedAt)) / 60000)) : null;
      const clientChanged = customer !== cur.customer || phone !== cur.phone || address !== cur.address || (vehicle || vehicleType) !== (cur.vehicle || cur.vehicle_type);
      const serviceChanged = updatedService !== cur.updated_service || JSON.stringify(upsells.map((u) => u.name)) !== JSON.stringify(oldUpsells.map((u) => u.name));
      const moneyChanged = finalPrice !== (cur.final_price == null ? null : Number(cur.final_price)) || JSON.stringify(upsells) !== JSON.stringify(oldUpsells);

      await client.query(
        `UPDATE job_reports SET updated_service = $2, upsells = $3::jsonb, final_price = $4, inspection_notes = $5, edited_at = now(), edited_by = $6,
                customer = $7, phone = $8, address = $9, vehicle = $10, vehicle_type = $11, booking_notes = $12, checklist = $13::jsonb,
                detailing_started_at = $14, completed_at = $15, worked_minutes = $16, updated_at = now()
          WHERE id = $1`,
        [id, updatedService, JSON.stringify(upsells), finalPrice, notes, req.fieldUser.name || req.fieldUser.email,
          customer, phone, address, vehicle, vehicleType, bookingNotes, JSON.stringify(checklist), startedAt, completedAt, workedMinutes],
      );
      // A correction to the service or the money goes on the price history too.
      if (serviceChanged || moneyChanged) {
        const entry = { stage: "edited", at: Date.now(), by: req.fieldUser.name || req.fieldUser.email, service: updatedService || cur.booked_service || "", upsells, total: finalPrice };
        await client.query(
          `UPDATE job_reports SET progress = jsonb_set(COALESCE(progress, '{}'::jsonb), '{priceLog}', (COALESCE(progress->'priceLog', '[]'::jsonb) || $2::jsonb)) WHERE id = $1`,
          [id, JSON.stringify([entry])],
        );
      }
      if (cur.booking_id != null && clientChanged) {
        const cols = await bookingColumns();
        const set = { name: customer, phone: bookingPhone(phone), address, car_type: vehicle || vehicleType };
        const names = Object.keys(set).filter((c) => cols.includes(c));
        if (names.length) {
          await client.query(`UPDATE bookings SET ${names.map((c, i) => `${c} = $${i + 2}`).join(", ")} WHERE id = $1`, [cur.booking_id, ...names.map((c) => set[c])]);
        }
      }
      const add = (base) => upsells.reduce((s, u) => (s.toLowerCase().includes(u.name.toLowerCase()) ? s : s ? `${s} + ${u.name}` : u.name), String(base || "").trim());
      if (cur.booking_id != null && (serviceChanged || moneyChanged)) {
        // Rebuilt from what the booking said before the app touched it, so a
        // removed upsell or an undone service change really goes away.
        await client.query("UPDATE bookings SET service = COALESCE($2, service), total = COALESCE($3, total) WHERE id = $1", [
          cur.booking_id,
          serviceChanged ? add(updatedService || cur.booking_original_service || cur.booked_service) || null : null,
          finalPrice,
        ]);
      }
      await client.query("COMMIT");

      let sheetResult = null;
      const nameOrPhoneChanged = customer !== cur.customer || phone !== cur.phone;
      if (cur.sheet_row && sheet && (serviceChanged || moneyChanged || nameOrPhoneChanged)) {
        try {
          sheetResult = await sheet.updateJobRow({
            tab: cur.sheet_tab, row: cur.sheet_row, customer: cur.customer,
            service: serviceChanged ? updatedService || cur.booked_service : null, upsells, finalPrice,
            money: moneyChanged, ...(nameOrPhoneChanged ? { newCustomer: customer, newPhone: phone } : {}),
          });
        } catch (err) {
          console.error("Correcting the sheet row failed:", err.message);
          sheetResult = { updated: false, reason: "The sheet couldn't be reached. Correct the row by hand." };
        }
      }
      const fresh = (await pool.query(
        `SELECT id, job_key, booking_id, detailer_email, detailer_name, arrived_at, arrived_distance_m, arrived_override,
                detailing_started_at, detailing_finished_at, completed_at, worked_minutes, inspection_notes, checklist,
                before_photos_skipped, after_photos_skipped, photo_list, updated_service, upsells, final_price, quote, status, progress, edited_at, edited_by,
                customer, phone, address, vehicle, vehicle_type, booking_notes
           FROM job_reports WHERE id = $1`, [id])).rows[0];
      res.json({ success: true, report: toReport(fresh), sheet: sheetResult });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Correcting field report failed:", err.message);
      res.status(500).json({ success: false, message: "Could not save the changes." });
    } finally {
      client.release();
    }
  });

  // Takes one picture off a report (a damage photo the detailer removed).
  router.delete("/reports/:id/photos/:kind/:shot", requireUser, async (req, res) => {
    const id = Number(req.params.id);
    const { kind, shot } = req.params;
    if (!Number.isInteger(id) || !KINDS.includes(kind)) return res.status(404).json({ success: false, message: "No such photo." });
    if (!(await tablesReady())) return notSetUp(res);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const row = (await client.query("SELECT photo_list FROM job_reports WHERE id = $1 FOR UPDATE", [id])).rows[0];
      if (row) {
        const left = (Array.isArray(row.photo_list) ? row.photo_list : []).filter((p) => !(p.kind === kind && p.shot === shot));
        await client.query("UPDATE job_reports SET photos = photos - $2::text, photo_list = $3::jsonb, updated_at = now() WHERE id = $1", [id, `${kind}/${shot}`, JSON.stringify(left)]);
      }
      await client.query("COMMIT");
      res.json({ success: true });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Removing field photo failed:", err.message);
      res.status(500).json({ success: false, message: "Could not remove the photo." });
    } finally {
      client.release();
    }
  });

  router.get("/reports/:id/photos/:kind/:shot", requireUser, async (req, res) => {
    const id = Number(req.params.id);
    const none = () => res.status(404).json({ success: false, message: "No such photo." });
    if (!Number.isInteger(id) || !KINDS.includes(req.params.kind)) return none();
    try {
      if (!(await tablesReady())) return none();
      // Pulls just this one picture out of the row.
      const r = await pool.query("SELECT photos -> $2::text AS p FROM job_reports WHERE id = $1", [id, `${req.params.kind}/${req.params.shot}`]);
      const p = r.rows[0] && r.rows[0].p;
      if (!p || !IMAGE_TYPES.includes(p.mime)) return none();
      res.set({ "Content-Type": p.mime, "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline" });
      res.send(Buffer.from(p.data, "base64"));
    } catch (err) {
      console.error("Reading field photo failed:", err.message);
      res.status(500).json({ success: false, message: "Could not load the photo." });
    }
  });

  return { reportsFor };
};
