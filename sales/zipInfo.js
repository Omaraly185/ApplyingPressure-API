// What a ZIP code is and where: its place name, a point inside it and its
// outline for the map. Whether we SERVE it is decided by serviceArea.js alone;
// nothing here can make a ZIP served or not.
//
// Sources (free, no key; only the ZIP itself is sent):
//   - U.S. Census TIGERweb: the ZIP Code Tabulation Area outline and its
//     internal point. Some ZIPs (single buildings, PO boxes) have no outline.
//   - Zippopotam.us: the place name and state, and a point when there is no outline.
const TIGER = process.env.SALES_ZCTA_URL || "https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/PUMA_TAD_TAZ_UGA_ZCTA/MapServer/1/query";
const PLACES = process.env.SALES_ZIP_PLACE_URL || "https://api.zippopotam.us/us/";
const HEADERS = { Accept: "application/json", "User-Agent": "zip-lookup/1.0" };

// New York City ZIPs say which borough they are in by their first three digits.
function borough(zip) {
  const p = Number(String(zip).slice(0, 3));
  if (p >= 100 && p <= 102) return "Manhattan";
  if (p === 103) return "Staten Island";
  if (p === 104) return "Bronx";
  if (p === 112) return "Brooklyn";
  if (zip === "11004" || zip === "11005") return "Queens";
  if (p === 111 || p === 113 || p === 114 || p === 116) return "Queens";
  return "";
}

async function outline(zip, fetchImpl) {
  const q = new URLSearchParams({ where: `ZCTA5='${zip}'`, outFields: "ZCTA5,INTPTLAT,INTPTLON", returnGeometry: "true", outSR: "4326", f: "geojson", geometryPrecision: "5", maxAllowableOffset: "0.0002" });
  const res = await fetchImpl(`${TIGER}?${q}`, { headers: HEADERS, signal: AbortSignal.timeout(9000) });
  if (!res.ok) throw new Error(`outline service answered ${res.status}`);
  const f = ((await res.json()).features || [])[0];
  if (!f || !f.geometry) return null;
  const lat = Number(f.properties && f.properties.INTPTLAT), lng = Number(f.properties && f.properties.INTPTLON);
  return { boundary: f.geometry, center: Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null };
}

async function place(zip, fetchImpl) {
  const res = await fetchImpl(`${PLACES}${zip}`, { headers: HEADERS, signal: AbortSignal.timeout(7000) });
  if (res.status === 404) return { known: false };
  if (!res.ok) throw new Error(`place service answered ${res.status}`);
  const p = ((await res.json()).places || [])[0];
  if (!p) return { known: false };
  const lat = Number(p.latitude), lng = Number(p.longitude);
  return { known: true, place: p["place name"] || "", state: p["state abbreviation"] || "", center: Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null };
}

function create({ fetchImpl = fetch } = {}) {
  const cache = new Map();
  // -> { zip, exists (true | false | null = couldn't check), place, state, borough, center, boundary, approxCenter }
  async function lookup(zip) {
    if (cache.has(zip)) return cache.get(zip);
    const [o, p] = await Promise.all([
      outline(zip, fetchImpl).catch((err) => { console.error("ZIP outline:", err.message); return undefined; }),
      place(zip, fetchImpl).catch((err) => { console.error("ZIP place:", err.message); return undefined; }),
    ]);
    const info = {
      zip,
      exists: o || (p && p.known) ? true : o === null && p && p.known === false ? false : null,
      place: (p && p.place) || "",
      state: (p && p.state) || "",
      borough: borough(zip),
      center: (o && o.center) || (p && p.center) || null,
      boundary: (o && o.boundary) || null,
    };
    // Only complete answers are remembered, so a service that was down is asked again.
    if (o !== undefined && p !== undefined) {
      if (cache.size > 2000) cache.clear();
      cache.set(zip, info);
    }
    return info;
  }
  return { lookup };
}

module.exports = { create, borough };
