// The detailer's "leave by" time for the next job.
//
//   GET /field/travel/next?job=<job id>
//
// Worked out ONCE per arrival: when the detailer has arrived at a job, the
// drive from that job's address to the next job's address is asked of the
// traffic service (sales/traffic.js), leaving when the current job is expected
// to end. The answer is saved in the job's report (progress.travel) and every
// later call returns the saved one: reloading the app, moving between screens
// or opening it again never asks the traffic service a second time.
//
// The saved estimate:
//   { status: "ok", forArrival, next: { id, customer, address, start, end },
//     distanceMiles, durationMinutes, trafficDelayMinutes, departureTime, estimatedArrivalTime, calculatedAt,
//     bufferMinutes, leaveBy, latestDeparture, provider }
//   leaveBy         = next start - drive - buffer   (the recommended time to leave)
//   latestDeparture = next start - drive            (leaving later than this means arriving late)
// or { status: "none" } (no later job today), { status: "no_location" } (an
// address that can't be placed), { status: "unavailable", reason, tries }
// (the traffic service gave no answer: the job carries on without it).
const { parts, at } = require("./sales/time");

const MIN = 60000;
const RETRY_AFTER_MS = 10 * MIN; // a failed try is repeated at most twice, this far apart
const MAX_TRIES = 3;

module.exports = function fieldTravel({ router, pool, requireUser, calendar, places, traffic, config, now = () => Date.now() }) {
  const rules = config.travel;
  const buffer = (rules.departureBufferMinutes || 0) + (rules.equipmentPackingBufferMinutes || 0);
  const flying = new Map(); // job key -> the calculation in flight (one at a time per job)

  // -> { travel } | { travel: null, reason }
  async function work(jobKey) {
    const row = (await pool.query("SELECT id, status, progress, arrived_at FROM job_reports WHERE job_key = $1", [jobKey])).rows[0];
    if (!row || !row.arrived_at) return { travel: null, reason: "not_arrived" };
    const arrivedAt = new Date(row.arrived_at).getTime();
    const have = row.progress && row.progress.travel;
    const sameArrival = have && have.forArrival === new Date(arrivedAt).toISOString();
    if (sameArrival) {
      const retry = have.status === "unavailable" && (have.tries || 1) < MAX_TRIES && now() - Date.parse(have.triedAt || 0) > RETRY_AFTER_MS && row.status === "in_progress";
      if (!retry) return { travel: have };
    }
    const save = async (travel) => {
      const full = { ...travel, forArrival: new Date(arrivedAt).toISOString() };
      await pool.query("UPDATE job_reports SET progress = jsonb_set(COALESCE(progress, '{}'::jsonb), '{travel}', $2::jsonb) WHERE id = $1", [row.id, JSON.stringify(full)]);
      return { travel: full };
    };

    // Today's jobs (Eastern time), in order: the one arrived at, and the next one after it.
    const day = parts(arrivedAt).date;
    const cal = await calendar(at(day, 0), at(day, 24 * 60));
    const jobs = cal.jobs.filter((j) => !/cancel/i.test(String(j.bookingStatus || ""))).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    const current = jobs.find((j) => j.id === jobKey);
    if (!current) return save({ status: "none" });
    const next = jobs.find((j) => j.id !== current.id && Date.parse(j.start) >= Date.parse(current.start) && !(j.report && j.report.status === "completed") && !(j.report && j.report.arrivedAt));
    if (!next) return save({ status: "none" }); // nothing after this job: the traffic service isn't asked

    const edited = (j) => (j.report && j.report.job) || {};
    const nextInfo = { id: next.id, customer: edited(next).customer || next.customer || next.title || "Client", address: edited(next).address || next.address || "", start: next.start, end: next.end };
    // Where the two jobs are. An address not looked up yet is looked up now.
    const where = async (j) => {
      if (j.coords && Number.isFinite(j.coords.lat)) return j.coords;
      const hit = j.address || j.mapUrl ? await places.find(j.address || "", j.address ? "" : j.mapUrl).catch(() => null) : null;
      return hit && hit.found ? { lat: hit.lat, lng: hit.lng } : null;
    };
    const from = await where(current), to = await where(next);
    if (!from || !to) return save({ status: "no_location", next: nextInfo });

    // The current job is expected to end at its scheduled end, or that much later if the detailer arrived late.
    const start = Date.parse(current.start), end = Date.parse(current.end);
    const expectedEnd = Math.max(end, arrivedAt + (end - start));
    try {
      const e = await traffic.estimate({ from, to, departAt: Math.max(expectedEnd, now()), priority: "essential", cacheMs: 5 * MIN });
      const nextStart = Date.parse(next.start);
      const latest = nextStart - e.durationMinutes * MIN;
      return save({
        status: "ok",
        next: nextInfo,
        distanceMiles: e.distanceMiles,
        durationMinutes: e.durationMinutes, // the raw drive
        trafficDelayMinutes: e.trafficDelayMinutes,
        departureTime: e.departureTime,
        estimatedArrivalTime: e.estimatedArrivalTime,
        calculatedAt: e.calculatedAt,
        bufferMinutes: buffer, // kept apart from the drive
        leaveBy: new Date(latest - buffer * MIN).toISOString(),
        latestDeparture: new Date(latest).toISOString(),
        provider: traffic.name,
      });
    } catch (err) {
      if (err.code !== "off") console.error("Next-job drive time:", err.code || err.message);
      const tries = (sameArrival && have.status === "unavailable" ? have.tries || 1 : 0) + 1;
      return save({ status: "unavailable", reason: err.code || "unavailable", next: nextInfo, tries, triedAt: new Date(now()).toISOString() });
    }
  }

  // One calculation per job at a time: a second call while the first runs waits for it.
  function ensure(jobKey) {
    if (!flying.has(jobKey)) flying.set(jobKey, work(jobKey).finally(() => flying.delete(jobKey)));
    return flying.get(jobKey);
  }

  router.get("/travel/next", requireUser, async (req, res) => {
    const jobKey = String(req.query.job || "").trim().slice(0, 200);
    if (!jobKey) return res.status(400).json({ success: false, message: "Which job?" });
    try {
      res.json({ success: true, ...(await ensure(jobKey)), rules: { departureBufferMinutes: buffer, leaveSoonMinutes: rules.leaveSoonMinutes } });
    } catch (err) {
      // The detailer's job carries on whatever happens here.
      console.error("Next-job drive time failed:", err.message);
      res.json({ success: true, travel: null, reason: "unavailable" });
    }
  });

  return { ensure };
};
