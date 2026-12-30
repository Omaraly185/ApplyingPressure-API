// Hourly weather for the Sales Desk: the forecast (asked by this server only)
// and the rules that turn an hour's forecast into "fine", "caution",
// "warning" or "can't work".
//
// The forecast comes from the U.S. National Weather Service (weatherNws.js:
// free, no key). WeatherAPI.com is used instead when WEATHERAPI_KEY is set.
//
// A missing forecast is never treated as good weather: it is "pending".
const { parts } = require("./time");
const feelsLike = require("./feelsLike");

const RANK = { ok: 0, caution: 1, warning: 2, pending: 3, unavailable: 4 };
const worst = (levels) => levels.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), "ok");

// One hour's forecast -> { level, label, reasons: [{ level, code, label }] }.
// hour: { tempF, gustMph, rainPct, snowPct, willSnow } or null/undefined.
// (feelsLikeF is shown next to the temperature; the limits use the temperature itself.)
function rateHour(hour, t) {
  if (!hour || !Number.isFinite(hour.tempF)) return { level: "pending", label: "Weather pending", reasons: [{ level: "pending", code: "pending", label: "Weather pending" }] };
  const reasons = [];
  const add = (level, code, label) => reasons.push({ level, code, label });
  if (hour.tempF < t.minTempF) add("unavailable", "cold", "Too cold");
  if (Number.isFinite(hour.gustMph) && hour.gustMph > t.maxGustMph) add("unavailable", "wind", "High wind");
  if (hour.willSnow || (Number.isFinite(hour.snowPct) && hour.snowPct >= t.snowChancePct)) add("unavailable", "snow", "Snow");
  if (hour.tempF >= t.minTempF && hour.tempF < t.cautionBelowTempF) add("caution", "chilly", "Cold");
  if (Number.isFinite(hour.gustMph) && hour.gustMph >= t.cautionFromGustMph && hour.gustMph <= t.maxGustMph) add("caution", "gusty", "Gusty");
  if (Number.isFinite(hour.rainPct) && hour.rainPct > t.maxRainPct) add("unavailable", "rain", "Rain");
  reasons.sort((a, b) => RANK[b.level] - RANK[a.level]);
  const level = worst(reasons.map((r) => r.level));
  return { level, label: reasons.length ? reasons[0].label : "", reasons };
}

// A job from startMs to endMs: every hour it touches has to be rated, and the
// worst one decides. hours: Map("YYYY-MM-DD|H" -> forecast hour).
function rateWindow(startMs, endMs, hours, t) {
  const seen = new Map();
  for (let ms = startMs; ms < endMs; ms += 15 * 60000) {
    const p = parts(ms);
    const key = `${p.date}|${p.hour}`;
    if (!seen.has(key)) seen.set(key, rateHour(hours.get(key), t));
  }
  const rated = [...seen.values()];
  const reasons = [];
  for (const r of rated) for (const x of r.reasons) if (!reasons.some((y) => y.code === x.code)) reasons.push(x);
  reasons.sort((a, b) => RANK[b.level] - RANK[a.level]);
  return { level: worst(rated.map((r) => r.level)), label: reasons.length ? reasons[0].label : "", reasons };
}

// ---- where the forecast comes from -----------------------------------------

// WeatherAPI.com: https://www.weatherapi.com/docs/  (forecast.json)
function weatherApi({ key, days, fetchImpl = fetch }) {
  return {
    name: "weatherapi",
    async hourly({ lat, lng }) {
      const url = `https://api.weatherapi.com/v1/forecast.json?key=${encodeURIComponent(key)}&q=${lat.toFixed(3)},${lng.toFixed(3)}&days=${days}&aqi=no&alerts=no`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(9000) });
      if (!res.ok) throw new Error(`weather service answered ${res.status}`);
      const body = await res.json();
      const out = new Map();
      for (const day of (body.forecast && body.forecast.forecastday) || []) {
        for (const h of day.hour || []) {
          const p = parts(h.time_epoch * 1000); // by the moment itself, not the text, so the timezone is always ours
          out.set(`${p.date}|${p.hour}`, {
            tempF: Number(h.temp_f),
            feelsLikeF: Number.isFinite(Number(h.feelslike_f)) ? Math.round(Number(h.feelslike_f)) : feelsLike(Number(h.temp_f), Number(h.wind_mph)),
            windMph: Number(h.wind_mph),
            gustMph: Number(h.gust_mph),
            rainPct: Number(h.chance_of_rain),
            snowPct: Number(h.chance_of_snow),
            willSnow: Number(h.will_it_snow) === 1,
            condition: (h.condition && h.condition.text) || "",
            icon: h.condition && h.condition.icon ? String(h.condition.icon).replace(/^\/\//, "https://") : "",
            isDay: Number(h.is_day) === 1,
          });
        }
      }
      return out;
    },
  };
}

// Which source to use: the National Weather Service unless a WeatherAPI.com
// key is set. SALES_WEATHER=nws | weatherapi | none picks one outright. The
// made-up forecast is for development only: it has to be asked for
// (SALES_WEATHER_MOCK=1) and is refused on a deployed server.
function pickProvider(env = process.env, config) {
  const deployed = env.NODE_ENV === "production" || Boolean(env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID);
  const want = String(env.SALES_WEATHER || "").toLowerCase();
  if (want === "none") return null;
  if (want === "nws") return require("./weatherNws")();
  if (env.WEATHERAPI_KEY && want !== "mock") return weatherApi({ key: env.WEATHERAPI_KEY, days: config.forecastDays });
  if (want === "weatherapi") return null; // asked for, but there is no key
  if ((env.SALES_WEATHER_MOCK === "1" || want === "mock") && !deployed) return require("./weatherMock")();
  return require("./weatherNws")();
}

// Forecasts are kept for `cacheMinutes` per spot (about 1 km), so switching
// dates or re-checking a ZIP doesn't ask again. Never throws.
// -> { hours: Map, source, problem }   problem: "" | "not set up" | "unavailable"
function create({ provider, cacheMinutes = 45, now = () => Date.now() }) {
  const cache = new Map(); // "lat,lng" -> { at, hours } or { promise }
  async function hourly(point) {
    if (!provider) return { hours: new Map(), source: "none", problem: "not set up" };
    const key = `${point.lat.toFixed(2)},${point.lng.toFixed(2)}`;
    const have = cache.get(key);
    if (have && have.hours && now() - have.at < cacheMinutes * 60000) return { hours: have.hours, source: provider.name, problem: "" };
    if (have && have.promise) return have.promise; // two screens asking at once share one request
    const promise = provider
      .hourly(point)
      .then((hours) => {
        if (cache.size > 300) cache.clear();
        cache.set(key, { at: now(), hours });
        return { hours, source: provider.name, problem: "" };
      })
      .catch((err) => {
        console.error("Sales weather:", err.message);
        // An older forecast is better than none while the service is down.
        if (have && have.hours) { cache.set(key, have); return { hours: have.hours, source: provider.name, problem: "" }; }
        cache.delete(key);
        return { hours: new Map(), source: provider.name, problem: "unavailable" };
      });
    cache.set(key, { ...(have || {}), promise });
    return promise;
  }
  return { hourly, source: provider ? provider.name : "none" };
}

module.exports = { rateHour, rateWindow, worst, RANK, weatherApi, pickProvider, create };
