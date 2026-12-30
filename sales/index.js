// Sales Desk API: read-only help for a sales rep on a call. It answers three
// questions and changes nothing (appointments are still booked in LeadConnector):
//
//   GET /field/sales/config                         -> vans, working hours, weather limits
//   GET /field/sales/zip/:zip                       -> do we serve it, where it is, its outline
//   GET /field/sales/availability?zip=&minutes=&from=YYYY-MM-DD&days=7&van=
//                                                   -> per day: appointments, hourly weather, openings, the best one
//   GET /field/sales/route?points=lat,lng;lat,lng   -> the driving line through the points
//   GET /field/sales/upcoming?days=7                -> the booked jobs still to come, with the weather during each
//
// Signed-in sales reps (and admins) only. Appointments come from the same
// calendar the detailers' app reads (field.js), never from a second copy.
const defaults = require("./config");
const serviceArea = require("./serviceArea");
const { parts, at, isDate, addDays } = require("./time");
const trafficLib = require("./traffic");
const weatherLib = require("./weather");
const routingLib = require("./routing");
const zipLib = require("./zipInfo");
const { planDay, labelDays } = require("./schedule");
const { jobWeather } = require("./upcoming");
const { isJobTitle } = require("../fieldParse");

const DAY = 24 * 3600 * 1000;
const zipOf = (address) => (/\b(\d{5})(?:-\d{4})?\b(?!.*\b\d{5}\b)/.exec(String(address || "")) || [])[1] || "";
const cancelled = (j) => /cancel/i.test(String(j.bookingStatus || ""));

// Calendar job (field.js toJob) -> what the Sales Desk shows. No phone number:
// the rep doesn't need it here.
function toAppointment(j, vanId) {
  const corrected = j.report && j.report.job;
  const address = (corrected && corrected.address != null ? corrected.address : j.address) || "";
  return {
    id: j.id,
    key: `job:${j.id}`,
    start: Date.parse(j.start),
    end: Date.parse(j.end),
    customer: (corrected && corrected.customer) || j.customer || j.title || "Client",
    address,
    zip: zipOf(address),
    coords: j.coords && Number.isFinite(j.coords.lat) ? { lat: j.coords.lat, lng: j.coords.lng } : null,
    service: j.service || "",
    vehicle: j.vehicle || "",
    detailers: j.detailers || null,
    van: vanId,
    status: (j.report && j.report.status) || "scheduled",
    // where the detailer is with it: scheduled | on_the_way | arrived | in_progress | completed
    stage: !j.report ? "scheduled" : j.report.status === "completed" ? "completed" : (j.report.progress && j.report.progress.status) || "scheduled",
  };
}

const sameAddress = (a, b) => String(a || "").toLowerCase().replace(/[^a-z0-9]/g, "") === String(b || "").toLowerCase().replace(/[^a-z0-9]/g, "");
// The drive to each job as it was worked out when the detailer arrived at the
// job before it (fieldTravel.js). Nothing is asked of the traffic service here.
// -> Map(job id -> what the Upcoming page shows for that job's travel)
function savedTravel(jobs) {
  const out = new Map();
  for (const j of jobs) {
    const t = j.report && j.report.travel;
    if (!t || t.status !== "ok" || !t.next || !t.next.id) continue;
    out.set(t.next.id, { ...t, fromCustomer: (j.report.job && j.report.job.customer) || j.customer || "" });
  }
  return out;
}
function travelFor(a, saved) {
  if (!saved) return { status: "pending" };
  // The job has moved or its address changed since: the saved drive no longer describes it.
  const outdated = Date.parse(saved.next.start) !== a.start || !sameAddress(saved.next.address, a.address);
  return {
    status: outdated ? "outdated" : "ok",
    durationMinutes: saved.durationMinutes,
    trafficDelayMinutes: saved.trafficDelayMinutes,
    distanceMiles: saved.distanceMiles,
    bufferMinutes: saved.bufferMinutes,
    leaveBy: saved.leaveBy,
    latestDeparture: saved.latestDeparture,
    calculatedAt: saved.calculatedAt,
    fromCustomer: saved.fromCustomer,
  };
}

// Calendar entries that aren't jobs but take the van off the road: "day off",
// "vacation", "unavailable", "blocked", meetings... (the same titles field.js
// leaves out of the detailers' job list). All-day ones close the whole day.
// An entry with no title at all blocks too (an untitled all-day entry is how a
// day is closed on the calendar), whether Google has it as "busy" or "free".
// jobIds: the entries that are jobs, which are never blocks.
function toBlocks(events, jobIds = new Set()) {
  const out = [];
  for (const e of events) {
    const untitled = !String(e.summary || "").trim();
    if (e.status === "cancelled" || jobIds.has(e.id) || (!untitled && isJobTitle(e.summary)) || !e.start || !e.end) continue;
    if (e.start.dateTime && e.end.dateTime) out.push({ start: Date.parse(e.start.dateTime), end: Date.parse(e.end.dateTime), allDay: false });
    else if (e.start.date && e.end.date && !/meeting/i.test(e.summary || "")) out.push({ start: at(e.start.date, 0), end: at(e.end.date, 0), allDay: true });
  }
  return out;
}

module.exports = function sales({ router, requireUser, requireRole, calendar, places, config = defaults, weather, routing, zips, traffic, now = () => Date.now() }) {
  const jams = traffic || trafficLib.create({ provider: null, usage: require("./usage").create({ limit: 0 }), rules: config.travel });
  const guard = [requireUser, requireRole("sales", "admin")];
  const forecast = weather || weatherLib.create({ provider: weatherLib.pickProvider(process.env, config.weather), cacheMinutes: config.weather.cacheMinutes });
  const roads = routing || routingLib.create({ provider: process.env.SALES_ROUTING === "estimate" ? null : routingLib.osrm(), config: config.routing });
  const zipInfo = zips || zipLib.create();
  const vanFor = (id) => config.vans.find((v) => v.id === id) || config.vans[0];
  // Which van a job belongs to. One van today, so every job is its job; with
  // more vans this is where a job's calendar or detailer picks one.
  const vanOf = () => config.vans[0].id;

  // The calendar is asked at most once a minute per date range.
  const calCache = new Map();
  async function calendarFor(from, to) {
    const key = `${from}|${to}`;
    const hit = calCache.get(key);
    if (hit && now() - hit.at < 60000) return hit.value;
    const value = await calendar(from, to);
    if (calCache.size > 50) calCache.clear();
    calCache.set(key, { at: now(), value });
    return value;
  }

  // The calendar's jobs as the Sales Desk shows them (cancelled ones left out).
  // Jobs whose address was never looked up are placed now (a few per request),
  // and the position is saved for next time, as the detailers' map does.
  // SALES_ADDRESS_LOOKUPS=off skips this, so the Sales Desk writes nothing at all.
  async function appointmentsIn(cal) {
    const appointments = cal.jobs.filter((j) => !cancelled(j)).map((j) => toAppointment(j, vanOf(j))).filter((a) => Number.isFinite(a.start) && a.end > a.start);
    const unplaced = process.env.SALES_ADDRESS_LOOKUPS === "off" ? [] : cal.jobs.filter((j) => !cancelled(j) && !j.coords && !j.place && (j.address || j.mapUrl)).slice(0, 12);
    for (const j of unplaced) {
      const hit = await places.find(j.address || "", j.address ? "" : j.mapUrl).catch(() => null);
      const a = appointments.find((x) => x.id === j.id);
      if (a && hit && hit.found) a.coords = { lat: hit.lat, lng: hit.lng };
    }
    return appointments;
  }

  // What a screen is told about traffic times. Only admins see the numbers.
  async function trafficStatus(req) {
    const s = await jams.status().catch(() => ({ provider: null, traffic: false, usage: null }));
    const u = s.usage;
    return { traffic: s.traffic, provider: s.provider, level: u ? u.level : "normal", ...(req.fieldUser.role === "admin" && u ? { usage: u } : {}) };
  }

  // Traffic-aware drive times for one "show openings".
  // plain(fromKey, toKey): the plain driving times (routing.js), already worked out.
  // plan(travel): runs the schedule with a travel function.
  // The schedule is first run once with the plain times, noting every drive it
  // asks about and when that drive would start. Only those drives are sent to
  // the traffic service, one per kind of day and part of the day, and the
  // schedule is then run again with the answers. A drive without an answer
  // keeps its plain time (traffic: false), never zero.
  async function withTraffic(plain, points, plan) {
    const off = (a, b) => ({ ...plain(a, b), traffic: false });
    if (!jams.available) return { travel: off, used: 0, asked: 0, problem: null };
    const cfg = config.travel.tomtom;
    const byKey = new Map(points.map((p) => [p.key, p]));
    const slot = (ms) => {
      const p = parts(ms);
      const day = p.weekday === 0 ? "sun" : p.weekday === 6 ? "sat" : p.weekday === 5 ? "fri" : "wk";
      return `${day}|${p.hour < cfg.periods[0] ? "am" : p.hour < cfg.periods[1] ? "mid" : "pm"}`;
    };
    const wanted = new Map();
    plan((a, b, depart) => {
      const from = byKey.get(a), to = byKey.get(b);
      if (a !== b && from && to && Number.isFinite(from.lat) && Number.isFinite(to.lat) && Number.isFinite(depart)) {
        const key = `${a}>${b}|${slot(depart)}`;
        if (!wanted.has(key) && wanted.size < cfg.maxLegsPerLookup) wanted.set(key, { from, to, depart });
      }
      return off(a, b);
    });
    const found = new Map();
    let problem = null;
    await Promise.all([...wanted].map(async ([key, leg]) => {
      try {
        const spot = (p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;
        const e = await jams.estimate({ from: leg.from, to: leg.to, departAt: leg.depart, priority: "normal", cacheKey: `${spot(leg.from)}>${spot(leg.to)}|${key.split("|").slice(1).join("|")}`, cacheMs: cfg.cacheHours * 3600000 });
        found.set(key, e);
      } catch (err) {
        if (!problem) console.error("Sales traffic times:", err.code || err.message); // once per lookup
        problem = err.code === "quota" ? "quota" : problem || "unavailable";
      }
    }));
    const travel = (a, b, depart) => {
      const hit = Number.isFinite(depart) ? found.get(`${a}>${b}|${slot(depart)}`) : null;
      const base = plain(a, b);
      return hit ? { minutes: hit.durationMinutes, approx: base.approx && base.unknown === true, traffic: true, delayMinutes: hit.trafficDelayMinutes } : { ...base, traffic: false };
    };
    return { travel, used: found.size, asked: wanted.size, problem: found.size ? null : problem };
  }

  router.get("/sales/config", guard, async (req, res) => {
    res.json({
      routing: await trafficStatus(req), // traffic on or off; for admins, the month's request count
      success: true,
      timezone: "America/New_York",
      vans: config.vans.map((v) => ({ id: v.id, name: v.name, hours: v.hours, daysOff: v.daysOff, base: v.base, employees: v.employees })),
      buffers: config.buffers,
      weather: { ...config.weather, source: forecast.source },
    });
  });

  router.get("/sales/zip/:zip", guard, async (req, res) => {
    const area = serviceArea.check(req.params.zip);
    if (!area.valid) return res.status(400).json({ success: false, ...area });
    const info = await zipInfo.lookup(area.zip);
    // A served ZIP is served whether or not the lookups answered. An unserved
    // one that no source knows is reported as not a real ZIP.
    res.json({ success: true, ...area, ...info, message: !area.served && info.exists === false ? "That ZIP code doesn't exist. Check the number." : area.message });
  });

  router.get("/sales/route", guard, async (req, res) => {
    const points = String(req.query.points || "").split(";").map((p) => p.split(",").map(Number)).filter((p) => p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180).map(([lat, lng]) => ({ lat, lng }));
    if (points.length < 2 || points.length > 12) return res.status(400).json({ success: false, message: "Give 2 to 12 points." });
    res.json({ success: true, ...(await roads.line(points)) });
  });

  router.get("/sales/availability", guard, async (req, res) => {
    const area = serviceArea.check(req.query.zip);
    if (!area.valid) return res.status(400).json({ success: false, message: area.message });
    if (!area.served) return res.status(409).json({ success: false, message: area.message });
    const minutes = Math.round(Number(req.query.minutes));
    if (!Number.isFinite(minutes) || minutes < 30 || minutes > 12 * 60) return res.status(400).json({ success: false, message: "Give the job's length in minutes (30 to 720)." });
    const today = parts(now()).date;
    const from = isDate(req.query.from) ? req.query.from : today;
    const count = Math.min(14, Math.max(1, Math.round(Number(req.query.days)) || 7));
    const van = vanFor(req.query.van);

    try {
      const info = await zipInfo.lookup(area.zip);
      if (!info.center) return res.status(502).json({ success: false, message: "Couldn't find that ZIP on the map right now. Try again in a moment." });

      const cal = await calendarFor(at(from, 0) - DAY, at(addDays(from, count), 0) + DAY);
      const appointments = (await appointmentsIn(cal)).filter((a) => a.van === van.id);
      const blocks = toBlocks(cal.events, new Set(cal.jobs.map((j) => j.eventId || j.id)));

      const [wx, travel] = await Promise.all([
        forecast.hourly(info.center),
        roads.times([{ key: "base", ...van.base }, { key: "prospect", ...info.center }, ...appointments.map((a) => ({ key: a.key, ...(a.coords || {}) }))]),
      ]);

      const plan = (t) => Array.from({ length: count }, (_, i) => planDay({ date: addDays(from, i), van, appointments, blocks, hours: wx.hours, minutes, travel: t, config, now: now() }));
      const jam = await withTraffic(travel, [{ key: "base", ...van.base }, { key: "prospect", ...info.center }, ...appointments.map((a) => ({ key: a.key, ...(a.coords || {}) }))], plan);
      const days = plan(jam.travel);
      labelDays(days);

      res.json({
        success: true,
        zip: area.zip,
        minutes,
        today,
        van: { id: van.id, name: van.name, base: van.base, hours: van.hours },
        prospect: info.center,
        weather: { source: wx.source, problem: wx.problem, limits: config.weather },
        // approx: from the middle of the ZIP, since there is no exact address. traffic: the drives are traffic-aware.
        travel: { approx: true, routed: !travel.failed, traffic: jam.used > 0, trafficLegs: { asked: jam.asked, answered: jam.used }, trafficProblem: jam.problem, rules: { departureBufferMinutes: config.travel.departureBufferMinutes, comfortableMinutes: config.travel.comfortableMinutes } },
        routing: await trafficStatus(req),
        days: days.map((d) => ({
          date: d.date,
          weekday: d.weekday,
          off: d.off,
          status: d.status,
          reason: d.reason,
          workStart: d.workStart,
          workEnd: d.workEnd,
          best: d.best,
          candidates: d.candidates,
          rows: d.rows,
          blocks: d.blocks.map((b) => ({ start: b.start, end: b.end })),
          appointments: d.appointments.map(({ key, ...a }, i, all) => ({
            ...a,
            // the drive to this stop from the one before it (or from base)
            driveFromPrevious: travel(i ? all[i - 1].key : "base", key),
          })),
        })),
      });
    } catch (err) {
      console.error("Sales availability:", err.message);
      res.status(502).json({ success: false, message: "Could not load the schedule from the calendar." });
    }
  });

  // The booked jobs still to come (today and the next days), each with the
  // forecast at its own address for the hours it runs. Read-only.
  router.get("/sales/upcoming", guard, async (req, res) => {
    const today = parts(now()).date;
    const count = Math.min(14, Math.max(1, Math.round(Number(req.query.days)) || 7));
    const until = at(addDays(today, count), 0);
    try {
      const cal = await calendarFor(at(today, 0) - DAY, until + DAY);
      const saved = savedTravel(cal.jobs);
      const upcoming = (await appointmentsIn(cal)).filter((a) => a.end > now() && a.start < until).sort((a, b) => a.start - b.start);
      let source = forecast.source, problems = 0;
      const out = await Promise.all(upcoming.map(async ({ key, ...a }, i) => {
        // Where the job is: its address if that was found, otherwise the middle of its ZIP.
        let point = a.coords, approx = false;
        if (!point && a.zip) {
          const info = await zipInfo.lookup(a.zip).catch(() => null);
          if (info && info.center) { point = info.center; approx = true; }
        }
        const wx = point ? await forecast.hourly(point).catch(() => null) : null;
        if (wx && wx.source) source = wx.source;
        if (point && (!wx || wx.problem)) problems++;
        const van = vanFor(a.van);
        return { ...a, n: i + 1, vanName: van.name, point: point || null, pointApprox: approx, travel: travelFor(a, saved.get(a.id)), weather: jobWeather(a.start, a.end, wx && wx.hours, config.weather, now()) };
      }));
      res.json({
        success: true,
        today,
        from: today,
        to: addDays(today, count - 1),
        updatedAt: now(),
        vans: config.vans.map((v) => ({ id: v.id, name: v.name })),
        routing: await trafficStatus(req),
        travelRules: { departureBufferMinutes: config.travel.departureBufferMinutes, leaveSoonMinutes: config.travel.leaveSoonMinutes },
        weather: { source, problem: out.length && problems === out.length ? "unavailable" : null, limits: config.weather },
        appointments: out,
      });
    } catch (err) {
      console.error("Sales upcoming:", err.message);
      res.status(502).json({ success: false, message: "Could not load the appointments from the calendar." });
    }
  });
};
module.exports.toAppointment = toAppointment;
module.exports.toBlocks = toBlocks;
module.exports.savedTravel = savedTravel;
module.exports.travelFor = travelFor;
