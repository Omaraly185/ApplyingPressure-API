// "Upcoming appointments": the weather during each booked job, at the job's
// own address. Pure: (a job's start and end, the hourly forecast there, the
// limits) -> one row per clock hour the job touches, and one level for the job.
//
//   risk     an hour the rules block: too cold, gusts over the limit, rain or snow
//   watch    an hour close to a limit (35-39°F, gusts of 21-25 mph)
//   clear    every hour is within limits
//   pending  no forecast for at least one hour (and nothing known to be wrong)
const { parts } = require("./time");
const { rateHour } = require("./weather");

const HOUR = 3600000;

// -> [{ start, end, weather, rating, past }]: the job cut at each hour ("10:30-11", "11-12", "12-1").
// past: the hour is already over (a job under way): there is no forecast for it and it doesn't count.
function jobHours(start, end, hours, limits, now = 0) {
  const out = [];
  for (let h = Math.floor(start / HOUR) * HOUR; h < end; h += HOUR) {
    const p = parts(h);
    const w = (hours && hours.get(`${p.date}|${p.hour}`)) || null;
    out.push({ start: Math.max(start, h), end: Math.min(end, h + HOUR), weather: w, rating: rateHour(w, limits), past: Math.min(end, h + HOUR) <= now });
  }
  return out;
}

function levelOf(all) {
  const rows = all.filter((r) => !r.past);
  const has = (level) => rows.some((r) => r.rating.level === level);
  if (has("unavailable")) return "risk";
  if (!rows.length || has("pending")) return "pending";
  if (has("caution") || has("warning")) return "watch";
  return "clear";
}

function jobWeather(start, end, hours, limits, now = 0) {
  const rows = jobHours(start, end, hours, limits, now);
  return { level: levelOf(rows), hours: rows };
}

module.exports = { jobHours, levelOf, jobWeather };
