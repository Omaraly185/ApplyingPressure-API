// TomTom Routing API (Calculate Route): traffic-aware driving time between two
// points for a given departure time.
//   https://docs.tomtom.com/routing-api/documentation/tomtom-maps/v1/calculate-route
//
// For a departure in the future TomTom uses its typical speeds for that day of
// the week and time of day; for "now" it adds live traffic. Only coordinates
// and a time are sent, never names or addresses. The key stays on the server
// (TOMTOM_API_KEY) and never appears in errors or logs.
//
// This is one "traffic provider": { name, route({ from, to, departAt, geometry, vehicle, avoidTolls }) -> estimate }.
// traffic.js is the only caller; replacing TomTom means writing another file like this one.
const { iso } = require("./time");

const BASE = "https://api.tomtom.com/routing/1/calculateRoute";
const fail = (code, message) => Object.assign(new Error(message), { code });
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : null);

// estimate: {
//   distanceMiles, durationMinutes, trafficDelayMinutes (null when not known),
//   departureTime, estimatedArrivalTime, calculatedAt (ISO), routeGeometry ([[lat, lng], ...], only when asked for)
// }
function tomtom({ key, fetchImpl = fetch, timeoutMs = 8000, now = () => Date.now() }) {
  return {
    name: "tomtom",
    async route({ from, to, departAt, geometry = false, vehicle = {}, avoidTolls = false }) {
      const q = new URLSearchParams({
        key,
        traffic: "true",
        routeType: "fastest",
        travelMode: vehicle.travelMode || "car",
        computeTravelTimeFor: "all",
        routeRepresentation: geometry ? "polyline" : "summaryOnly",
      });
      // A departure that is now (or already past) is asked as "now", which is the default.
      const future = Number.isFinite(departAt) && departAt > now() + 60000;
      const leaving = future ? departAt : now();
      if (future) q.set("departAt", iso(departAt));
      if (vehicle.commercial) q.set("vehicleCommercial", "true");
      if (num(vehicle.weightKg)) q.set("vehicleWeight", String(Math.round(vehicle.weightKg)));
      if (num(vehicle.lengthM)) q.set("vehicleLength", String(vehicle.lengthM));
      if (num(vehicle.widthM)) q.set("vehicleWidth", String(vehicle.widthM));
      if (num(vehicle.heightM)) q.set("vehicleHeight", String(vehicle.heightM));
      if (avoidTolls) q.append("avoid", "tollRoads");
      const place = (p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;

      let res;
      try {
        res = await fetchImpl(`${BASE}/${place(from)}:${place(to)}/json?${q}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        throw fail(err && err.name === "TimeoutError" ? "timeout" : "network", "the traffic service didn't answer");
      }
      if (!res.ok) {
        const code = res.status === 429 ? "rate" : res.status === 403 ? "denied" : res.status === 400 ? "bad_input" : "unavailable";
        throw fail(code, `the traffic service answered ${res.status}`);
      }
      const body = await res.json().catch(() => null);
      const route = body && Array.isArray(body.routes) ? body.routes[0] : null;
      const s = route && route.summary;
      const seconds = s ? num(s.travelTimeInSeconds) : null, metres = s ? num(s.lengthInMeters) : null;
      // An answer without a usable time is an error, never "0 minutes".
      if (seconds == null || seconds < 0 || metres == null || metres < 0 || (seconds === 0 && metres > 200)) throw fail("bad_response", "the traffic service sent an answer we couldn't read");

      // The delay: this drive against the same drive on empty roads when that is given, else TomTom's own delay figure.
      const free = num(s.noTrafficTravelTimeInSeconds), own = num(s.trafficDelayInSeconds);
      const delay = free != null ? Math.max(0, seconds - free) : own;
      const date = (v, fallback) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : new Date(fallback).toISOString());
      const out = {
        distanceMiles: Math.round((metres / 1609.344) * 10) / 10,
        durationMinutes: Math.max(1, Math.round(seconds / 60)),
        trafficDelayMinutes: delay == null ? null : Math.round(delay / 60),
        departureTime: date(s.departureTime, leaving),
        estimatedArrivalTime: date(s.arrivalTime, leaving + seconds * 1000),
        calculatedAt: new Date(now()).toISOString(),
      };
      if (geometry) {
        out.routeGeometry = (route.legs || []).flatMap((l) => l.points || []).map((p) => [num(p.latitude), num(p.longitude)]).filter((p) => p[0] != null && p[1] != null);
      }
      return out;
    },
  };
}

module.exports = tomtom;
