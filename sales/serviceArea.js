// Where we work, for the Sales Desk's ZIP check.
//
// The served list is the same one the website's booking page uses
// (ApplyingPressure repo: src/Pages/Monthly/monthlyValidation.js,
// SERVICE_AREA_ZIPCODES), copied into servedZips.json. Being inside NYC, Long
// Island or New Jersey is not enough: a ZIP is served only when it is listed.
//
// To change the area:
//   - serve a new ZIP:      add it to servedZips.json
//   - stop serving one:     add it to EXCLUDED (wins over the served list)
//   - a fee, a minimum or a limit for one ZIP: add it to RULES
const SERVED = new Set(require("./servedZips.json"));

// ZIPs we do not go to even though they are on the served list.
const EXCLUDED = new Set([]);

// Per-ZIP rules. All optional:
//   travelFee: dollars added to every job there
//   minimum:   the smallest job total we go there for
//   notOffered: service keys we don't do there ("twoStep", "pressure"...)
//   note:      shown to the sales rep
// Example:  "07701": { travelFee: 25, minimum: 150, note: "Weekdays only." }
const RULES = {};

function check(input, { served = SERVED, excluded = EXCLUDED, rules = RULES } = {}) {
  const zip = String(input == null ? "" : input).trim();
  if (!/^\d{5}$/.test(zip)) return { zip, valid: false, served: false, message: "Enter a 5-digit ZIP code." };
  const rule = rules[zip] || {};
  const ok = served.has(zip) && !excluded.has(zip);
  return {
    zip,
    valid: true,
    served: ok,
    travelFee: ok ? Number(rule.travelFee) || 0 : 0,
    minimum: ok ? Number(rule.minimum) || 0 : 0,
    notOffered: ok && Array.isArray(rule.notOffered) ? rule.notOffered : [],
    note: ok ? rule.note || "" : "",
    message: ok ? "" : "We don't currently service that ZIP.",
  };
}

module.exports = { check, SERVED, EXCLUDED, RULES };
