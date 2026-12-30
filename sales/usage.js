// How many traffic requests we have made this month, so we stay inside the
// free allowance. Counted on the server, in the routing_usage table
// (migration 015); until that table exists the count is kept in memory only
// (it starts again when the server restarts).
//
//   below 80%   normal
//   80%         "warning": admins are told
//   90%         "essential": only the detailers' calculations go out
//   100%        "stopped": no requests at all
function create({ pool, limit, warnAt = 0.8, essentialOnlyAt = 0.9, now = () => Date.now() }) {
  const month = () => new Date(now()).toISOString().slice(0, 7); // "2027-01" (UTC)
  let mem = { month: month(), n: 0 };
  let table = pool ? null : false; // null: not tried yet, true: there, false: missing (memory only)
  const here = () => { if (mem.month !== month()) mem = { month: month(), n: 0 }; return mem; };
  const missing = (err) => err && (err.code === "42P01" || /routing_usage/.test(String(err.message || "")));

  // Counts one request if the allowance has room for it. priority: "essential"
  // (a detailer's leave-by time) may use all of it, "normal" only up to 90%.
  async function take(priority = "normal") {
    const cap = priority === "essential" ? limit : Math.floor(limit * essentialOnlyAt);
    if (!(cap > 0)) return false;
    if (table !== false) {
      try {
        const r = await pool.query(
          `INSERT INTO routing_usage (month, requests) VALUES ($1, 1)
           ON CONFLICT (month) DO UPDATE SET requests = routing_usage.requests + 1, updated_at = now() WHERE routing_usage.requests < $2
           RETURNING requests`,
          [month(), cap],
        );
        table = true;
        mem = { month: month(), n: r.rows[0] ? r.rows[0].requests : Math.max(here().n, cap) };
        return Boolean(r.rows[0]);
      } catch (err) {
        if (missing(err)) { table = false; console.error("Traffic usage is counted in memory only: the routing_usage table is missing (migration 015)."); }
        else console.error("Counting a traffic request failed:", err.message);
      }
    }
    const m = here();
    if (m.n >= cap) return false;
    m.n++;
    return true;
  }

  async function snapshot() {
    if (table !== false && pool) {
      try {
        const r = await pool.query("SELECT requests FROM routing_usage WHERE month = $1", [month()]);
        table = true;
        mem = { month: month(), n: r.rows[0] ? r.rows[0].requests : 0 };
      } catch (err) {
        if (missing(err)) table = false;
      }
    }
    const used = here().n, share = limit > 0 ? used / limit : 1;
    return { month: month(), used, limit, percent: Math.round(share * 100), level: share >= 1 ? "stopped" : share >= essentialOnlyAt ? "essential" : share >= warnAt ? "warning" : "normal", persisted: table === true };
  }

  return { take, snapshot };
}

module.exports = { create };
