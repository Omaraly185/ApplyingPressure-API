// Dates and times for the Sales Desk, always in the business's own timezone
// (the server itself runs in UTC).
const TZ = "America/New_York";
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" });

// A moment -> its New York wall time: { date: "YYYY-MM-DD", hour, minute, weekday (0 = Sunday), minutes (since midnight) }.
function parts(ms) {
  const o = {};
  for (const p of fmt.formatToParts(new Date(ms))) o[p.type] = p.value;
  const hour = Number(o.hour), minute = Number(o.minute);
  return { date: `${o.year}-${o.month}-${o.day}`, hour, minute, minutes: hour * 60 + minute, weekday: DAYS.indexOf(o.weekday) };
}

// New York wall time (a date and minutes since midnight) -> the moment, in ms.
function at(date, minutes = 0) {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, minutes);
  const offset = (t) => {
    const p = parts(t);
    const [py, pm, pd] = p.date.split("-").map(Number);
    return Date.UTC(py, pm - 1, pd, p.hour, p.minute) - t;
  };
  return guess - offset(guess - offset(guess));
}

// A moment -> its New York wall time with the offset, "2027-01-04T11:00:00-05:00"
// (-04:00 in summer): what outside services are given as a departure time.
function iso(ms) {
  const p = parts(ms);
  const [y, m, d] = p.date.split("-").map(Number);
  const off = Math.round((Date.UTC(y, m - 1, d, p.hour, p.minute) - Math.floor(ms / 60000) * 60000) / 60000);
  const two = (n) => String(Math.abs(n)).padStart(2, "0");
  return `${p.date}T${two(p.hour)}:${two(p.minute)}:00${off < 0 ? "-" : "+"}${two(Math.trunc(Math.abs(off) / 60))}:${two(Math.abs(off) % 60)}`;
}

const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
function addDays(date, n) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const weekdayOf = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
// "08:30" -> 510
const clock = (text) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

module.exports = { TZ, parts, at, iso, isDate, addDays, weekdayOf, clock };
