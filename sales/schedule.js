// Where a new job would fit: the Sales Desk's scheduling rules, with no
// network or database in them (index.js gathers the facts, this file decides).
//
// For one van and one day it lists every opening the job could take and picks
// the best one. All times are exact (ms): an appointment from 10:30 to 1:15
// blocks exactly that, whatever the screen's hourly rows show.
const { at, weekdayOf } = require("./time");
const { rateHour, rateWindow, RANK } = require("./weather");

const MIN = 60000;
const USABLE = new Set(["ok", "caution", "warning"]);

// day: {
//   date, van: { hours: { start, end }, daysOff, datesOff },
//   appointments: [{ id, key, start, end }]   this van's jobs (any dates; ms)
//   blocks: [{ start, end, allDay }]          calendar time marked unavailable
//   hours: Map("YYYY-MM-DD|H" -> forecast hour)
//   minutes: how long the new job takes on site
//   travel(fromKey, toKey, departMs) -> { minutes, approx, traffic }   keys: "base", "prospect", an appointment's key
//     minutes is the raw drive, leaving at departMs when the times are traffic-aware (traffic: true)
//   config: { holdDriveTime, travel, buffers, slotStepMinutes, weather }, now (ms)
//
// Between two stops the van needs the drive plus the departure buffer
// (config.travel.departureBufferMinutes, once per drive). The raw drive and
// the buffer are kept apart: "extra driving" is raw drives only.
// }
function planDay({ date, van, appointments = [], blocks = [], hours = new Map(), minutes, travel, config, now = Date.now() }) {
  const dayStart = at(date, 0), dayEnd = at(date, 24 * 60);
  const workStart = at(date, van.hours.start), workEnd = at(date, van.hours.end);
  const { setupMinutes: setup, breakdownMinutes: breakdown } = config.buffers;
  const step = config.slotStepMinutes * MIN;
  const duration = minutes * MIN;

  const todays = appointments.filter((a) => a.end > dayStart && a.start < dayEnd).sort((a, b) => a.start - b.start);
  const numbered = todays.map((a, i) => ({ ...a, n: i + 1 }));
  const timedBlocks = blocks.filter((b) => !b.allDay && b.end > dayStart && b.start < dayEnd);

  // The rows the screen shows (one per `rowMinutes`), each with its hour's
  // forecast and what that means for work. The forecast itself is hourly.
  const rows = [];
  const rowMinutes = config.rowMinutes || 60;
  for (let m = Math.floor(van.hours.start / rowMinutes) * rowMinutes; m < van.hours.end; m += rowMinutes) {
    const hour = Math.floor(m / 60);
    const h = hours.get(`${date}|${hour}`) || null;
    rows.push({ hour, minute: m % 60, start: at(date, m), end: at(date, m + rowMinutes), weather: h, rating: rateHour(h, config.weather) });
  }

  const offReason = van.daysOff.includes(weekdayOf(date)) || van.datesOff.includes(date) || blocks.some((b) => b.allDay && b.end > dayStart && b.start < dayEnd) ? "off" : "";
  const base = { date, weekday: weekdayOf(date), workStart, workEnd, appointments: numbered, blocks: timedBlocks, rows, minutes };
  if (offReason) return { ...base, off: true, candidates: [], best: null, reason: "off", status: { code: "off", label: "Day off" } };

  // Everything that occupies the van, in order, then the gaps between.
  const busy = [...numbered.map((a) => ({ ...a, loc: a.key })), ...timedBlocks.map((b) => ({ ...b, loc: "base", block: true }))]
    .filter((x) => x.end > workStart && x.start < workEnd)
    .sort((a, b) => a.start - b.start);
  const gaps = [];
  let prev = { end: workStart, loc: "base", edge: true };
  for (const item of busy) {
    if (item.start > prev.end) gaps.push({ prev, next: item });
    if (item.end > prev.end || prev.edge) prev = item.end > prev.end ? item : prev;
  }
  gaps.push({ prev, next: { start: workEnd, loc: "base", edge: true } });

  const ceil = (ms) => at(date, 0) + Math.ceil((ms - at(date, 0)) / step) * step;
  const candidates = [];
  const rules = config.travel || {};
  const buffer = (rules.departureBufferMinutes || 0) + (rules.equipmentPackingBufferMinutes || 0);
  const comfortable = rules.comfortableMinutes == null ? 15 : rules.comfortableMinutes;
  // Driving times always rank the openings (extraMinutes). They only push an
  // opening later, or rule it out, when config.holdDriveTime says to hold them.
  const hold = config.holdDriveTime ? 1 : 0;
  for (const g of gaps) {
    // A gap shorter than the job itself: nothing to work out (and no drive times asked for).
    if ((g.next.edge ? workEnd : g.next.start) - Math.max(g.prev.end, now) < duration) continue;
    // From a job, the van leaves when that job ends. From base it leaves in time for the start.
    const fromJob = g.prev.edge ? null : travel(g.prev.loc, "prospect", g.prev.end);
    const direct = g.prev.loc === g.next.loc ? { minutes: 0, approx: false, traffic: true } : travel(g.prev.loc, g.next.loc, g.prev.end);
    const earliest = Math.max(g.prev.edge ? workStart : g.prev.end + (breakdown + hold * (fromJob.minutes + buffer) + setup) * MIN, now);
    const latestEnd = g.next.edge ? workEnd : g.next.start;
    for (let start = ceil(earliest); start + duration <= latestEnd; start += step) {
      const end = start + duration;
      const from = fromJob || travel("base", "prospect", start);
      const to = travel("prospect", g.next.loc, end); // leaving when this job would end
      // Spare minutes before the next job once the drive and the buffer are taken off.
      const spare = g.next.edge ? null : Math.floor((g.next.start - end) / MIN - to.minutes - buffer - setup - breakdown);
      if (hold && spare != null && spare < 0) continue; // can't reach the next job in time
      candidates.push({
        start,
        end,
        extraMinutes: Math.max(0, Math.round(from.minutes + to.minutes - direct.minutes)),
        roundTrip: Boolean(g.prev.edge && g.next.edge),
        from: { id: g.prev.edge || g.prev.block ? null : g.prev.id, n: g.prev.n || null, minutes: from.minutes },
        to: { id: g.next.edge || g.next.block ? null : g.next.id, n: g.next.n || null, minutes: to.minutes },
        bufferMinutes: buffer,
        // comfortable | tight | short (short: not enough time to reach the next job)
        flex: { minutes: spare, level: spare == null || spare >= comfortable ? "comfortable" : spare >= 0 ? "tight" : "short" },
        approx: Boolean(from.approx || to.approx || direct.approx),
        traffic: Boolean(from.traffic && to.traffic), // both drives are traffic-aware
        // the drive and set-up time kept clear around this opening
        clearFrom: g.prev.edge ? start : g.prev.end,
        clearTo: g.next.edge ? end : g.next.start,
        weather: rateWindow(start, end, hours, config.weather),
      });
    }
  }

  // Best: good weather first, then the least extra driving, then the earliest.
  const usable = candidates.map((c, i) => ({ c, i })).filter((x) => USABLE.has(x.c.weather.level));
  usable.sort((a, b) => RANK[a.c.weather.level] - RANK[b.c.weather.level] || a.c.extraMinutes - b.c.extraMinutes || a.c.start - b.c.start);
  const best = usable.length ? usable[0].i : null;

  let reason = "", status;
  const count = numbered.length;
  if (best != null) status = count ? { code: "jobs", label: `${count} job${count === 1 ? "" : "s"}` } : { code: "open", label: "Open day" };
  else if (workEnd <= now) { reason = "past"; status = { code: "past", label: "Past" }; }
  else if (!candidates.length) { reason = "time"; status = { code: "full", label: count ? "No room" : timedBlocks.length ? "Unavailable" : "Too late today" }; }
  else if (candidates.some((c) => c.weather.level === "pending")) { reason = "pending"; status = { code: "pending", label: "Weather pending" }; }
  else {
    // Every opening is ruled out by the weather: say which kind most often.
    const tally = {};
    for (const c of candidates) for (const r of c.weather.reasons) if (r.level === "unavailable") tally[r.label] = (tally[r.label] || 0) + 1;
    const label = Object.keys(tally).sort((a, b) => tally[b] - tally[a])[0] || "Weather";
    reason = "weather";
    status = { code: "weather", label };
  }
  return { ...base, off: false, candidates, best, reason, status };
}

// Across the days shown: which openings deserve a label. Adds `labels` to each
// day's best opening: "Best route" (exactly one day), "Earliest available", "Open day", "Best weather".
function labelDays(days) {
  const picks = days.filter((d) => d.best != null).map((d) => ({ d, c: d.candidates[d.best] }));
  for (const p of picks) p.c.labels = [];
  if (!picks.length) return days;
  picks[0].c.labels.push("Earliest available");
  for (const p of picks) if (!p.d.appointments.length) p.c.labels.push("Open day");
  // Best route: the day whose opening adds the least driving of all the days
  // shown (an open day's driving is its whole round trip); the earliest on a tie.
  picks.reduce((a, b) => (b.c.extraMinutes < a.c.extraMinutes ? b : a)).c.labels.push("Best route");
  // Best weather: no cautions, and the warmest of those.
  const temp = (p) => {
    const t = p.d.rows.filter((r) => r.end > p.c.start && r.start < p.c.end && r.weather).map((r) => r.weather.tempF);
    return t.length ? t.reduce((a, b) => a + b, 0) / t.length : -Infinity;
  };
  const clear = picks.filter((p) => p.c.weather.level === "ok");
  if (clear.length > 1) clear.reduce((a, b) => (temp(b) > temp(a) ? b : a)).c.labels.push("Best weather");
  return days;
}

module.exports = { planDay, labelDays };
