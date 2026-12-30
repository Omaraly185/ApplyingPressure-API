// Hourly forecast from the U.S. National Weather Service (api.weather.gov):
// free, no key, about six and a half days ahead. Only map coordinates are sent.
//
// Three requests per spot (the first is remembered for a day):
//   /points/{lat},{lng}                 -> which forecast grid square the spot is in
//   .../forecast/hourly                 -> per hour: temperature (F), chance of precipitation, wind, wording, icon
//   /gridpoints/{office}/{x},{y}        -> the raw grid: wind gusts (km/h) and snowfall (mm), each over a time span
//
// The hourly forecast has no gusts, so they come from the raw grid. An hour
// without a gust figure is left out (it shows as "weather pending") rather
// than passed off as calm.
const { parts } = require("./time");
const feelsLike = require("./feelsLike");

const BASE = "https://api.weather.gov";
const KMH_TO_MPH = 0.621371;
const HOUR = 3600000;

// "2026-12-29T17:00:00+00:00/PT2H" -> [startMs, endMs]
function span(validTime) {
  const [start, length] = String(validTime || "").split("/");
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(length || "");
  const from = Date.parse(start);
  if (!m || Number.isNaN(from)) return null;
  const ms = (Number(m[1]) || 0) * 24 * HOUR + (Number(m[2]) || 0) * HOUR + (Number(m[3]) || 0) * 60000;
  return ms > 0 ? [from, from + ms] : null;
}
// A grid property ({ uom, values: [{ validTime, value }] }) -> Map(hour start ms -> value)
function byHour(prop) {
  const out = new Map();
  for (const v of (prop && prop.values) || []) {
    const s = span(v.validTime);
    if (!s || v.value == null) continue;
    for (let t = Math.floor(s[0] / HOUR) * HOUR; t < s[1]; t += HOUR) out.set(t, Number(v.value));
  }
  return out;
}

module.exports = function weatherNws({ fetchImpl = fetch, userAgent = process.env.NWS_USER_AGENT || "(sales-desk-forecast)", now = () => Date.now(), wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const headers = { Accept: "application/geo+json", "User-Agent": userAgent };
  const grids = new Map(); // "lat,lng" -> { at, hourly, grid }
  // The service now and then answers 500 or 503 and is fine a moment later.
  async function get(url) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10000) });
      if (res.ok) return res.json();
      if (attempt >= 1 || res.status < 500) throw new Error(`weather service answered ${res.status}`);
      await wait(700);
    }
  }
  async function gridFor(lat, lng) {
    const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
    const hit = grids.get(key);
    if (hit && now() - hit.at < 24 * HOUR) return hit; // the grid square for a spot can change, so it is re-asked daily
    const p = (await get(`${BASE}/points/${lat.toFixed(4)},${lng.toFixed(4)}`)).properties || {};
    if (!p.forecastHourly || !p.forecastGridData) throw new Error("weather service has no forecast for that spot");
    const found = { at: now(), hourly: p.forecastHourly, grid: p.forecastGridData };
    if (grids.size > 500) grids.clear();
    grids.set(key, found);
    return found;
  }

  return {
    name: "nws",
    async hourly({ lat, lng }) {
      const g = await gridFor(lat, lng);
      const [hourly, raw] = await Promise.all([get(g.hourly), get(g.grid)]);
      const gusts = byHour(raw.properties && raw.properties.windGust);
      const snow = byHour(raw.properties && raw.properties.snowfallAmount);
      // "Feels like" (wind chill or heat index), in the raw grid as apparentTemperature.
      const felt = byHour(raw.properties && raw.properties.apparentTemperature);
      const feltIsF = /degF/.test(String((raw.properties && raw.properties.apparentTemperature && raw.properties.apparentTemperature.uom) || ""));
      const gustUnit = String((raw.properties && raw.properties.windGust && raw.properties.windGust.uom) || "");
      const toMph = /km_h/.test(gustUnit) ? KMH_TO_MPH : /m_s/.test(gustUnit) ? 2.23694 : /kn|kt/.test(gustUnit) ? 1.15078 : NaN;
      const out = new Map();
      for (const p of (hourly.properties && hourly.properties.periods) || []) {
        const start = Date.parse(p.startTime);
        const hourStart = Math.floor(start / HOUR) * HOUR;
        const gust = gusts.get(hourStart);
        if (Number.isNaN(start) || !Number.isFinite(Number(p.temperature)) || gust == null || Number.isNaN(toMph)) continue;
        const tempF = p.temperatureUnit === "C" ? (Number(p.temperature) * 9) / 5 + 32 : Number(p.temperature);
        const rainPct = Number((p.probabilityOfPrecipitation && p.probabilityOfPrecipitation.value) || 0);
        const snowing = (snow.get(hourStart) || 0) > 0;
        const snowWord = /snow|sleet|flurr|wintry|ice|freezing/i.test(p.shortForecast || "");
        const at = parts(start);
        const windMph = Math.max(0, ...(String(p.windSpeed || "").match(/\d+/g) || []).map(Number)); // "10 to 15 mph" -> 15
        const f = felt.get(hourStart);
        out.set(`${at.date}|${at.hour}`, {
          tempF,
          feelsLikeF: f == null ? feelsLike(tempF, windMph) : Math.round(feltIsF ? f : (f * 9) / 5 + 32), // worked out from the wind when the grid has no figure
          windMph,
          gustMph: Math.round(gust * toMph),
          rainPct,
          // No separate snow chance is published: when the wording or the snowfall figure says snow, the chance of precipitation is the chance of snow.
          snowPct: snowing || snowWord ? rainPct : 0,
          willSnow: snowing,
          condition: p.shortForecast || "",
          icon: /^https:\/\/api\.weather\.gov\/icons\//.test(p.icon || "") ? p.icon : "",
          isDay: Boolean(p.isDaytime),
        });
      }
      return out;
    },
  };
};
module.exports.span = span;
module.exports.byHour = byHour;
