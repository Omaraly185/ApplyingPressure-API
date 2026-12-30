// The one place traffic-aware driving times are asked for (Sales Desk openings
// and the detailers' "leave by" time). Everything that keeps us inside the
// monthly allowance lives here:
//   - every request is counted first (usage.js) and refused when the allowance is used up
//   - the same question asked twice at once shares one request
//   - answers are remembered for a while (the caller says how long)
//   - only a few requests run at the same time, spaced a little apart
//   - a "too many requests" answer is tried once more after a moment; if that
//     fails too, nothing is sent for a minute
//
// The service behind it is a provider (tomtom.js); nothing else knows it is TomTom.
//
//   estimate({ from, to, departAt, priority, geometry, cacheKey, cacheMs }) -> estimate (see tomtom.js)
//   It throws an Error with a code when there is no answer: "off" (not set up),
//   "bad_input", "quota", "rate", "timeout", "network", "denied", "unavailable",
//   "bad_response". A missing answer is never turned into a number.
const usageLib = require("./usage");

const fail = (code, message) => Object.assign(new Error(message), { code });
const placed = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
const spot = (p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;

function create({ provider, usage, rules, vehicle = {}, now = () => Date.now(), wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const cfg = rules.tomtom;
  const cache = new Map(); // key -> { until, value }
  const flying = new Map(); // key -> the request in flight
  const waiting = [];
  let active = 0, pausedUntil = 0, lastSent = 0;
  // Requests leave at least minGapMs apart (by the real clock).
  const turn = async () => {
    const gap = cfg.minGapMs || 0;
    const at = Math.max(Date.now(), lastSent + gap);
    lastSent = at;
    if (at > Date.now()) await wait(at - Date.now());
  };

  const slot = () => new Promise((go) => { if (active < cfg.maxAtOnce) { active++; go(); } else waiting.push(go); });
  const release = () => { const next = waiting.shift(); if (next) next(); else active--; };

  async function estimate({ from, to, departAt, priority = "normal", geometry = false, cacheKey, cacheMs = 10 * 60000 }) {
    if (!provider) throw fail("off", "traffic times aren't set up");
    if (!placed(from) || !placed(to)) throw fail("bad_input", "a place couldn't be put on the map");
    const key = `${cacheKey || `${spot(from)}>${spot(to)}|${Math.floor((departAt || now()) / (15 * 60000))}`}|${geometry ? "g" : ""}`;
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.value;
    if (flying.has(key)) return flying.get(key);

    const run = (async () => {
      if (now() < pausedUntil) throw fail("rate", "the traffic service asked us to slow down");
      if (!(await usage.take(priority))) throw fail("quota", "this month's traffic requests are used up");
      await slot();
      try {
        const ask = () => provider.route({ from, to, departAt, geometry, vehicle, avoidTolls: Boolean(rules.avoidTolls) });
        await turn();
        const value = await ask().catch(async (err) => {
          // "Too many requests": once more after a moment (counted as another request).
          if (err.code !== "rate" || !(await usage.take(priority))) throw err;
          await wait(1500);
          await turn();
          return ask();
        });
        if (cache.size > 5000) cache.clear();
        cache.set(key, { until: now() + cacheMs, value });
        return value;
      } catch (err) {
        if (err.code === "rate") pausedUntil = now() + 60000;
        throw err.code ? err : fail("unavailable", "the traffic service failed");
      } finally {
        release();
      }
    })();
    flying.set(key, run);
    try { return await run; } finally { flying.delete(key); }
  }

  // What the screens are told: is traffic on, and how much of the month is used.
  async function status() {
    const u = await usage.snapshot();
    return { provider: provider ? provider.name : null, traffic: Boolean(provider), usage: u };
  }

  return { estimate, status, available: Boolean(provider), name: provider ? provider.name : null };
}

// The service as the server runs it: TomTom when TOMTOM_API_KEY is set. Without
// a key there are no traffic times and everything falls back to plain driving
// times. (SALES_TRAFFIC=mock gives made-up traffic, never on a deployed server.)
function fromEnv({ pool, config, env = process.env }) {
  const deployed = env.NODE_ENV === "production" || Object.keys(env).some((k) => k.startsWith("RAILWAY_"));
  const cfg = config.travel.tomtom;
  let provider = null;
  if (env.SALES_TRAFFIC === "mock" && !deployed) provider = require("./trafficMock")();
  else if (env.TOMTOM_API_KEY && env.SALES_TRAFFIC !== "off") provider = require("./tomtom")({ key: env.TOMTOM_API_KEY, timeoutMs: cfg.timeoutMs });
  const usage = usageLib.create({ pool, limit: cfg.monthlyLimit, warnAt: cfg.warnAt, essentialOnlyAt: cfg.essentialOnlyAt });
  return create({ provider, usage, rules: config.travel, vehicle: config.vans[0].vehicle });
}

module.exports = { create, fromEnv };
