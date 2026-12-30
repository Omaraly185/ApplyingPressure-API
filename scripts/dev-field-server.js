// Local stand-in for the field app API, for building the field app without
// Google Calendar, Postgres or real client data.
//
//   node scripts/dev-field-server.js        (port 4200)
//   sign in with  dev@example.com / dev-password-1     (detailer: the field app)
//            or   sales@example.com / dev-password-1   (sales rep: the Sales Desk)
//            or   admin@example.com / dev-password-1   (both)
//
// The Sales Desk here uses a made-up weather forecast (sales/weatherMock.js).
// For the real one: SALES_WEATHER=nws node scripts/dev-field-server.js
//
// It runs the real router from ../field.js with a made-up calendar and
// made-up bookings. All names, numbers and addresses are fictional.
const crypto = require("crypto");
const { hashPassword } = require("../field");

const salt = "dev-salt";
process.env.FIELD_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
const devUser = (email, name, role) => ({ email, name, role, salt, hash: hashPassword("dev-password-1", salt) });
process.env.FIELD_USERS = JSON.stringify([devUser("dev@example.com", "Dev Detailer"), devUser("sales@example.com", "Dev Sales Rep", "sales"), devUser("admin@example.com", "Dev Admin", "admin")]);
if (!process.env.WEATHERAPI_KEY && !process.env.SALES_WEATHER) process.env.SALES_WEATHER_MOCK = "1";

const express = require("express");
const cors = require("cors");
const fieldRouter = require("../field");

const at = (dayOffset, hour, minute = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + dayOffset);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
};
const dateIn = (days) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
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
  // For the Sales Desk: jobs placed by a point in a maps link (no address
  // lookup needed), one that starts and ends off the hour, and a day off.
  ev("ev-sales-1", 1, 14, 30, 105, { summary: "Sam Placeholder - detail", location: "https://maps.apple.com/?ll=40.7447,-73.9485", description: "Interior and exterior. Long Island City." }),
  ev("ev-sales-2", 2, 9, 0, 120, { summary: "Lee Example - detail", location: "https://maps.apple.com/?ll=40.7447,-73.9485", description: "Wash and wax. Long Island City." }),
  ev("ev-sales-3", 2, 16, 0, 120, { summary: "Kim Sample - detail", location: "https://maps.apple.com/?ll=40.7557,-73.8831", description: "Gold interior. Jackson Heights." }),
  { id: "ev-sales-off", status: "confirmed", summary: "Day off", start: { date: dateIn(6) }, end: { date: dateIn(7) } },
];
const BOOKINGS = [
  { id: 101, google_event_id: "ev-old-2", name: "Riley Example", phone: "(718) 555-0101", service: "Exterior Gold + Interior Gold", service_price: "260.00", total: "260.00", car_type: "SUV", address: "10 Sample St, Astoria, NY 11102", status: "confirmed" },
  { id: 102, google_event_id: "ev-old-1", name: "Jordan Sample", phone: "(347) 555-0102", service: "Exterior Silver", service_price: "90.00", total: "90.00", car_type: "Sedan", address: "22 Placeholder Rd, Bayside, NY 11361", status: "confirmed" },
  { id: 103, google_event_id: "ev-today-1", name: "Casey Demo", phone: "(929) 555-0103", service: "Exterior Gold + Interior Gold", service_price: "280.00", total: "300.00", car_type: "Truck", address: "35 Test Blvd, Woodside, NY 11377", status: "confirmed" },
  { id: 104, google_event_id: "ev-today-2", name: "Morgan Mock", phone: "(646) 555-0104", service: "Interior Gold", service_price: "175.00", total: "175.00", car_type: "Sedan", address: "48 Fake Ave, Long Island City, NY 11101", status: "confirmed" },
  { id: 105, google_event_id: "ev-next", name: "Taylor Tryout", phone: null, service: "Interior Silver", service_price: "120.00", total: "120.00", car_type: "SUV", address: "7 Dummy Ln, Jackson Heights, NY 11372", status: "confirmed" },
];

// DEV_TRIP=1: two more jobs placed around the current time, to try the
// detailers' "Next Appointment" card: one under way now, one starting in 1 hr 40 min.
if (process.env.DEV_TRIP === "1") {
  const soon = (id, fromMin, toMin, extra) => ({ id, status: "confirmed", start: { dateTime: new Date(Date.now() + fromMin * 60000).toISOString() }, end: { dateTime: new Date(Date.now() + toMin * 60000).toISOString() }, ...extra });
  EVENTS.push(
    soon("ev-trip-1", -15, 45, { summary: "Marcus Sample - detail", location: "https://maps.apple.com/?ll=40.7447,-73.9485", description: "Wash and wax. Long Island City." }),
    soon("ev-trip-2", 100, 220, { summary: "Sarah Example - detail", location: "https://maps.apple.com/?ll=40.7675,-73.8330", description: "Gold interior. Flushing." }),
  );
}

const listEvents = async ({ timeMin, timeMax }) => ({
  data: { items: EVENTS.filter((e) => !e.start.dateTime || (e.start.dateTime >= timeMin && e.start.dateTime < timeMax)) },
});
// DEV_DATABASE_URL: a throwaway local Postgres (with the migrations run) instead
// of the stand-in below, so saving a job and its drive estimate can be tried.
// Never point this at the real database.
const pool = process.env.DEV_DATABASE_URL
  ? new (require("pg").Pool)({ connectionString: process.env.DEV_DATABASE_URL })
  : { query: async (_sql, [ids] = []) => ({ rows: Array.isArray(ids) ? BOOKINGS.filter((b) => ids.includes(b.google_event_id)) : [] }) };

const app = express();
app.use(express.json());
app.use(cors());
app.use("/field", fieldRouter({ pool, listEvents }));
const port = process.env.PORT || 4200;
app.listen(port, () => console.log(`Dev field API on http://localhost:${port}  (dev@example.com / dev-password-1)`));
