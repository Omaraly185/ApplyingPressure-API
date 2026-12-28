const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSLMODE === "require" ? { rejectUnauthorized: false } : false,
});

// An idle connection that drops (the database restarts, the network goes away,
// the computer sleeps) raises an error on the pool. Without a listener that
// stops the whole server; the pool opens a new connection on the next query.
pool.on("error", (err) => console.error("Database connection dropped:", err.message));

module.exports = pool;
