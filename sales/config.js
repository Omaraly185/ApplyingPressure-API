// Sales Desk settings: everything a manager might change lives here (and in
// serviceArea.js for where we work), not in the screens.
//
// ASSUMPTIONS to confirm with the business are marked "ASSUMED".
const { clock } = require("./time");

const point = (text) => {
  const v = String(text || "").split(",").map(Number);
  return v.length === 2 && v.every(Number.isFinite) ? { lat: v[0], lng: v[1] } : null;
};

module.exports = {
  // One entry per van. The schedule and recommendations are worked out per
  // van, so adding a second one is a new entry here (plus telling the calendar
  // which van a job belongs to: see vanOf in index.js).
  vans: [
    {
      id: "van1",
      name: "Van 1",
      // Where the van starts and ends every day: Astoria Park, Queens.
      // SALES_VAN_BASE="lat,lng" (and SALES_VAN_BASE_NAME) move it without a code change.
      base: { label: process.env.SALES_VAN_BASE_NAME || "Astoria Park", ...(point(process.env.SALES_VAN_BASE) || { lat: 40.7797, lng: -73.9219 }) },
      // Jobs start no earlier than `start` and must be finished by `end`
      // (the website's booking page uses the same 6 PM finish). ASSUMED 8 AM start, as in the design.
      hours: { start: clock("08:00"), end: clock("18:00") },
      daysOff: [], // weekdays never worked: 0 = Sunday ... 6 = Saturday
      datesOff: [], // single dates, "YYYY-MM-DD". Calendar entries titled "day off", "vacation"... count too.
      employees: [],
      // How the van is routed (traffic-aware drive times). ASSUMED: a commercial
      // van, which keeps it off roads closed to commercial vehicles (NYC parkways).
      // Sizes are only sent when filled in (kg, metres).
      vehicle: { travelMode: "car", commercial: true, weightKg: null, lengthM: null, widthM: null, heightM: null },
    },
  ],

  // Between two stops the van needs the drive plus the departure buffer
  // (travel.departureBufferMinutes): a job ending at 11:00, a 14-minute drive
  // and the 10-minute buffer mean the next job starts no earlier than 11:24.
  // holdDriveTime: false goes back to "the van is free the minute a job ends"
  // (driving then only ranks the openings).
  holdDriveTime: true,
  buffers: { setupMinutes: 0, breakdownMinutes: 0 }, // extra minutes around every job, on top of the above (none)

  // Travel rules, for the Sales Desk and the detailers' "leave by" time.
  travel: {
    departureBufferMinutes: 10, // once per drive, on top of the raw driving time
    equipmentPackingBufferMinutes: 0, // no separate packing time
    maximumDrivingMinutes: null, // no limit: a job is never ruled out for being far away
    avoidTolls: false, // the fastest route, tolls or not
    continuousTrafficPolling: false, // traffic is asked for once, never polled
    comfortableMinutes: 15, // spare time before the next job: this or more is comfortable, less is tight
    leaveSoonMinutes: 15, // the detailer's card turns orange this long before "leave by"
    // TomTom Routing API (traffic-aware times). Only used when TOMTOM_API_KEY is set.
    tomtom: {
      monthlyLimit: Number(process.env.TOMTOM_MONTHLY_LIMIT) || 20000, // requests a month we allow ourselves (the free allowance)
      warnAt: 0.8, // from here: a usage warning for admins
      essentialOnlyAt: 0.9, // from here: only the detailers' calculations, the Sales Desk falls back to plain driving times
      timeoutMs: 8000,
      maxAtOnce: 2, // requests in flight at the same time
      minGapMs: 300, // at least this long between two requests (TomTom allows only a few a second)
      maxLegsPerLookup: 36, // drives asked for one "show openings" (the rest use plain driving times)
      // A predicted drive is remembered per kind of day (Mon-Thu, Fri, Sat, Sun)
      // and part of the day, so the same ZIP isn't paid for twice.
      cacheHours: 24,
      periods: [10, 15], // before 10 AM: morning; before 3 PM: midday; after: evening
    },
  },
  slotStepMinutes: 30, // openings are offered on the hour and half hour
  rowMinutes: 30, // the schedule table has a row per this many minutes

  // Weather limits. "unavailable" hours can't hold any part of a job;
  // "caution" and "warning" hours can, and say why.
  weather: {
    minTempF: 35, // below: unavailable
    cautionBelowTempF: 40, // 35-39: caution
    maxGustMph: 25, // above: unavailable
    cautionFromGustMph: 21, // 21-25: caution
    // Rain or snow blocks the hour: no part of a job can sit in it.
    maxRainPct: 40, // ASSUMED: "raining" = the chance of rain that hour is above this
    snowChancePct: 30, // ASSUMED: "snowing" = the forecast says it will snow, or the chance is at least this
    cacheMinutes: 45,
    forecastDays: 14, // only for WeatherAPI.com: asked for, and its plan decides how many come back
  },

  routing: {
    cacheHours: 12,
    // When the routing service doesn't answer: straight-line distance times
    // `roadFactor`, driven at `mph`. Marked as a rough estimate.
    roadFactor: 1.4,
    mph: 18,
    unknownMinutes: 30, // a stop whose address couldn't be placed on the map
  },
};
