// Turns a job's street address into map coordinates, so the field app can
// put jobs on the map and check a detailer is really at the job.
//
// Only the address text is sent out (never the client's name or phone):
//   1. U.S. Census Bureau geocoder (free, no key, official address ranges)
//   2. Photon / OpenStreetMap (set GEOCODER_URL to change it)
//   3. New York City's address search, for buildings known by a name
// Only exact house-number matches are accepted: a street-only match, or the
// right number on a different street, would put the pin in the wrong place.
//
// Jobs are in the NYC / New Jersey / Long Island area. The same street name
// exists in many states, so a match outside that area is treated as the wrong
// one: the address is looked up again pinned to the area (adding NY and NJ,
// and searching only inside it). If nothing in the area turns up, the answer
// is { outsideArea: true } rather than a pin in another state.
const CENSUS_URL = "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress";
const PHOTON_URL = process.env.GEOCODER_URL || "https://photon.komoot.io/api/";
const HEADERS = { Accept: "application/json", "User-Agent": "address-lookup/1.0" };

// Service area as a box: all of New Jersey, NYC, Long Island and the nearby
// parts of NY and CT. Override with FIELD_AREA="minLat,minLng,maxLat,maxLng".
const AREA = (() => {
  const v = String(process.env.FIELD_AREA || "").split(",").map(Number);
  const [minLat, minLng, maxLat, maxLng] = v.length === 4 && v.every(Number.isFinite) ? v : [38.9, -75.6, 41.7, -71.8];
  return { minLat, minLng, maxLat, maxLng };
})();
const CENTER = { lat: 40.73, lng: -73.95 }; // NYC: the closest match to here wins
const inArea = (p) => p.lat >= AREA.minLat && p.lat <= AREA.maxLat && p.lng >= AREA.minLng && p.lng <= AREA.maxLng;
const fromCenter = (p) => Math.hypot(p.lat - CENTER.lat, (p.lng - CENTER.lng) * Math.cos((CENTER.lat * Math.PI) / 180));

// All Census matches for a one-line address.
async function census(q) {
  const url = new URL(CENSUS_URL);
  url.searchParams.set("address", q);
  url.searchParams.set("benchmark", "Public_AR_Current");
  url.searchParams.set("format", "json");
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(6000) });
  if (!res.ok) return [];
  const matches = (await res.json())?.result?.addressMatches || [];
  return matches
    .filter((m) => m.coordinates)
    .map((m) => {
      const parts = String(m.matchedAddress || "").split(",").map((x) => x.trim());
      const first = /^(\S+)\s+(.*)$/.exec(parts[0] || "") || [];
      const zip = (/^\d{5}/.exec(parts[parts.length - 1] || "") || [""])[0];
      return { lat: m.coordinates.y, lng: m.coordinates.x, source: "census", housenumber: first[1] || "", street: first[2] || "", postcode: zip };
    });
}

// House-number matches from Photon. areaOnly searches inside the service area only.
async function photon(q, areaOnly) {
  const url = new URL(PHOTON_URL);
  url.searchParams.set("q", q);
  url.searchParams.set("limit", "10");
  url.searchParams.set("lang", "en");
  url.searchParams.set("lat", String(CENTER.lat));
  url.searchParams.set("lon", String(CENTER.lng));
  if (areaOnly) url.searchParams.set("bbox", [AREA.minLng, AREA.minLat, AREA.maxLng, AREA.maxLat].join(","));
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(6000) });
  if (!res.ok) return [];
  return ((await res.json()).features || [])
    .filter((f) => {
      const p = f.properties || {};
      return p.countrycode === "US" && p.housenumber && p.street && f.geometry && f.geometry.coordinates;
    })
    .map((f) => ({
      lat: f.geometry.coordinates[1],
      lng: f.geometry.coordinates[0],
      source: "photon",
      housenumber: f.properties.housenumber,
      street: f.properties.street,
      postcode: f.properties.postcode || "",
    }));
}

// Anything Photon knows by that text, with or without a house number: named
// buildings ("10 Halletts Point" stands on 2nd Street) are listed by name.
async function places(q) {
  const url = new URL(PHOTON_URL);
  url.searchParams.set("q", q);
  url.searchParams.set("limit", "10");
  url.searchParams.set("lang", "en");
  url.searchParams.set("lat", String(CENTER.lat));
  url.searchParams.set("lon", String(CENTER.lng));
  url.searchParams.set("bbox", [AREA.minLng, AREA.minLat, AREA.maxLng, AREA.maxLat].join(","));
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(6000) });
  if (!res.ok) return [];
  return ((await res.json()).features || [])
    .filter((f) => (f.properties || {}).countrycode === "US" && f.geometry && f.geometry.coordinates)
    .map((f) => ({
      lat: f.geometry.coordinates[1],
      lng: f.geometry.coordinates[0],
      source: "photon",
      name: f.properties.name || "",
      housenumber: f.properties.housenumber || "",
      street: f.properties.street || "",
      postcode: f.properties.postcode || "",
    }));
}

// New York City's own address search (free, no key, the five boroughs only).
// It knows buildings by the address on the door even when the official street
// is another one, so it does not depend on Photon being up.
const NYC_URL = process.env.NYC_GEOCODER_URL || "https://geosearch.planninglabs.nyc/v2/search";
async function nyc(q) {
  const url = new URL(NYC_URL);
  url.searchParams.set("text", q);
  url.searchParams.set("size", "10");
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(6000) });
  if (!res.ok) return [];
  return ((await res.json()).features || [])
    .filter((f) => f.properties && f.geometry && f.geometry.coordinates)
    .map((f) => ({
      lat: f.geometry.coordinates[1],
      lng: f.geometry.coordinates[0],
      source: "nyc",
      name: f.properties.name || "",
      housenumber: f.properties.housenumber || "",
      street: f.properties.street || "",
      postcode: f.properties.postalcode || "",
    }));
}

// Letters and digits only, for comparing names; and how many single-letter
// edits apart two of them are (spelling slips: "Halletts" / "Hallets").
const squash = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
function edits(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 9;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}
// A place found by name counts as the typed address when it starts with the
// same number, its name (or number + street) is the typed first line give or
// take a letter or two, and it is in the same zip code.
function samePlace(q, hit) {
  const first = q.split(",")[0];
  const num = (/^(\d+(?:-\d+)?)/.exec(first) || [])[1];
  const zip = (/\b(\d{5})(?:-\d{4})?\b(?!.*\b\d{5}\b)/.exec(q.slice((num || "").length)) || [])[1];
  if (!num || !zip || String(hit.postcode).slice(0, 5) !== zip) return false;
  const typed = squash(first);
  return [hit.name, `${hit.housenumber} ${hit.street}`].some((label) => {
    const got = squash(label);
    if (!got || (/^\d+/.exec(got) || [""])[0] !== num.replace(/\D/g, "")) return false;
    return edits(typed, got) <= (typed.length >= 12 ? 2 : 1);
  });
}

// Photon is a fuzzy search: asked for "120 Oak Ave" it will happily return
// "12 Oak St" or number 120 on another street. Only keep a result when its
// house number, street name and (if both have one) zip code match what was asked.
const SUFFIX = /^(st|street|ave|av|avenue|blvd|boulevard|rd|road|dr|drive|pl|place|ln|lane|ct|court|pkwy|parkway|ter|terrace|hwy|highway|way|cir|circle|sq|square|tpke|turnpike|expy|expressway|n|s|e|w|north|south|east|west)$/;
// "Tenth" and "10th" are the same street.
const ORDINALS = { first: "1", second: "2", third: "3", fourth: "4", fifth: "5", sixth: "6", seventh: "7", eighth: "8", ninth: "9", tenth: "10", eleventh: "11", twelfth: "12" };
const streetWords = (t) =>
  String(t || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean)
    .map((w) => ORDINALS[w] || w.replace(/^(\d+)(st|nd|rd|th)$/, "$1"))
    .filter((w) => !SUFFIX.test(w));
// The same street word, allowing a spelling slip in a longer name
// ("Delancy" / "Delancey"). Numbered streets must match exactly.
const sameWord = (a, b) => a === b || (!/\d/.test(a + b) && Math.min(a.length, b.length) >= 5 && edits(a, b) <= (Math.min(a.length, b.length) >= 9 ? 2 : 1));
// loose (Census): its street spelling can differ ("SAINT MARKS PL"), so one
// street word in common is enough; the house number must still be the same.
// Census does drift too: "120-55 Queens Blvd, NY" comes back as "55 Queens Ct".
// full: the whole typed address when q is only part of it (its zip is what a
// spelling-tolerant match has to agree with).
function sameAddress(q, hit, loose, full = q) {
  const m = /^(\d+(?:-\d+)?)[a-z]?\s+([^,]+)/i.exec(q);
  if (!m) return false;
  if (m[1].replace(/\D/g, "") !== String(hit.housenumber).replace(/\D/g, "")) return false;
  const asked = streetWords(m[2].replace(/\b\d{5}\b.*$/, ""));
  const got = streetWords(hit.street);
  if (loose) {
    if (!hit.street || got.some((w) => asked.includes(w))) return true;
    // A street spelled a letter off is only the same street in the same zip
    // code ("Hallett Ct" in another town is not "Halletts Point" in Astoria).
    const typedZip = (/\b(\d{5})(?:-\d{4})?\b(?!.*\b\d{5}\b)/.exec(full.replace(/^\d+(-\d+)?/, "")) || [])[1];
    return Boolean(typedZip && hit.postcode === typedZip && got.some((w) => asked.some((x) => sameWord(x, w))));
  }
  // Without commas the "street" part may run on into the city, so the result's
  // street words must all appear in what was asked, in order from the start.
  if (!got.length || !got.every((w, i) => asked[i] === w)) return false;
  const zip = (/\b(\d{5})(?:-\d{4})?\b(?!.*\b\d{5}\b)/.exec(q.slice(m[1].length)) || [])[1];
  return !(zip && hit.postcode && String(hit.postcode).slice(0, 5) !== zip);
}

// Tidy what was typed: apartment numbers and the country make the lookups
// miss, and calendar locations often have the zip glued to the next word.
const tidy = (q) =>
  q
    .replace(/\b(apt|apartment|unit|suite|ste|fl|floor|rm|room)\b\.?\s*#?\s*[\w-]+/gi, " ")
    .replace(/#\s*[\w-]+/g, " ")
    .replace(/(\d{5})(?=[A-Za-z])/g, "$1 ")
    .replace(/\b([NSEW])(\d+(?:st|nd|rd|th)?)\b/gi, "$1 $2") // "E17th street" -> "E 17th street"
    .replace(/,?\s*\b(united states( of america)?|usa|u\.s\.a?\.?)\s*$/i, "")
    .replace(/\s*,(\s*,)+/g, ",")
    .replace(/\s+,/g, ",")
    .replace(/\s+/g, " ")
    .replace(/[,\s]+$/, "")
    .trim();

// Does the address say where it is (a zip, a state, or a city after a comma)?
const hasPlace = (q) => /\b\d{5}\b/.test(q.replace(/^\d+(-\d+)?/, "")) || /\b(ny|nj|ct|new york|new jersey)\b/i.test(q) || q.includes(",");
// Place names that often end up stuck to the street ("Avenue CNew York").
const GLUED_CITIES = "New York|Brooklyn|Queens|Bronx|Staten Island|Long Island City|Jersey City|Astoria|Flushing|Jamaica|Bayside|Woodside|Hoboken|Newark|Yonkers";
const BOROUGHS = ["Queens", "Brooklyn", "Bronx", "New York", "Staten Island"];
const apart = (a, b) => Math.hypot(a.lat - b.lat, (a.lng - b.lng) * 0.758) * 111000; // metres, roughly

// A calendar location often carries the place's name in front of its address
// ("10 Example Point Apartments / 10 Example Point, Astoria, NY 11102"), on its
// own line or before a comma. The address proper is the last part that starts
// with the same house number.
function addressPart(text) {
  const raw = String(text || "");
  const num = (/^\s*(\d+(?:-\d+)?)\b/.exec(raw) || [])[1];
  if (!num) return raw;
  const starts = [...raw.matchAll(/(?:[\n,]|^)\s*(?=(\d+(?:-\d+)?)\s+[A-Za-z])/g)].filter((m) => m[1] === num);
  const last = starts[starts.length - 1];
  return last && last.index > 0 ? raw.slice(last.index).replace(/^[\n,\s]+/, "") : raw;
}

function create(lookups = { census, photon, places, nyc }) {
  // A lookup service that doesn't answer counts as "found nothing" for that
  // step, but is remembered: an address that then can't be placed is reported
  // as { unavailable: true } so it is looked up again later, not written off.
  let failures = 0;
  const safe = (fn, ...args) => fn(...args).then((r) => r || [], () => { failures++; return []; });
  const best = (hits) => hits.filter(inArea).sort((a, b) => fromCenter(a) - fromCenter(b))[0] || null;

  // `full` is the whole address when only part of it is searched, so its zip still has to agree.
  const photonExact = async (q, areaOnly, full = q) => (await safe(lookups.photon, q, areaOnly)).filter((h) => sameAddress(q, h) && sameAddress(full, h));
  const censusExact = async (q, full = q) => (await safe(lookups.census, q)).filter((h) => sameAddress(q, h, true, full));
  // Queens house numbers are written "109-13"; people often type "10913". The
  // OpenStreetMap data only knows the hyphen form, so that is tried as well.
  const hyphened = (q) => q.replace(/^(\d{2,3})(\d{2})(?=\s)/, "$1-$2");
  const pin = (h, extra) => ({ lat: h.lat, lng: h.lng, source: h.source, ...extra });

  // -> { lat, lng, source } | { outsideArea: true } | { ambiguous: true } | { unavailable: true } | null
  return async function geocode(address) {
    const before = failures;
    const found = await lookup(address);
    return !(found && found.lat) && failures !== before ? { ...(found || {}), unavailable: true } : found;
  };
  async function lookup(address) {
    const q = tidy(addressPart(address));
    if (!/^\d/.test(q)) return null; // no house number: can't be placed precisely

    // Just "120 Oak Ave", with no city, state or zip: the same address exists in
    // several boroughs. Try each; pin it only if exactly one place answers.
    if (!hasPlace(q)) {
      const found = [];
      const add = (h) => { if (h && inArea(h) && !found.some((f) => apart(f, h) < 300)) found.push(h); };
      const queens = hyphened(q);
      for (const b of BOROUGHS) {
        add(best(await censusExact(`${q}, ${b}, NY`)));
        if (b === "Queens" && queens !== q) add(best(await censusExact(`${queens}, Queens, NY`)));
      }
      if (!found.length) for (const v of new Set([q, queens])) for (const h of await photonExact(v, true)) add(h);
      if (found.length === 1) return pin(found[0], { relooked: true });
      return found.length > 1 ? { ambiguous: true } : null;
    }

    // 1. The address as written. Calendar locations pasted from several lines
    //    lose their line breaks ("12 Oak AveBrooklyn"), so if the text as typed
    //    finds nothing, try it with those run-together words split apart.
    const split = q
      .replace(/([a-z])([A-Z])/g, "$1, $2")
      .replace(new RegExp(`([A-Za-z0-9])(${GLUED_CITIES})\\b`, "g"), "$1, $2");
    const asWritten = [];
    let hit = null;
    for (const v of split === q ? [q] : [q, split]) {
      asWritten.push(...(await censusExact(v)));
      hit = best(asWritten);
      if (hit) return pin(hit);
      for (const pv of new Set([v, hyphened(v)])) asWritten.push(...(await photonExact(pv, false)));
      hit = best(asWritten);
      if (hit) return pin(hit);
    }

    // 2. Nothing in the area (or only somewhere far away): look again, pinned to the area.
    const street = split.split(",")[0].trim();
    const retries = [...new Set([`${q}, NY`, `${q}, NJ`, `${street}, NY`, `${street}, NJ`])];
    const nearby = [];
    for (const r of retries) {
      nearby.push(...(await censusExact(r, q)));
      hit = best(nearby);
      if (hit) return pin(hit, { relooked: true });
    }
    for (const pv of new Set([q, hyphened(q), street, hyphened(street)])) nearby.push(...(await photonExact(pv, true, q)));
    hit = best(nearby);
    if (hit) return pin(hit, { relooked: true });

    // 3. Not a plain street address: a building known by its name, or a street
    //    name spelled a letter off. Accepted only inside the same zip code.
    for (const byName of [lookups.nyc, lookups.places]) {
      if (!byName) continue;
      const named = [];
      for (const v of new Set([q, split])) {
        named.push(...(await safe(byName, v)).filter((h) => samePlace(v, h)));
        hit = best(named);
        if (hit) return pin(hit, { byName: true });
      }
    }

    return asWritten.length || nearby.length ? { outsideArea: true } : null;
  }
}

// Short maps links ("maps.apple/p/...", "maps.app.goo.gl/...") say nothing by
// themselves: the point is only known after following them. Only Apple and
// Google maps addresses are ever fetched, and a point outside the service area
// is not accepted.  -> { lat, lng, source: "link" } | null
const MAP_HOSTS = /^(maps\.apple(\.com)?|maps\.app\.goo\.gl|goo\.gl|(www\.|maps\.)?google\.com)$/i;
const NUM = "(-?\\d{1,3}\\.\\d{2,})";
const POINT_PATTERNS = [
  new RegExp(`[?&](?:coordinate|ll|sll|center|q|daddr|destination)=${NUM}(?:,|%2C)${NUM}`, "i"),
  new RegExp(`!3d${NUM}!4d${NUM}`),
  new RegExp(`@${NUM},${NUM}`),
  new RegExp(`"latitude"\\s*:\\s*${NUM}\\s*,\\s*"longitude"\\s*:\\s*${NUM}`),
  new RegExp(`latitude"\\s+content="${NUM}"[\\s\\S]{0,300}?longitude"\\s+content="${NUM}"`),
];
function pointIn(text) {
  for (const re of POINT_PATTERNS) {
    const m = re.exec(text);
    if (m) {
      const p = { lat: Number(m[1]), lng: Number(m[2]) };
      if (inArea(p)) return { ...p, source: "link" };
    }
  }
  return null;
}
async function resolveMapLink(link, fetchImpl = fetch) {
  let url = String(link || "").trim();
  try {
    for (let hop = 0; hop < 5; hop++) {
      const u = new URL(url);
      if (u.protocol !== "https:" || !MAP_HOSTS.test(u.hostname)) return null;
      const here = pointIn(decodeURIComponent(url));
      if (here) return here;
      const res = await fetchImpl(url, { redirect: "manual", headers: { Accept: "text/html", "User-Agent": "Mozilla/5.0 (address-lookup)" }, signal: AbortSignal.timeout(6000) });
      const next = res.headers.get("location");
      if (next) {
        url = new URL(next, url).href;
        continue;
      }
      return res.ok ? pointIn((await res.text()).slice(0, 600000)) : null;
    }
  } catch (err) {
    // unreadable link or the service didn't answer
  }
  return null;
}

module.exports = create();
module.exports.resolveMapLink = resolveMapLink;
module.exports.create = create;
module.exports.inArea = inArea;
