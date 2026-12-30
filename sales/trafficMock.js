// DEVELOPMENT ONLY. Made-up "traffic" so the travel features can be tried
// without a TomTom key: the straight-line estimate, slower in the rush hours.
// Only used when SALES_TRAFFIC=mock and the server is not deployed (traffic.js).
const { parts } = require("./time");
const { miles } = require("./routing");

module.exports = function trafficMock({ now = () => Date.now() } = {}) {
  return {
    name: "mock",
    async route({ from, to, departAt, geometry }) {
      const leaving = Number.isFinite(departAt) && departAt > now() ? departAt : now();
      const hour = parts(leaving).hour;
      const free = (miles(from, to) * 1.4 * 60) / 22;
      const minutes = Math.max(1, Math.round(free * ((hour >= 7 && hour < 10) || (hour >= 16 && hour < 19) ? 1.45 : 1.15)));
      return {
        distanceMiles: Math.round(miles(from, to) * 1.4 * 10) / 10,
        durationMinutes: minutes,
        trafficDelayMinutes: Math.max(0, Math.round(minutes - free)),
        departureTime: new Date(leaving).toISOString(),
        estimatedArrivalTime: new Date(leaving + minutes * 60000).toISOString(),
        calculatedAt: new Date(now()).toISOString(),
        ...(geometry ? { routeGeometry: [[from.lat, from.lng], [to.lat, to.lng]] } : {}),
      };
    },
  };
};
