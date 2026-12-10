const fs = require("fs");
const path = require("path");
const pool = require("../db");

// Runs every migrations/*.sql file in name order. All migrations are written
// to be idempotent (IF NOT EXISTS), so re-running is safe.
async function migrate() {
  const dir = path.join(__dirname, "../migrations");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    await pool.query(fs.readFileSync(path.join(dir, file), "utf8"));
    console.log(`Applied ${file}`);
  }
  console.log("Migration complete");
  await pool.end();
}

migrate().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
