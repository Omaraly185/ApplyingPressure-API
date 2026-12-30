// A weekly client's event is often moved on the calendar to the next visit
// instead of a new one being made. The event keeps its id, so the report saved
// for the visit already done would make the next visit look completed.
//
// A job whose completed report belongs to an earlier day than the event now
// sits on is that next visit. It gets its own id (event id + "~" + its day), so
// it starts fresh and its report is saved beside the old one, never over it.

const nyDay = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

// -> the next visit's job id, or null when the report is this visit's own.
function nextVisitKey(job) {
  const r = job && job.report;
  if (!r || r.status !== "completed" || !job.start) return null;
  // The day the report is for: when the job was booked for, or when it was
  // finished if that was later (a job done a day early stays completed).
  const done = [r.scheduledAt, r.completedAt].filter(Boolean).map(nyDay).sort().pop();
  const day = nyDay(job.start);
  return done && day > done ? `${job.id}~${day}` : null;
}

// Job ids made by nextVisitKey are not calendar event ids.
const isVisitKey = (key) => String(key || "").includes("~");

module.exports = { nextVisitKey, isVisitKey };
