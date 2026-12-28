// Local stand-in for the field app API, for building the field app without
// Google Calendar, Postgres or real client data.
//
//   node scripts/dev-field-server.js        (port 4200)
//   sign in with  dev@example.com / dev-password-1
//
// It runs the real router from ../field.js with a made-up calendar and
// made-up bookings. All names, numbers and addresses are fictional.
const crypto = require("crypto");
const { hashPassword } = require("../field");

const salt = "dev-salt";
process.env.FIELD_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
process.env.FIELD_USERS = JSON.stringify([{ email: "dev@example.com", name: "Dev Detailer", salt, hash: hashPassword("dev-password-1", salt) }]);

const express = require("express");
const cors = require("cors");
const fieldRouter = require("../field");

const at = (dayOffset, hour, minute = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + dayOffset);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
};
const ev = (id, day, hour, minute, mins, extra = {}) => ({
  id, status: "confirmed", summary: "Website Detail Appointment",
  start: { dateTime: at(day, hour, minute) },
  end: { dateTime: new Date(Date.parse(at(day, hour, minute)) + mins * 60000).toISOString() },
  ...extra,
});

const EVENTS = [
  ev("ev-old-2", -12, 10, 0, 180, { description: "Full detail. Customer asked for extra attention on the wheels." }),
  ev("ev-old-1", -2, 13, 0, 90, { description: "Exterior wash and wax." }),
  ev("ev-today-1", 0, 9, 30, 180, { description: "Interior + exterior.<br>Dog hair: yes<br>Gate code is at the front desk." }),
  ev("ev-today-2", 0, 14, 0, 120, { description: "Interior only." }),
  // Added by hand in Google Calendar: no booking row behind it.
  ev("ev-manual", 1, 11, 0, 60, { summary: "Pat - ceramic touch up", location: "500 Example Ave, Queens, NY 11101", description: "Returning client, call first." }),
  ev("ev-next", 4, 10, 0, 150, { description: "Interior detail." }),
  { id: "ev-allday", status: "confirmed", summary: "Day off", start: { date: "2026-01-01" }, end: { date: "2026-01-02" } },
];
const BOOKINGS = [
  { id: 101, google_event_id: "ev-old-2", name: "Riley Example", phone: "(718) 555-0101", service: "Exterior Gold + Interior Gold", service_price: "260.00", total: "260.00", car_type: "SUV", address: "10 Sample St, Astoria, NY 11102", status: "confirmed" },
  { id: 102, google_event_id: "ev-old-1", name: "Jordan Sample", phone: "(347) 555-0102", service: "Exterior Silver", service_price: "90.00", total: "90.00", car_type: "Sedan", address: "22 Placeholder Rd, Bayside, NY 11361", status: "confirmed" },
  { id: 103, google_event_id: "ev-today-1", name: "Casey Demo", phone: "(929) 555-0103", service: "Exterior Gold + Interior Gold", service_price: "280.00", total: "300.00", car_type: "Truck", address: "35 Test Blvd, Woodside, NY 11377", status: "confirmed" },
  { id: 104, google_event_id: "ev-today-2", name: "Morgan Mock", phone: "(646) 555-0104", service: "Interior Gold", service_price: "175.00", total: "175.00", car_type: "Sedan", address: "48 Fake Ave, Long Island City, NY 11101", status: "confirmed" },
  { id: 105, google_event_id: "ev-next", name: "Taylor Tryout", phone: null, service: "Interior Silver", service_price: "120.00", total: "120.00", car_type: "SUV", address: "7 Dummy Ln, Jackson Heights, NY 11372", status: "confirmed" },
];

const listEvents = async ({ timeMin, timeMax }) => ({
  data: { items: EVENTS.filter((e) => !e.start.dateTime || (e.start.dateTime >= timeMin && e.start.dateTime < timeMax)) },
});
const pool = { query: async (_sql, [ids]) => ({ rows: BOOKINGS.filter((b) => ids.includes(b.google_event_id)) }) };

const app = express();
app.use(express.json());
app.use(cors());
app.use("/field", fieldRouter({ pool, listEvents }));
const port = process.env.PORT || 4200;
app.listen(port, () => console.log(`Dev field API on http://localhost:${port}  (dev@example.com / dev-password-1)`));
