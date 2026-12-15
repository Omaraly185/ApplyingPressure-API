// Live detailer tracking, one trip per booking.
//
// Detailer (x-admin-key):
//   GET  /trips                 today's jobs, each with its customer link token
//   POST /trips/:id/start       "I'm on my way" { destination: {lat,lng,label} }
//   POST /trips/:id/arrived     detailer taps "Arrived"
//   POST /trips/:id/complete    job finished, link shows "done"
//   POST /trips/:id/stop        undo: back to "hasn't left yet"
//   POST /location             phone sends its position (only while a trip is on the way)
//   DELETE /location           same as stopping the active trip
// Customer (their own booking token, no key):
//   GET  /location?t=TOKEN      state: scheduled | on_the_way | arrived | done
//
// A customer link only ever shows the detailer while the detailer is on the way
// to THAT customer. Before and after, it shows no position at all.
const express = require("express");
const crypto = require("crypto");

// Update pacing. While nobody has the map open the phone only checks in now and
// then; once the customer opens their link the API tells it to speed up.
const ACTIVE_MS = Number(process.env.LOCATION_ACTIVE_MS || 30 * 1000);
const IDLE_MS = Number(process.env.LOCATION_IDLE_MS || 2 * 60 * 1000);
const WATCH_WINDOW_MS = Number(process.env.LOCATION_WATCH_MS || 45 * 1000);
// A position older than this means the phone went quiet (must exceed IDLE_MS).
const STALE_MS = IDLE_MS + 2 * 60 * 1000;

// Arrival: within ARRIVE_M of the destination, for ARRIVE_HOLD_MS, counts as arrived.
const ARRIVE_M = Number(process.env.ARRIVE_M || 120);
const ARRIVE_HOLD_MS = Number(process.env.ARRIVE_HOLD_MS || 45 * 1000);

const inRange = (v, min, max) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
const optional = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const newToken = () => crypto.randomBytes(24).toString("hex");

function metersBetween(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// TRACKING_OPEN=true skips the detailer key so tracking can be tried locally.
// Leave it unset in production.
const OPEN = process.env.TRACKING_OPEN === "true";

function locationRouter({ pool, requireAdminKey: adminKeyCheck }) {
  const router = express.Router();
  const requireAdminKey = OPEN ? (req, res, next) => next() : adminKeyCheck;

  // In memory only, so viewing never costs a database write.
  const lastViewedAt = new Map(); // bookingId -> ms
  const nearSince = new Map(); // bookingId -> ms

  const fail = (res, err, msg) => {
    console.error(msg, err);
    res.status(500).json({ success: false, message: msg });
  };

  const wipeLocation = () =>
    pool.query(
      `UPDATE detailer_location
          SET sharing = false, lat = NULL, lng = NULL, accuracy = NULL, heading = NULL, speed = NULL,
              booking_id = NULL, updated_at = now()
        WHERE id = 1`,
    );

  const idOf = (req) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  // ---- detailer: job list ------------------------------------------------
  router.get("/trips", requireAdminKey, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const { rows } = await pool.query(
        `SELECT id, name, service, address, date_time, trip_status, tracking_token, dest_label
           FROM bookings
          WHERE date_time BETWEEN now() - interval '12 hours' AND now() + interval '36 hours'
            AND COALESCE(status, 'confirmed') <> 'expired'
          ORDER BY date_time`,
      );
      for (const r of rows) {
        if (!r.tracking_token) {
          const token = newToken();
          const upd = await pool.query(
            "UPDATE bookings SET tracking_token = $1 WHERE id = $2 AND tracking_token IS NULL RETURNING tracking_token",
            [token, r.id],
          );
          r.tracking_token = upd.rows[0] ? upd.rows[0].tracking_token : token;
        }
      }
      res.json({
        success: true,
        trips: rows.map((r) => ({
          id: r.id,
          name: r.name,
          service: r.service,
          address: r.address,
          dateTime: r.date_time,
          status: r.trip_status,
          token: r.tracking_token,
        })),
      });
    } catch (err) {
      fail(res, err, "Failed to load trips");
    }
  });

  // ---- detailer: trip lifecycle -----------------------------------------
  router.post("/trips/:id/start", requireAdminKey, async (req, res) => {
    const id = idOf(req);
    const d = (req.body && req.body.destination) || {};
    if (!id) return res.status(400).json({ success: false, message: "Invalid trip" });
    if (!inRange(d.lat, -90, 90) || !inRange(d.lng, -180, 180)) {
      return res.status(400).json({ success: false, message: "A destination is required" });
    }
    const label = typeof d.label === "string" ? d.label.slice(0, 200) : null;
    try {
      const exists = await pool.query("SELECT id FROM bookings WHERE id = $1", [id]);
      if (!exists.rows[0]) return res.status(404).json({ success: false, message: "Booking not found" });
      // Only one trip can be on the way at a time.
      await pool.query(
        `UPDATE bookings SET trip_status = 'completed', trip_ended_at = now()
          WHERE trip_status = 'on_the_way' AND id <> $1`,
        [id],
      );
      await pool.query(
        `UPDATE bookings
            SET trip_status = 'on_the_way', trip_started_at = now(), trip_ended_at = NULL,
                dest_lat = $2, dest_lng = $3, dest_label = $4,
                tracking_token = COALESCE(tracking_token, $5)
          WHERE id = $1`,
        [id, d.lat, d.lng, label, newToken()],
      );
      await wipeLocation();
      await pool.query("UPDATE detailer_location SET booking_id = $1 WHERE id = 1", [id]);
      nearSince.delete(id);
      res.json({ success: true, sendEveryMs: lastViewedRecently(id) ? ACTIVE_MS : IDLE_MS });
    } catch (err) {
      fail(res, err, "Failed to start trip");
    }
  });

  const endTrip = (status, onlyFrom) => async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(400).json({ success: false, message: "Invalid trip" });
    try {
      const upd = await pool.query(
        `UPDATE bookings
            SET trip_status = $2, trip_ended_at = CASE WHEN $2 = 'scheduled' THEN NULL ELSE now() END
          WHERE id = $1 AND trip_status = ANY($3)
        RETURNING id`,
        [id, status, onlyFrom],
      );
      if (!upd.rows[0]) {
        const cur = await pool.query("SELECT trip_status FROM bookings WHERE id = $1", [id]);
        if (!cur.rows[0]) return res.status(404).json({ success: false, message: "Booking not found" });
        return res.json({ success: true, status: cur.rows[0].trip_status, unchanged: true });
      }
      await pool.query("UPDATE detailer_location SET booking_id = NULL WHERE id = 1 AND booking_id = $1", [id]);
      await pool.query(
        `UPDATE detailer_location SET sharing = false, lat = NULL, lng = NULL, accuracy = NULL,
                heading = NULL, speed = NULL, updated_at = now()
          WHERE id = 1 AND booking_id IS NULL`,
      );
      nearSince.delete(id);
      res.json({ success: true, status });
    } catch (err) {
      fail(res, err, "Failed to update trip");
    }
  };

  router.post("/trips/:id/arrived", requireAdminKey, endTrip("arrived", ["on_the_way"]));
  router.post("/trips/:id/stop", requireAdminKey, endTrip("scheduled", ["on_the_way", "arrived"]));
  router.post("/trips/:id/complete", requireAdminKey, endTrip("completed", ["on_the_way", "arrived", "scheduled"]));

  const lastViewedRecently = (id) => Date.now() - (lastViewedAt.get(id) || 0) < WATCH_WINDOW_MS;

  // ---- detailer phone: position -----------------------------------------
  router.post("/location", requireAdminKey, async (req, res) => {
    const { lat, lng, accuracy, heading, speed } = req.body || {};
    if (!inRange(lat, -90, 90) || !inRange(lng, -180, 180)) {
      return res.status(400).json({ success: false, message: "Invalid coordinates" });
    }
    try {
      const t = await pool.query(
        `SELECT id, dest_lat, dest_lng FROM bookings
          WHERE trip_status = 'on_the_way' ORDER BY trip_started_at DESC LIMIT 1`,
      );
      const trip = t.rows[0];
      if (!trip) {
        return res.status(409).json({ success: false, message: "No trip is on the way", noTrip: true });
      }
      await pool.query(
        `INSERT INTO detailer_location (id, lat, lng, accuracy, heading, speed, booking_id, sharing, updated_at)
         VALUES (1, $1, $2, $3, $4, $5, $6, true, now())
         ON CONFLICT (id) DO UPDATE
           SET lat = $1, lng = $2, accuracy = $3, heading = $4, speed = $5,
               booking_id = $6, sharing = true, updated_at = now()`,
        [lat, lng, optional(accuracy), optional(heading), optional(speed), trip.id],
      );

      // Auto-arrival: close to the destination for long enough.
      let arrived = false;
      if (trip.dest_lat !== null && trip.dest_lng !== null) {
        if (metersBetween(lat, lng, trip.dest_lat, trip.dest_lng) <= ARRIVE_M) {
          const since = nearSince.get(trip.id) || Date.now();
          nearSince.set(trip.id, since);
          if (Date.now() - since >= ARRIVE_HOLD_MS) arrived = true;
        } else {
          nearSince.delete(trip.id);
        }
      }
      if (arrived) {
        await pool.query(
          "UPDATE bookings SET trip_status = 'arrived', trip_ended_at = now() WHERE id = $1 AND trip_status = 'on_the_way'",
          [trip.id],
        );
        await wipeLocation();
        nearSince.delete(trip.id);
        return res.json({ success: true, arrived: true, watched: false, sendEveryMs: IDLE_MS });
      }
      const watched = lastViewedRecently(trip.id);
      res.json({ success: true, watched, sendEveryMs: watched ? ACTIVE_MS : IDLE_MS });
    } catch (err) {
      fail(res, err, "Failed to save location");
    }
  });

  router.delete("/location", requireAdminKey, async (req, res) => {
    try {
      const upd = await pool.query(
        `UPDATE bookings SET trip_status = 'scheduled', trip_ended_at = NULL
          WHERE trip_status = 'on_the_way' RETURNING id`,
      );
      upd.rows.forEach((r) => nearSince.delete(r.id));
      await wipeLocation();
      res.json({ success: true });
    } catch (err) {
      fail(res, err, "Failed to stop sharing");
    }
  });

  // ---- customer: their own link -----------------------------------------
  router.get("/location", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const token = typeof req.query.t === "string" ? req.query.t : "";
    if (token.length < 16 || token.length > 128) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    try {
      const b = await pool.query(
        `SELECT id, date_time, trip_status, dest_lat, dest_lng, dest_label FROM bookings WHERE tracking_token = $1`,
        [token],
      );
      const booking = b.rows[0];
      if (!booking) return res.status(401).json({ success: false, message: "Unauthorized" });

      if (booking.trip_status === "scheduled") {
        return res.json({ state: "scheduled", appointmentAt: booking.date_time });
      }
      if (booking.trip_status === "arrived") return res.json({ state: "arrived" });
      if (booking.trip_status !== "on_the_way") return res.json({ state: "done" });

      lastViewedAt.set(booking.id, Date.now()); // the customer is looking right now
      const { rows } = await pool.query(
        "SELECT lat, lng, accuracy, heading, speed, sharing, updated_at, booking_id FROM detailer_location WHERE id = 1",
      );
      const row = rows[0];
      const fresh =
        row && row.sharing && row.lat !== null && row.booking_id === booking.id &&
        Date.now() - new Date(row.updated_at).getTime() <= STALE_MS;
      if (!fresh) return res.json({ state: "on_the_way", sharing: false });
      res.json({
        state: "on_the_way",
        sharing: true,
        lat: row.lat,
        lng: row.lng,
        accuracy: row.accuracy,
        heading: row.heading,
        speed: row.speed,
        updatedAt: row.updated_at,
        destination:
          booking.dest_lat !== null && booking.dest_lng !== null
            ? { lat: booking.dest_lat, lng: booking.dest_lng, label: booking.dest_label }
            : null,
      });
    } catch (err) {
      fail(res, err, "Failed to read location");
    }
  });

  return router;
}

module.exports = locationRouter;
