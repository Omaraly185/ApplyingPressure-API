// Saved map positions of job addresses (table address_positions, migration
// 014). An address is looked up once: after that its position comes from the
// database, so old bookings cost nothing to put on the map and an outage of a
// lookup service doesn't matter for addresses already found.
//
// Without the table (migration not applied) everything still works from the
// in-memory copy, as before.
const RETRY_MS = 7 * 24 * 3600 * 1000; // a "not found" is tried again after a week

// Same key for "12 Oak Ave, Brooklyn" however it was spaced or punctuated.
const keyOf = (address, link) =>
  link ? `link:${String(link).trim().slice(0, 500)}` : String(address || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 250);

const fromRow = (r) =>
  r.result === "found"
    ? { found: true, lat: Number(r.lat), lng: Number(r.lng) }
    : { found: false, outsideArea: r.result === "outside", ambiguous: r.result === "ambiguous" };

module.exports = function fieldPlaces({ pool, geocode, resolveMapLink, now = () => Date.now() }) {
  const memory = new Map(); // key -> answer
  let tableOk = null;
  async function hasTable() {
    if (tableOk !== true) {
      try {
        tableOk = Boolean((await pool.query("SELECT to_regclass('address_positions') AS t")).rows[0].t);
      } catch (err) {
        return false;
      }
    }
    return tableOk;
  }
  const fresh = (r) => r.result === "found" || now() - new Date(r.checked_at).getTime() < RETRY_MS;

  // Saved answers for many addresses at once, without looking anything up.
  // -> Map(key -> answer)
  async function saved(keys) {
    const out = new Map();
    const want = [...new Set(keys.filter(Boolean))];
    const missing = [];
    for (const k of want) memory.has(k) ? out.set(k, memory.get(k)) : missing.push(k);
    if (missing.length && (await hasTable())) {
      try {
        const { rows } = await pool.query("SELECT address_key, result, lat, lng, checked_at FROM address_positions WHERE address_key = ANY($1)", [missing]);
        for (const r of rows.filter(fresh)) {
          const a = fromRow(r);
          if (a.found) remember(r.address_key, a);
          out.set(r.address_key, a);
        }
      } catch (err) {
        console.error("Could not read saved address positions:", err.message);
      }
    }
    return out;
  }
  function remember(key, answer) {
    if (memory.size > 5000) memory.clear();
    memory.set(key, answer);
  }

  // The answer for one address, looked up if it isn't saved yet.
  // -> { found, lat, lng } | { found: false, outsideArea, ambiguous } | { found: false, unavailable: true }
  async function find(address, link) {
    const key = keyOf(address, link);
    const have = (await saved([key])).get(key) || memory.get(key);
    if (have) return have;
    const hit = link ? await resolveMapLink(link) : await geocode(address);
    const found = Boolean(hit && Number.isFinite(hit.lat) && Number.isFinite(hit.lng));
    // A lookup service didn't answer: say so and don't save it, so the address is tried again.
    if (!found && hit && hit.unavailable) return { found: false, unavailable: true };
    const result = found ? "found" : hit && hit.outsideArea ? "outside" : hit && hit.ambiguous ? "ambiguous" : "none";
    const answer = fromRow({ result, lat: hit && hit.lat, lng: hit && hit.lng });
    remember(key, answer);
    if (await hasTable()) {
      try {
        await pool.query(
          `INSERT INTO address_positions (address_key, result, lat, lng, source, checked_at) VALUES ($1, $2, $3, $4, $5, now())
           ON CONFLICT (address_key) DO UPDATE SET result = EXCLUDED.result, lat = EXCLUDED.lat, lng = EXCLUDED.lng, source = EXCLUDED.source, checked_at = now()`,
          [key, result, found ? hit.lat : null, found ? hit.lng : null, found ? hit.source || (link ? "link" : null) : null],
        );
      } catch (err) {
        console.error("Could not save an address position:", err.message);
      }
    }
    return answer;
  }

  // Puts saved positions on jobs before they are sent to the app: `coords` for
  // a found address, `place` ({ outsideArea, ambiguous }) for one known not to
  // be placeable. Jobs with nothing saved are left for the app to ask about.
  async function attach(jobs) {
    // A job corrected in the app is placed by its corrected address.
    const addressOf = (j) => (j.report && j.report.job && j.report.job.address != null ? j.report.job.address : j.address) || "";
    const keyFor = (j) => (addressOf(j) ? keyOf(addressOf(j)) : j.mapUrl ? keyOf("", j.mapUrl) : "");
    const todo = jobs.filter((j) => !j.coords && keyFor(j));
    if (!todo.length) return;
    const answers = await saved(todo.map(keyFor));
    for (const j of todo) {
      const a = answers.get(keyFor(j));
      if (!a) continue;
      if (a.found) j.coords = { lat: a.lat, lng: a.lng };
      else j.place = { outsideArea: a.outsideArea, ambiguous: a.ambiguous };
    }
  }

  return { find, saved, attach, keyOf };
};
module.exports.keyOf = keyOf;
