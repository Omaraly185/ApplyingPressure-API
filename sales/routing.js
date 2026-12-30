// Driving times and route lines for the Sales Desk.
//
// The rest of the code only uses `times(points)` and `line(points)` from
// create(), so the service behind them can be swapped: a provider is
//   { name, table(points) -> minutes[][] , route(points) -> { minutes, line: [[lat, lng], ...] } }
// The default is OSRM (the same public server the field app's trip map uses;
// set SALES_OSRM_URL to point at another OSRM server).
//
// Only coordinates are sent out, never names or addresses.
const HEADERS = { Accept: "application/json", "User-Agent": "sales-desk-routing/1.0" };
const pair = (p) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`;

function osrm({ base = process.env.SALES_OSRM_URL || "https://router.project-osrm.org", fetchImpl = fetch } = {}) {
  const root = String(base).replace(/\/+$/, "");
  const get = async (url) => {
    const res = await fetchImpl(url, { headers: HEADERS, signal: AbortSignal.timeout(9000) });
    if (!res.ok) throw new Error(`routing service answered ${res.status}`);
    const body = await res.json();
    if (body.code !== "Ok") throw new Error(`routing service said ${body.code}`);
    return body;
  };
  return {
    name: "osrm",
    async table(points) {
      const body = await get(`${root}/table/v1/driving/${points.map(pair).join(";")}?annotations=duration`);
      return body.durations.map((row) => row.map((s) => (s == null ? null : s / 60)));
    },
    async route(points) {
      const body = await get(`${root}/route/v1/driving/${points.map(pair).join(";")}?overview=full&geometries=geojson`);
      const r = body.routes[0];
      return { minutes: r.duration / 60, line: r.geometry.coordinates.map(([lng, lat]) => [lat, lng]) };
    },
  };
}

// Straight-line miles between two points.
function miles(a, b) {
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.sqrt(h));
}

function create({ provider = osrm(), config, now = () => Date.now() }) {
  const cache = new Map(); // "from>to" -> { at, minutes }
  const id = (p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;
  const rough = (a, b) => (miles(a, b) * config.roadFactor * 60) / config.mph;
  const placed = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng);

  // points: [{ key, lat, lng }] (lat/lng missing = a stop that couldn't be placed).
  // -> travel(fromKey, toKey) -> { minutes, approx }   approx: a rough estimate, not a routed time
  async function times(points) {
    const list = points.filter(placed);
    const fresh = (a, b) => {
      const hit = cache.get(`${id(a)}>${id(b)}`);
      return hit && now() - hit.at < config.cacheHours * 3600000 ? hit : null;
    };
    const missing = list.some((a) => list.some((b) => a !== b && id(a) !== id(b) && !fresh(a, b)));
    let failed = false;
    if (missing && provider && list.length > 1) {
      try {
        const unique = [...new Map(list.map((p) => [id(p), p])).values()];
        const table = await provider.table(unique);
        if (cache.size > 20000) cache.clear();
        unique.forEach((a, i) => unique.forEach((b, j) => {
          if (i !== j && table[i] && table[i][j] != null) cache.set(`${id(a)}>${id(b)}`, { at: now(), minutes: table[i][j] });
        }));
      } catch (err) {
        failed = true;
        console.error("Sales routing:", err.message);
      }
    }
    const byKey = new Map(points.map((p) => [p.key, p]));
    const travel = (fromKey, toKey) => {
      const a = byKey.get(fromKey), b = byKey.get(toKey);
      if (!placed(a) || !placed(b)) return { minutes: config.unknownMinutes, approx: true, unknown: true };
      if (id(a) === id(b)) return { minutes: 0, approx: false };
      const hit = fresh(a, b);
      return hit ? { minutes: Math.round(hit.minutes), approx: false } : { minutes: Math.round(rough(a, b)), approx: true };
    };
    travel.failed = failed || !provider;
    return travel;
  }

  // The road line through the points, in order. Falls back to straight lines.
  async function line(points) {
    const list = points.filter(placed);
    if (list.length < 2) return { minutes: 0, line: list.map((p) => [p.lat, p.lng]), approx: true };
    try {
      if (!provider) throw new Error("no routing service");
      const r = await provider.route(list);
      return { minutes: Math.round(r.minutes), line: r.line, approx: false };
    } catch (err) {
      console.error("Sales route line:", err.message);
      let minutes = 0;
      for (let i = 1; i < list.length; i++) minutes += rough(list[i - 1], list[i]);
      return { minutes: Math.round(minutes), line: list.map((p) => [p.lat, p.lng]), approx: true };
    }
  }

  return { times, line };
}

module.exports = { create, osrm, miles };
