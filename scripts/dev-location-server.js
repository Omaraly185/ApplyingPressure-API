// Local test server for live tracking. Runs the REAL tracking routes (location.js)
// on an in-memory Postgres (pg-mem) with the real migrations and three demo
// bookings, so no database, Railway or deploy is needed.
//
//   npm run dev:location
//
// Then start the site with `yarn dev` (it talks to this server in development):
//   http://localhost:3000/detailer     -> enter the key, pick a job, tap "I'm on my way"
//   the customer links are printed below when this starts
//
// Defaults (override with env vars): key "test-key", port 4100.
const fs = require("fs");
const path = require("path");
const express = require("express");
const { newDb, DataType } = require("pg-mem");
const locationRouter = require("../location");

const PORT = process.env.DEV_LOCATION_PORT || 4100;
const KEY = process.env.ADMIN_API_KEY || "test-key";

const requireAdminKey = (req, res, next) =>
  req.get("x-admin-key") === KEY ? next() : res.status(401).json({ success: false, message: "Unauthorized" });

async function main() {
  const db = newDb();
  db.public.registerFunction({ name: "now", returns: DataType.timestamptz, implementation: () => new Date(), impure: true });
  const { Pool } = db.adapters.createPg();
  const pool = new Pool();

  const dir = path.join(__dirname, "../migrations");
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    await pool.query(fs.readFileSync(path.join(dir, f), "utf8"));
  }

  const hour = 3600 * 1000;
  const demo = [
    ["Alex Demo", 1, "Standard Exterior + Silver Interior", "88-12 Roosevelt Ave, Jackson Heights, NY", "demo-token-alex-0000000000000000"],
    ["Sam Demo", 3, "Gold Interior", "4729 Bell St, Houston, TX", "demo-token-sam-00000000000000000"],
    ["Jo Demo", 5, "Wash & Wax", "1 Main St, Brooklyn, NY", "demo-token-jo-000000000000000000"],
  ];
  for (const [name, h, service, address, token] of demo) {
    await pool.query(
      "INSERT INTO bookings (name, date_time, service, address, status, tracking_token) VALUES ($1, $2, $3, $4, 'confirmed', $5)",
      [name, new Date(Date.now() + h * hour).toISOString(), service, address, token],
    );
  }

  const app = express();
  app.use(express.json());
  app.use(locationRouter({ pool, requireAdminKey }));
  app.listen(PORT, () => {
    console.log(`Local tracking API on http://127.0.0.1:${PORT}  (detailer key: ${KEY})`);
    for (const [name, , , , token] of demo) console.log(`  ${name}: http://localhost:3000/track?t=${token}`);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
