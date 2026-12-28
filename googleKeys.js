// Google service-account credentials, loaded without keeping a key file in git.
// In order:
//   1. GOOGLE_SERVICE_ACCOUNT_JSON  the whole JSON key pasted into an env var (use this on Railway)
//   2. GOOGLE_SERVICE_ACCOUNT_FILE  path to a key file kept OUTSIDE the project folder (local dev)
//   3. the old applying-pressure-388505-*.json file, only if it is still on disk (legacy)
const fs = require("fs");
const path = require("path");

function load() {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    return JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  }
  if (process.env.GOOGLE_SERVICE_ACCOUNT_FILE) {
    return JSON.parse(fs.readFileSync(process.env.GOOGLE_SERVICE_ACCOUNT_FILE, "utf8"));
  }
  const legacy = fs.readdirSync(__dirname).find((f) => /^applying-pressure-.*\.json$/.test(f));
  if (legacy) {
    console.warn(`Using legacy key file ${legacy}. Set GOOGLE_SERVICE_ACCOUNT_JSON instead.`);
    return JSON.parse(fs.readFileSync(path.join(__dirname, legacy), "utf8"));
  }
  throw new Error("No Google credentials: set GOOGLE_SERVICE_ACCOUNT_JSON (or GOOGLE_SERVICE_ACCOUNT_FILE).");
}

const keys = load();
// Some hosts store the key with literal "\n" instead of real newlines.
if (keys.private_key) keys.private_key = keys.private_key.replace(/\\n/g, "\n");

module.exports = keys;
