// Pulls job details out of a calendar event's description.
//
// Events are written by hand or by the booking tools, in a few layouts:
//
//   Sales rep: ..   C.O.M: ..   APD: ..        staff lines (also "APL:", "C.O.M.M:")
//   Name: ..  Car: ..  Service - ..            labelled form, values may sit on the next lines
//   <name> / <vehicle> / <service $price>      or the same things as plain lines
//   <name> (555) 555-0100,  sedan/coupe,       website bookings: comma-ended lines
//   Comments: ..   Time/...: ..   Address: ..
//   ==========                                 footer from the booking tool:
//   Phone:- ..  Email:- ..  reschedule/cancel links (never passed on)
//
// Anything it can't place is kept in `other` so nothing is silently lost.

const MAKES =
  "acura|alfa romeo|audi|bentley|bmw|buick|cadillac|chevrolet|chevy|chrysler|dodge|ferrari|fiat|ford|genesis|gmc|honda|hyundai|infiniti|jaguar|jeep|kia|lamborghini|land rover|range rover|lexus|lincoln|lucid|maserati|mazda|mercedes|mini|mitsubishi|nissan|polestar|porsche|ram|rivian|subaru|tesla|toyota|volkswagen|vw|volvo";
const TYPE_WORDS = "sedan|coupe|suv|truck|pickup|van|minivan|wagon|hatchback|convertible|crossover|seater|\\d\\s*-?\\s*rows?";
const VEHICLE_RE = new RegExp(`\\b(${MAKES}|${TYPE_WORDS})\\b`, "i");
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/;
const PRICE_RE = /\$|^\s*\d{2,4}\s*-\s*\d{2,4}\s*$/;

// Common models by size, for when the description gives a model but no type.
const models = (list) => new RegExp(`\\b(${list})\\b`);
const MODEL_TYPES = [
  ["Minivan", models("odyssey|sienna|pacifica|caravan|carnival|sedona|town and country|quest")],
  ["Pickup truck", models("f ?150|f ?250|f ?350|silverado|sierra|tacoma|tundra|ram 1500|ram 2500|ranger|colorado|canyon|frontier|titan|ridgeline|maverick|gladiator|cybertruck|r1t")],
  ["3-row SUV", models("tahoe|suburban|yukon|escalade|expedition|navigator|explorer|highlander|pilot|telluride|palisade|sorento|atlas|traverse|ascent|pathfinder|armada|sequoia|durango|cx ?9|cx ?90|mdx|qx60|qx80|gx ?460|gx ?550|lx ?570|lx ?600|x7|q7|gls|xc90|model x|grand cherokee l|enclave|acadia|land cruiser|r1s")],
  ["2-row SUV", models("crv|cr v|rav ?4|rogue|cx ?5|cx ?30|cx ?50|tucson|santa fe|sportage|seltos|forester|crosstrek|outback|equinox|blazer|trailblazer|escape|edge|bronco|wrangler|cherokee|compass|4runner|venza|hrv|hr v|passport|murano|kicks|tiguan|taos|id ?4|model y|x1|x3|x5|x6|q3|q5|q8|glc|gle|gla|glb|rx ?350|rx|nx|ux|rdx|qx50|qx55|xc40|xc60|macan|cayenne|ioniq 5|ev6|mach e|range rover|discovery|defender|encore|envision|terrain|kona|niro|soul")],
  ["Sedan / Coupe", models("camry|corolla|avalon|prius|accord|civic|altima|sentra|maxima|versa|elantra|sonata|k5|optima|forte|rio|malibu|impala|cruze|fusion|focus|mustang|camaro|challenger|charger|corvette|jetta|passat|golf|gti|impreza|legacy|wrx|brz|mazda ?3|mazda ?6|miata|model 3|model s|3 series|5 series|7 series|m3|m4|m5|a3|a4|a5|a6|a7|a8|s4|s5|c class|e class|s class|cla|cls|c300|e350|s550|is ?250|is ?300|is ?350|es ?350|es|ls|tlx|ilx|integra|q50|q60|g35|g37|s60|s90|911|panamera|taycan|300|ct4|ct5|cts|ats|g70|g80|g90|supra|86|370z|400z")],
];

// Single-line staff labels and section labels.
const LABELS = [
  [/^(?:sales\s*rep|apl)\s*:-?\s*/i, "salesRep"],
  [/^c\.?\s*o\.?\s*m(?:\.?\s*m)?\.?\s*:-?\s*/i, "manager"],
  [/^apd\s*:-?\s*/i, "detailers"],
  [/^name\s*:-?\s*/i, "name"],
  [/^(?:car|vehicle)\s*:-?\s*/i, "car"],
  [/^services?\s*(?::-?|-)\s*/i, "service"],
  [/^comments?\s*:-?\s*/i, "comment"],
  [/^time\s*(?:[/ ]\s*[a-z]+)?\s*:-?\s*/i, "time"],
  [/^address\s*:-?\s*/i, "address"],
  [/^phone\s*:-?\s*/i, "phone"],
  [/^email\s*:-?\s*/i, "email"],
];
const STAFF = new Set(["salesRep", "manager", "detailers"]);

function formatPhone(text) {
  const d = String(text || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : "";
}

// "2 row suv" -> "2-row SUV", "Mercedes 2 seater" -> "Sedan / Coupe", "Volvo" -> null
function vehicleType(text) {
  const t = String(text || "").toLowerCase();
  const rows = /\b([23])\s*-?\s*rows?\b/.exec(t);
  const truck = /\b(pick\s*-?up|truck)\b/.test(t);
  if (/\bmini\s*-?van\b/.test(t)) return "Minivan";
  if (/\bvan\b/.test(t)) return "Van";
  if (rows && rows[1] === "3") return "3-row SUV";
  if (rows && truck) return "2-row SUV / Pickup truck";
  if (rows) return "2-row SUV";
  if (truck) return "Pickup truck";
  if (/\bsuv\b|\bcrossover\b/.test(t)) return "SUV";
  if (/\bwagon\b|\bhatchback\b/.test(t)) return "Wagon / Hatchback";
  if (/\bsedan\b|\bcoupe\b|\b2\s*-?\s*seater\b|\bconvertible\b/.test(t)) return "Sedan / Coupe";
  // No type word: go by the model name, for common models.
  const words = t.replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ");
  for (const [type, re] of MODEL_TYPES) if (re.test(words)) return type;
  return null;
}

const clean = (s) => String(s || "").replace(/[,\s]+$/, "").replace(/\s+/g, " ").trim();
const isNA = (s) => /^(n\/?a|none|-+)?$/i.test(clean(s));

function parseDescription(description) {
  const text = String(description || "").replace(/\r/g, "");
  const cut = text.search(/^\s*={5,}\s*$/m);
  const head = cut === -1 ? text : text.slice(0, cut);
  const footer = cut === -1 ? "" : text.slice(cut);

  const out = { salesRep: "", manager: "", detailers: "" };
  const sec = { name: [], car: [], service: [], comment: [], time: [], address: [], other: [] };
  const plain = []; // unlabelled lines before any section
  let phones = [];
  let current = "plain";
  let linePhoneName = "";

  for (const raw of head.split("\n")) {
    const line = raw.trim();
    if (!line) {
      if (current === "address") current = "other"; // an address ends at the first blank line
      continue;
    }
    const hit = LABELS.find(([re]) => re.test(line));
    if (hit) {
      const [re, key] = hit;
      const value = clean(line.replace(re, ""));
      if (STAFF.has(key)) {
        if (!out[key] && !isNA(value)) out[key] = value;
        if (current !== "plain") current = "other";
      } else if (key === "phone" || key === "email") {
        if (key === "phone" && formatPhone(value)) phones.push(formatPhone(value));
      } else {
        current = key;
        if (value) sec[key].push(value);
      }
      continue;
    }
    if (current === "plain") plain.push(clean(line));
    else sec[current].push(clean(line));
  }

  // Footer from the booking tool: the client's phone. Links are dropped.
  const footPhone = formatPhone((/^\s*phone\s*:-?\s*(.*)$/im.exec(footer) || [])[1]);

  // Plain lines: "<name> <phone>", prices, vehicles, names, loose notes.
  const candidates = [];
  for (const line of plain) {
    const ph = PHONE_RE.exec(line);
    if (ph) {
      phones.push(formatPhone(ph[0]));
      const before = clean(line.slice(0, ph.index).replace(/[-–:]\s*$/, ""));
      if (before && !linePhoneName) linePhoneName = before;
    } else if (PRICE_RE.test(line)) sec.service.push(line);
    else if (/^details?$/i.test(line)) continue;
    else if (line.includes(":") || line.split(" ").length > 4 || /[.!?]$/.test(line)) sec.other.push(line);
    else candidates.push(line);
  }

  // Name section: a phone number there is a second contact number, not a name.
  let customer = "";
  for (const v of sec.name) {
    if (formatPhone(v)) phones.push(formatPhone(v));
    else if (!customer && !isNA(v)) customer = v;
    else if (!isNA(v)) sec.other.push(v);
  }
  if (!customer) customer = linePhoneName;

  // Car section: priced lines there are services (one per vehicle).
  const carLines = [];
  for (const v of sec.car) (PRICE_RE.test(v) ? sec.service : carLines).push(v);
  let vehicle = carLines.filter((v) => !isNA(v)).join(", ");

  if (candidates.length) {
    let vi = vehicle ? -2 : candidates.findIndex((c) => VEHICLE_RE.test(c));
    // No recognisable car word: with two lines it's name then car, with one it's the car.
    if (vi === -1) vi = candidates.length >= 2 && !customer ? 1 : customer ? 0 : candidates.length === 1 ? 0 : -1;
    candidates.forEach((c, i) => {
      if (i === vi) vehicle = c;
      else if (!customer && (vi < 0 || i < vi)) customer = c;
      else sec.other.push(c);
    });
  }

  phones = [...new Set(phones.filter(Boolean))];
  const phone = footPhone || phones[0] || "";
  const address = sec.address.filter((v) => !isNA(v)).join(", ");
  const typeSource = [vehicle, ...plain, ...sec.car].join(" \n ");

  return {
    customer,
    phone,
    altPhones: phones.filter((p) => p !== phone),
    address,
    vehicle,
    vehicleType: vehicleType(vehicle) || vehicleType(typeSource),
    service: sec.service.filter((v) => !isNA(v)).join(", "),
    comments: sec.comment.filter((v) => !isNA(v)).join("\n"),
    timeNotes: sec.time.filter((v) => !isNA(v)).join("\n"),
    other: sec.other.join("\n"),
    salesRep: out.salesRep,
    manager: out.manager,
    detailers: out.detailers,
    text: head.replace(/\n{3,}/g, "\n\n").trim(), // the description without the booking-tool footer
  };
}

// Calendar entries that aren't jobs (meetings, blocked time).
const NOT_A_JOB = /meeting|no availability|unavailable|not available|blocked|day off|time off|vacation|\u{1F6AB}|\u{1F4BB}/iu;
const isJobTitle = (title) => !NOT_A_JOB.test(String(title || ""));
// Titles that say it's a job. An event without one of these words still counts
// when it has a booking behind it or its description names a car or a service.
const JOB_WORDS = /appointment|details?\b|detailing|maintenance|wash|wax|ceramic|coating|polish/i;
const hasJobTitle = (title) => JOB_WORDS.test(String(title || ""));

// The price as the calendar note's service line has it:
//   "gold & standard $250"                                   -> { total: 250, range: null }
//   "Exterior and Interior, 205-305, Wash & Wax ($125), ..."  -> { total: null, range: [205, 305] }
// The second is a website booking: an estimate between two amounts, not one
// price (the amounts in brackets after it are each package's own range).
function notePrice(service) {
  const s = String(service || "");
  const range = /(?:^|,)\s*\$?(\d{2,5})\s*-\s*\$?(\d{2,5})\s*(?=,|$)/.exec(s);
  if (range && Number(range[1]) <= Number(range[2])) return { total: null, range: [Number(range[1]), Number(range[2])] };
  const last = [...s.matchAll(/\$\s?(\d{2,5}(?:\.\d{1,2})?)/g)].pop();
  return { total: last ? Number(last[1]) : null, range: null };
}

module.exports = { parseDescription, vehicleType, formatPhone, isJobTitle, hasJobTitle, notePrice };
