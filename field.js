// Field app API: sign-in for detailers and their jobs from the Google Calendar.
// See FIELD_APP.md for setup.
//
//   POST /field/login   { email, password }        -> { token, user, expiresAt }
//   GET  /field/jobs    Authorization: Bearer ...  -> { jobs: [...] }
//   GET  /field/geocode?address=... or ?link=...  (signed in)  -> { found, lat, lng }
//   GET  /field/sheet   (signed in)                 -> { configured, headers, rows }
//   GET  /field/history?from=YYYY-MM-DD (signed in) -> { jobs: [...] } past bookings from the database
//   POST /field/reports ...                         a completed job's report and photos (fieldReports.js)
//   GET  /field/sales/...                           the Sales Desk, for sales reps (sales/index.js)
//
// Roles: every FIELD_USERS entry may carry "role": "detailer" (the default),
// "sales" or "admin". A sales rep only reaches /field/sales/...; a detailer
// reaches everything else; an admin reaches both.
//
// Jobs carry client names, phone numbers and addresses, so /field/jobs is
// never public: it needs a token from /field/login.
const express = require("express");
const crypto = require("crypto");
const { parseDescription, vehicleType, formatPhone, isJobTitle, hasJobTitle, notePrice } = require("./fieldParse");
const fieldSheet = require("./fieldSheet");
const { nextVisitKey } = require("./fieldVisits");
const fieldText = require("./fieldText");

const TOKEN_HOURS = Number(process.env.FIELD_TOKEN_HOURS) || 12;
const MAX_FAILS = 8; // failed sign-ins allowed per email + address ...
const FAIL_WINDOW_MS = 15 * 60 * 1000; // ... in this long
const DAY_MS = 24 * 60 * 60 * 1000;

const ROLES = ["detailer", "sales", "admin"];
// Anything unknown or missing is a detailer, as every account was before roles.
const roleOf = (u) => (ROLES.includes(String((u && u.role) || "").toLowerCase()) ? String(u.role).toLowerCase() : "detailer");

function loadUsers() {
  try {
    const list = JSON.parse(process.env.FIELD_USERS || "[]");
    return Array.isArray(list) ? list.filter((u) => u && u.email && u.salt && u.hash).map((u) => ({ ...u, role: roleOf(u) })) : [];
  } catch (err) {
    console.error("FIELD_USERS is not valid JSON; field sign-in is disabled.");
    return [];
  }
}

const hashPassword = (password, salt) => crypto.scryptSync(String(password), salt, 32).toString("hex");

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const b64 = (s) => Buffer.from(s).toString("base64url");
const sign = (body, secret) => crypto.createHmac("sha256", secret).update(body).digest("base64url");

function makeToken(user, secret) {
  const exp = Date.now() + TOKEN_HOURS * 60 * 60 * 1000;
  const body = b64(JSON.stringify({ e: user.email, n: user.name, exp }));
  return { token: `${body}.${sign(body, secret)}`, exp };
}

function readToken(token, secret) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig || !safeEqual(sig, sign(body, secret))) return null;
  try {
    const data = JSON.parse(Buffer.from(body, "base64url").toString());
    return data.exp > Date.now() ? data : null;
  } catch (err) {
    return null;
  }
}

// Calendar descriptions typed in Google Calendar can contain HTML.
function plainText(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// The booking row (website bookings) wins where it has a value; the rest is
// read out of the event's description (see fieldParse.js).
// A calendar location is sometimes a maps link (Apple Maps "place" links carry
// the typed address and the exact point). -> { address, coords, mapUrl }
function readLocation(location) {
  const text = String(location || "").trim();
  if (!/^https?:\/\/\S+$/i.test(text)) return { address: text || null, coords: null, mapUrl: null };
  let address = null;
  let coords = null;
  try {
    const q = new URL(text).searchParams;
    address = (q.get("address") || q.get("daddr") || q.get("destination") || "").replace(/\s+/g, " ").trim() || null;
    const m = /^(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)$/.exec(q.get("coordinate") || q.get("ll") || q.get("sll") || "");
    if (m) coords = { lat: Number(m[1]), lng: Number(m[2]) };
    if (address && /^-?\d+\.\d+,\s*-?\d+\.\d+$/.test(address)) address = null; // a bare point, not an address
  } catch (err) {
    // not a readable link: keep it as a link only
  }
  return { address, coords, mapUrl: text };
}

function toJob(event, booking) {
  const num = (v) => (v == null ? null : Number(v));
  const b = booking || {};
  const p = parseDescription(plainText(event.description));
  const loc = readLocation(event.location);
  // The service and its price are read from the calendar note: that is what
  // gets corrected when a job changes. The booking's own are only used when
  // the note says nothing.
  const noted = notePrice(p.service);
  const fromNote = noted.total != null || noted.range != null;
  return {
    id: event.id,
    bookingId: booking ? booking.id : null,
    start: new Date(event.start.dateTime).toISOString(),
    end: new Date(event.end.dateTime).toISOString(),
    title: event.summary || "",
    customer: b.name || p.customer || null,
    phone: formatPhone(b.phone) || b.phone || p.phone || null,
    altPhones: p.altPhones,
    address: b.address || loc.address || p.address || null,
    coords: b.address ? null : loc.coords, // exact point, when the location was a maps link
    mapUrl: b.address ? null : loc.mapUrl,
    vehicle: p.vehicle || b.car_type || null,
    vehicleType: p.vehicleType || vehicleType(b.car_type),
    service: p.service || b.service || null,
    comments: p.comments,
    timeNotes: p.timeNotes,
    otherNotes: p.other,
    salesRep: p.salesRep,
    manager: p.manager,
    detailers: p.detailers,
    servicePrice: fromNote ? noted.total : booking ? num(booking.service_price) : null,
    total: fromNote ? noted.total : booking ? num(booking.total) : null,
    priceRange: noted.range, // a website booking's estimate, [low, high]
    bookingStatus: booking ? booking.status : null,
    description: p.text, // without the booking tool's footer and its reschedule/cancel links
  };
}

// deps: { pool, listEvents(params) -> Promise<{ data: { items, nextPageToken } }>,
//         geocode(address) -> Promise<{ lat, lng } | null>  (optional) }
//         readSheet({ spreadsheetId, range }) -> Promise<string[][]>  (optional)
//         listSheetTabs({ spreadsheetId }) -> Promise<string[]>       (optional)
//         writeSheet({ spreadsheetId, data: [{ range, values }] })    (optional: completed jobs are added to the sheet)
//         copySheetTab({ spreadsheetId, from, title })                (optional: a new month's tab is copied from "Template") }
module.exports = function fieldRouter({ pool, listEvents, geocode = require("./fieldGeocode"), resolveMapLink = require("./fieldGeocode").resolveMapLink, readSheet, listSheetTabs, writeSheet, copySheetTab, traffic, textSender }) {
  const router = express.Router();
  const secret = process.env.FIELD_TOKEN_SECRET || "";
  const users = loadUsers();
  const ready = secret.length >= 32 && users.length > 0;
  if (!ready) console.warn("Field app API is off: set FIELD_TOKEN_SECRET (32+ characters) and FIELD_USERS.");

  const fails = new Map(); // "email|ip" -> { count, resetAt }

  // Which columns the bookings table really has. Databases that haven't had
  // the later migrations run (002 adds status, google_event_id...) still work:
  // queries only name the columns that exist. Checked once, then remembered.
  const WANTED = ["id", "name", "phone", "date_time", "service", "service_price", "total", "car_type", "address", "zipcode", "status", "google_event_id"];
  let bookingCols = null;
  async function bookingColumns() {
    if (bookingCols) return bookingCols;
    try {
      const r = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'bookings'");
      const have = new Set(r.rows.map((x) => x.column_name));
      if (have.size) bookingCols = WANTED.filter((c) => have.has(c));
    } catch (err) {
      // couldn't check: assume the full set
    }
    return bookingCols || WANTED;
  }

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!ready) return res.status(503).json({ success: false, message: "Field app sign-in is not set up." });
    next();
  });

  router.post("/login", (req, res) => {
    const email = String((req.body && req.body.email) || "").trim().toLowerCase();
    const password = String((req.body && req.body.password) || "");
    if (!email || !password) return res.status(400).json({ success: false, message: "Email and password are required." });

    const key = `${email}|${req.ip}`;
    const now = Date.now();
    for (const [k, v] of fails) if (v.resetAt <= now) fails.delete(k);
    const entry = fails.get(key);
    if (entry && entry.count >= MAX_FAILS) {
      res.set("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ success: false, message: "Too many attempts. Try again in a few minutes." });
    }

    const user = users.find((u) => String(u.email).toLowerCase() === email);
    // Hash even when the email is unknown so both cases take the same time.
    const hash = hashPassword(password, user ? user.salt : "no-such-user");
    if (!user || !safeEqual(hash, user.hash)) {
      fails.set(key, { count: (entry ? entry.count : 0) + 1, resetAt: entry ? entry.resetAt : now + FAIL_WINDOW_MS });
      return res.status(401).json({ success: false, message: "Incorrect email or password." });
    }
    fails.delete(key);
    const { token, exp } = makeToken(user, secret);
    res.json({ success: true, token, expiresAt: new Date(exp).toISOString(), user: { email: user.email, name: user.name || "", role: user.role } });
  });

  function requireUser(req, res, next) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    const data = m && readToken(m[1], secret);
    // A removed user's token stops working as soon as FIELD_USERS changes.
    const user = data && users.find((u) => String(u.email).toLowerCase() === data.e);
    if (!user) return res.status(401).json({ success: false, message: "Sign in again." });
    // The role is read from FIELD_USERS on every request, not from the token,
    // so changing someone's role takes effect at once.
    req.fieldUser = { email: data.e, name: data.n, role: user.role };
    // A sales rep sees the Sales Desk only: no job reports, photos, checklists,
    // texting or anything else the detailers' app does.
    if (user.role === "sales" && !req.path.startsWith("/sales/")) {
      return res.status(403).json({ success: false, message: "Your account can't do that." });
    }
    next();
  }
  const requireRole = (...roles) => (req, res, next) =>
    roles.includes(req.fieldUser && req.fieldUser.role) ? next() : res.status(403).json({ success: false, message: "Your account can't open this." });

  // Reports saved from the field app when a job is completed (its own file).
  const texter = textSender || fieldText.create();
  // The client's job summary: a page anyone with the link can open (no sign-in).
  const summary = require("./fieldSummary")({ pool, secret, texter });
  router.get("/summary/:token", summary.show);
  const { reportsFor } = require("./fieldReports")({ router, pool, requireUser, bookingColumns, summary, sheet: fieldSheet.create({ readSheet, listSheetTabs, writeSheet, copySheetTab }) });

  // Jobs between ?from and ?to (YYYY-MM-DD). Default: 45 days back to 60 days ahead.
  const places = require("./fieldPlaces")({ pool, geocode, resolveMapLink });

  router.get("/jobs", requireUser, async (req, res) => {
    const now = Date.now();
    const parse = (v, fallback) => {
      const t = /^\d{4}-\d{2}-\d{2}$/.test(v || "") ? Date.parse(`${v}T00:00:00Z`) : NaN;
      return Number.isNaN(t) ? fallback : t;
    };
    const from = parse(req.query.from, now - 45 * DAY_MS);
    const to = parse(req.query.to, now + 60 * DAY_MS) + DAY_MS;
    if (to <= from || to - from > 200 * DAY_MS) {
      return res.status(400).json({ success: false, message: "Pick a range of 200 days or less." });
    }

    try {
      const { jobs, bookingDetails } = await calendar(from, to);
      res.json({ success: true, bookingDetails, jobs });
    } catch (err) {
      console.error("Error loading field jobs:", err.message);
      res.status(502).json({ success: false, message: "Could not load jobs from the calendar." });
    }
  });

  // The jobs on the calendar between two moments (ms), with their booking,
  // report and saved map position. Shared by the detailers' job list above and
  // the Sales Desk. -> { jobs, bookingDetails, events (every calendar entry in the range) }
  async function calendar(from, to) {
    {
      const events = [];
      let pageToken;
      do {
        const page = await listEvents({
          timeMin: new Date(from).toISOString(),
          timeMax: new Date(to).toISOString(),
          singleEvents: true,
          orderBy: "startTime",
          maxResults: 2500,
          pageToken,
        });
        events.push(...(page.data.items || []));
        pageToken = page.data.nextPageToken;
      } while (pageToken && events.length < 10000);

      // All-day entries, cancelled events, meetings and blocked time are not jobs.
      const timed = events.filter(
        (e) => e.status !== "cancelled" && e.start && e.start.dateTime && e.end && e.end.dateTime && isJobTitle(e.summary),
      );

      // If the database can't be reached the calendar still comes through,
      // just without the booking details (bookingDetails: false).
      const byEvent = new Map();
      let bookingDetails = true;
      if (timed.length) {
        try {
          const cols = await bookingColumns();
          // Without google_event_id (migration 002 not run) bookings can't be tied to events.
          if (cols.includes("google_event_id")) {
            const result = await pool.query(`SELECT ${cols.join(", ")} FROM bookings WHERE google_event_id = ANY($1)`, [timed.map((e) => e.id)]);
            for (const row of result.rows) byEvent.set(row.google_event_id, row);
          }
        } catch (err) {
          bookingDetails = false;
          console.error("Field jobs: bookings lookup failed:", err.message);
        }
      }
      // Keep an event when its title says it's a job, or it has a booking, or
      // its description names a car or a service. Other entries are personal.
      let jobs = timed
        .map((e) => toJob(e, byEvent.get(e.id)))
        .filter((j) => hasJobTitle(j.title) || j.bookingId || j.vehicle || j.service);
      // A job with a saved report was completed in the field app.
      const reports = await reportsFor({ jobKeys: jobs.map((j) => j.id), bookingIds: jobs.map((j) => j.bookingId).filter(Boolean) });
      for (const j of jobs) j.report = reports.byKey.get(j.id) || reports.byBooking.get(j.bookingId) || null;
      // A finished visit moved to a later day on the calendar is the client's
      // next visit (fieldVisits.js): a job of its own, with its own report and
      // booking. The visit already done stays in the bookings history.
      const again = [];
      jobs = jobs.map((j) => {
        const key = nextVisitKey(j);
        if (!key) return j;
        const next = { ...toJob(timed.find((e) => e.id === j.id)), id: key, eventId: j.id, report: null };
        again.push(next);
        return next;
      });
      if (again.length) {
        const theirs = await reportsFor({ jobKeys: again.map((j) => j.id) });
        for (const j of again) {
          j.report = theirs.byKey.get(j.id) || null;
          if (j.report) j.bookingId = j.report.bookingId;
        }
      }
      await places.attach(jobs);
      return { jobs, bookingDetails, events };
    }
  }

  // Traffic-aware drive times (TomTom when TOMTOM_API_KEY is set): one service
  // for the Sales Desk's openings and the detailers' "leave by" time.
  const salesConfig = require("./sales/config");
  const jams = traffic || require("./sales/traffic").fromEnv({ pool, config: salesConfig });
  require("./sales")({ router, requireUser, requireRole, calendar, places, traffic: jams });
  require("./fieldTravel")({ router, pool, requireUser, calendar, places, traffic: jams, config: salesConfig });

  // Past jobs from the bookings table (website bookings and the imported older
  // jobs), newest first, from ?from (default 1 Jan 2025) up to now. The
  // calendar endpoint above only reaches back a few weeks; this is the long
  // record for the field app's History screen. Same shape as /jobs.
  router.get("/history", requireUser, async (req, res) => {
    const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "") ? req.query.from : "2025-01-01";
    try {
      const cols = await bookingColumns();
      const result = await pool.query(
        `SELECT ${cols.join(", ")}
           FROM bookings
          WHERE date_time >= $1 AND date_time < now()${cols.includes("status") ? " AND status NOT IN ('expired', 'cancelled')" : ""}
          ORDER BY date_time DESC
          LIMIT 5000`,
        [`${from}T00:00:00-05:00`],
      );
      const num = (v) => (v == null ? null : Number(v));
      const jobs = result.rows.map((b) => {
        const start = new Date(b.date_time).toISOString();
        const address = [b.address, b.zipcode && !String(b.address || "").includes(b.zipcode) ? b.zipcode : ""].filter(Boolean).join(" ").trim();
        return {
          id: b.google_event_id || `booking-${b.id}`, // same id as its calendar event, when it has one
          bookingId: b.id,
          start,
          end: start, // the table doesn't record how long the job took
          title: "",
          customer: b.name || null,
          phone: formatPhone(b.phone) || b.phone || null,
          altPhones: [],
          address: address || null,
          coords: null,
          mapUrl: null,
          vehicle: b.car_type || null,
          vehicleType: vehicleType(b.car_type),
          service: b.service || null,
          servicePrice: num(b.service_price),
          total: num(b.total),
          bookingStatus: b.status || null,
          comments: "",
          timeNotes: "",
          otherNotes: "",
          salesRep: "",
          manager: "",
          detailers: "",
          description: "",
        };
      });
      const reports = await reportsFor({ jobKeys: jobs.map((j) => j.id), bookingIds: jobs.map((j) => j.bookingId) });
      for (const j of jobs) j.report = reports.byBooking.get(j.bookingId) || reports.byKey.get(j.id) || null;
      await places.attach(jobs);
      res.json({ success: true, from, jobs });
    } catch (err) {
      console.error("Error loading field history:", err.message);
      res.status(502).json({ success: false, message: "Could not load past bookings." });
    }
  });

  // Map position of a job's address, for the map and the field app's "are you
  // really there?" check before marking arrived. Each answer is saved in the
  // database (fieldPlaces.js), so an address is only ever looked up once.
  router.get("/geocode", requireUser, async (req, res) => {
    // ?link= is for jobs whose location is a short maps link with no address in it.
    const link = String(req.query.link || "").trim().slice(0, 500);
    const address = String(req.query.address || "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (!link && address.length < 6) return res.status(400).json({ success: false, message: "Address is required." });
    try {
      res.json({ success: true, ...(await places.find(address, link)) });
    } catch (err) {
      res.status(502).json({ success: false, message: "Address lookup is not available right now." });
    }
  });

  // Text a client from the business's LeadConnector number (fieldText.js).
  //   GET  /field/texts            -> { enabled, testMode, reviewLink }
  //   GET  /field/texts/thread?phone=&day=YYYY-MM-DD -> { day, messages }
  //   GET  /field/texts/replies?phones=a,b,c -> { replies: [{ phone, at }] }
  //   POST /field/texts/picture?phone=  (image body) -> { url }
  //   POST /field/texts { phone, message, customer, jobKey, kind } -> { sent: true }
  // The app shows the message before it is sent; nothing is texted automatically.
  // A client can only be texted, and their conversation only read, once a
  // detailer has started heading to their job: the app saves the job as on the
  // way / arrived / in progress (job_reports, fieldReports.js). It stays open
  // for the rest of the day the job is completed, for the "job complete" and
  // review texts. A trip that is cancelled closes it again.
  const tenDigits = (p) => String(p || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  async function startedPhones(phones) {
    const want = [...new Set((phones || []).map(tenDigits).filter((d) => d.length === 10))];
    if (!want.length) return new Set();
    try {
      const { rows } = await pool.query(
        `SELECT DISTINCT right(regexp_replace(phone, '\\D', '', 'g'), 10) AS phone FROM job_reports
          WHERE right(regexp_replace(phone, '\\D', '', 'g'), 10) = ANY($1)
            AND ((status = 'in_progress' AND progress->>'status' IN ('on_the_way', 'arrived', 'in_progress') AND updated_at > now() - interval '24 hours')
              OR (status = 'completed' AND (completed_at AT TIME ZONE 'America/New_York')::date = (now() AT TIME ZONE 'America/New_York')::date))`,
        [want],
      );
      return new Set(rows.map((r) => r.phone));
    } catch (err) {
      console.error("Could not check which jobs are started:", err.message);
      return new Set(); // can't tell: nobody is open
    }
  }
  const notStarted = (res) => res.status(403).json({ success: false, code: "not_started", message: "Texting opens once you start heading to this job." });
  const sentBy = new Map(); // email -> times of recent texts (a stuck button can't flood a client)
  router.get("/texts", requireUser, (req, res) => {
    res.json({ success: true, enabled: texter.ready, replies: Boolean(texter.canCheckReplies), testMode: texter.testMode, reviewLink: process.env.FIELD_REVIEW_LINK || "" });
  });
  // The texts exchanged with a client on one day (default: today), for the
  // chat view. Never returns anything from before that day.
  router.get("/texts/thread", requireUser, async (req, res) => {
    try {
      if (!(await startedPhones([req.query.phone])).has(tenDigits(req.query.phone))) return notStarted(res);
      const out = await texter.thread({ phone: req.query.phone, day: req.query.day });
      res.set("Cache-Control", "no-store").json({ success: true, ...out });
    } catch (err) {
      if (!(err instanceof fieldText.TextError)) console.error("Error reading a text conversation:", err.message);
      res.status(err.status || 502).json({ success: false, code: err.code || "failed", message: err instanceof fieldText.TextError ? err.message : "Couldn't load the conversation." });
    }
  });
  // New replies from the clients whose numbers the app asks about (its jobs
  // for today). The app asks every 30 seconds while it is on screen.
  router.get("/texts/replies", requireUser, async (req, res) => {
    try {
      const phones = [...(await startedPhones(String(req.query.phones || "").split(",").slice(0, 40)))];
      res.set("Cache-Control", "no-store").json({ success: true, replies: phones.length ? await texter.replies(phones) : [] });
    } catch (err) {
      if (!(err instanceof fieldText.TextError)) console.error("Error checking for text replies:", err.message);
      res.status(err.status || 502).json({ success: false, code: err.code || "failed", message: "Couldn't check for new texts." });
    }
  });
  // A picture to send with a text: the app uploads it here first, then names
  // the address it gets back in POST /field/texts.
  router.post("/texts/picture", requireUser, express.raw({ type: ["image/jpeg", "image/png"], limit: fieldText.MAX_PICTURE_BYTES }), async (req, res) => {
    try {
      if (!(await startedPhones([req.query.phone])).has(tenDigits(req.query.phone))) return notStarted(res);
      const out = await texter.addPicture({ phone: req.query.phone, name: req.query.customer, bytes: req.body });
      res.json({ success: true, url: out.url });
    } catch (err) {
      if (!(err instanceof fieldText.TextError)) console.error("Error uploading a picture for a text:", err.message);
      res.status(err.status || 502).json({ success: false, code: err.code || "failed", message: err instanceof fieldText.TextError ? err.message : "The picture couldn't be uploaded." });
    }
  });
  router.post("/texts", requireUser, async (req, res) => {
    const b = req.body || {};
    const who = String((req.fieldUser && req.fieldUser.email) || "");
    const recent = (sentBy.get(who) || []).filter((t) => Date.now() - t < 3600000);
    if (recent.length >= 40) return res.status(429).json({ success: false, message: "Too many texts in the last hour. Try again later." });
    try {
      if (!(await startedPhones([b.phone])).has(tenDigits(b.phone))) return notStarted(res);
      const out = await texter.send({ phone: b.phone, message: b.message, name: b.customer, attachments: b.attachments });
      sentBy.set(who, [...recent, Date.now()]);
      console.log(`Text sent (${String(b.kind || "custom").slice(0, 30)}) for job ${String(b.jobKey || "").slice(0, 80)} by ${who}`);
      res.json({ success: true, sent: true, messageId: out.messageId });
    } catch (err) {
      if (!(err instanceof fieldText.TextError)) console.error("Error sending a text:", err.message);
      res.status(err.status || 502).json({ success: false, code: err.code || "failed", message: err instanceof fieldText.TextError ? err.message : "The text was not sent." });
    }
  });

  // The Google Sheet connected to the field app, read fresh on each request
  // (the app asks again every time it refreshes). The first row is the
  // column headers; each later row comes back as { header: value }.
  //
  // Set FIELD_SHEET_ID. The workbook has one tab per month ("Dec 26",
  // "March 26"...): the tab for ?month=YYYY-MM is read, this month by default.
  // Only FIELD_SHEET_COLUMNS (default A:L, the job columns) are read, so the
  // money summary kept to the right of them never leaves the sheet.
  // FIELD_SHEET_RANGE, if set, reads that fixed range instead.
  router.get("/sheet", requireUser, async (req, res) => {
    const spreadsheetId = process.env.FIELD_SHEET_ID || "";
    if (!spreadsheetId || !readSheet) return res.json({ success: true, configured: false, headers: [], rows: [] });
    try {
      const nowNY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit" }).format(new Date());
      const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.month || "") ? req.query.month : nowNY.slice(0, 7);
      let range = process.env.FIELD_SHEET_RANGE || "";
      let tab = null;
      if (!range) {
        const cols = /^[A-Z]{1,2}:[A-Z]{1,2}$/.test(process.env.FIELD_SHEET_COLUMNS || "") ? process.env.FIELD_SHEET_COLUMNS : "A:L";
        const [from, to] = cols.split(":");
        const tabs = listSheetTabs ? await listSheetTabs({ spreadsheetId }) : [];
        tab = fieldSheet.monthTab(tabs, month);
        if (listSheetTabs && !tab) return res.json({ success: true, configured: true, month, tab: null, headers: [], rows: [], fetchedAt: new Date().toISOString() });
        range = `${tab ? `'${tab.replace(/'/g, "''")}'!` : ""}${from}1:${to}2000`;
      }
      const values = (await readSheet({ spreadsheetId, range })) || [];
      const headers = (values[0] || []).map((h, i) => String(h || "").trim() || `Column ${i + 1}`);
      // A real row has something in its first three cells; rows holding only
      // formula results ("$0.00") further along are empty lines.
      const rows = values
        .slice(1)
        .filter((r) => r.slice(0, 3).some((c) => String(c || "").trim() !== ""))
        .map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] == null ? "" : String(r[i])])));
      res.json({ success: true, configured: true, month, tab, headers, rows, fetchedAt: new Date().toISOString() });
    } catch (err) {
      console.error("Field sheet read failed:", err.message);
      const denied = err.code === 403 || err.code === 404;
      res.status(502).json({
        success: false,
        message: denied
          ? "The sheet can't be opened. Share it with the API's Google service account and check the Sheets API is turned on."
          : "Could not read the sheet right now.",
      });
    }
  });

  return router;
};

module.exports.hashPassword = hashPassword;
