# Live detailer tracking

Written for: the site owner and any developer who will maintain or deploy this.
Companion to `DEPOSITS.md` and `REMINDERS.md`. The site-side half is described
in `docs/LIVE_TRACKING.md` in the website repo (`ApplyingPressure`).

## 1. What it is

Customers get a private link for their own appointment. When the detailer taps
**I'm on my way** for that job, the link turns into a live map showing the
detailer's car, the customer's address, a driving route and an ETA. When the
detailer arrives, the link says so. Nobody else's link ever shows the detailer.

What the customer sees, in order:

| trip state | customer link shows |
| ---------- | ------------------- |
| `scheduled` | "Your detailer hasn't left yet" and the appointment time (no map) |
| `on_the_way`, no position yet | "Your detailer is on the way. Waiting for their first location update" |
| `on_the_way`, position fresh | live map, car pin, destination pin, route, "about N min away", buttons to open Apple / Google Maps |
| `on_the_way`, phone went quiet | "Waiting for the detailer's latest location" with the last known pin and its age (no ETA) |
| `arrived` | "Your detailer has arrived" (no map, position wiped) |
| `completed` | "This trip has ended" |
| unknown / wrong link | "This tracking link isn't valid" |

Status: built and tested locally (see section 11). Not yet deployed and not yet
tried on a real phone outdoors.

## 2. How a job goes, end to end

1. A customer books. `/events` saves the booking with a random `tracking_token`.
2. The day before, the reminder job (`reminders.js`) emails (and texts, if the
   customer opted in) a message that includes `https://www.apdetailers.com/track?t=<token>`.
3. On the day the detailer opens `/detailer`, enters the key once, and sees the
   job list from `GET /trips`.
4. At departure the detailer taps **I'm on my way** on the job, picks the
   customer's address from the search dropdown (pre-filled with the booking
   address) and taps **Start trip**. The site calls `POST /trips/:id/start`,
   then the phone starts GPS and sends positions to `POST /location`.
5. The customer opens their link. It polls `GET /location?t=<token>`.
6. Arrival: within `ARRIVE_M` (120 m) of the destination for `ARRIVE_HOLD_MS`
   (45 s) the API marks the trip `arrived` automatically. The detailer can also
   tap **Arrived**. Sharing stops and the stored position is wiped.
7. **Mark done** sets `completed`. **Stop trip** (a mistaken tap) returns the job
   to `scheduled`.

Starting a trip automatically ends any other trip that was `on_the_way`
(marked `completed`), so only one customer is ever being tracked.

## 3. Architecture

```
 detailer phone (/detailer)             customer (/track?t=TOKEN)
        |  x-admin-key                          |  token only
        v                                       v
 Next.js proxies: pages/api/trips/[[...path]].js, pages/api/location.js
        |                                       |
        +-------------> Express API (Railway) <-+
                          location.js
                              |
                      Postgres: bookings (+ trip columns),
                                detailer_location (one row)
```

- The site never talks to the database. It forwards to the API, which keeps all
  rules (who can see what) in one place: `location.js`.
- The map is Leaflet + OpenStreetMap tiles, restyled graphite with a CSS
  filter. The route and ETA come from the public OSRM demo server, called from
  the customer's browser. No map account or API key is needed.
- Address search (`pages/api/geocode.js`) uses Photon (OpenStreetMap data) with
  a U.S. Census fallback for houses OSM doesn't have.

## 4. Data model

Migration `006_trips.sql` (idempotent; `npm run migrate` runs all migrations):

`bookings` gains:

| column | meaning |
| ------ | ------- |
| `tracking_token` | unique random 48-hex-char string, the customer's link secret. Generated in JS with `crypto.randomBytes(24)`. Old bookings get one lazily the first time they show up in `GET /trips` |
| `trip_status` | `scheduled` (default), `on_the_way`, `arrived`, `completed` |
| `trip_started_at`, `trip_ended_at` | timestamps for the trip |
| `dest_lat`, `dest_lng`, `dest_label` | destination chosen by the detailer when starting |

`detailer_location` (single row, `id = 1`, created in `004`): latest `lat`,
`lng`, `accuracy`, `heading`, `speed`, `sharing`, `updated_at`, plus
`booking_id` (added in `006`), the booking the position belongs to. Only the
latest position is stored. There is no location history. (`005` added unused
destination columns to this table; destinations now live on `bookings`.)

## 5. API reference

All detailer routes need the header `x-admin-key: <ADMIN_API_KEY>`; a wrong or
missing key returns 401. Customer routes need only the token.

### Detailer

`GET /trips` returns jobs with `date_time` from 12 hours ago to 36 hours ahead,
excluding `expired` bookings, ordered by time:

```json
{ "success": true, "trips": [
  { "id": 42, "name": "Alex", "service": "Gold Interior", "address": "1 Main St",
    "dateTime": "2026-12-15T18:00:00.000Z", "status": "scheduled", "token": "9f2c…" } ] }
```

`POST /trips/:id/start` body `{ "destination": { "lat": 40.75, "lng": -73.9, "label": "1 Main St" } }`.
400 if the destination is missing or out of range, 404 if the booking doesn't
exist. Ends any other `on_the_way` trip, sets this one `on_the_way`, clears the
old position. Replies `{ success, sendEveryMs }`.

`POST /trips/:id/arrived` (from `on_the_way`), `POST /trips/:id/stop` (from
`on_the_way` or `arrived` back to `scheduled`), `POST /trips/:id/complete`
(from any active state). Calling one when the trip is already past that state
returns `{ success: true, unchanged: true }`.

`POST /location` body `{ lat, lng, accuracy?, heading?, speed? }`. Saves the
position for the trip that is on the way. Replies
`{ success, watched, sendEveryMs, arrived? }`. Returns **409** if no trip is on
the way (the phone then stops sharing). If `arrived: true` the API just ended
the trip.

`DELETE /location` stops whichever trip is on the way (back to `scheduled`) and
wipes the position.

### Customer

`GET /location?t=TOKEN`, response always `Cache-Control: no-store`:

```json
{ "state": "scheduled", "appointmentAt": "2026-12-15T18:00:00.000Z" }
{ "state": "on_the_way", "sharing": false }
{ "state": "on_the_way", "sharing": true, "lat": 40.7, "lng": -73.9, "accuracy": 15,
  "heading": 90, "speed": 8, "updatedAt": "…", "destination": { "lat": 40.75, "lng": -73.9, "label": "1 Main St" } }
{ "state": "arrived" }      { "state": "done" }
```

Unknown or malformed token: 401. Position is returned only when the position
row belongs to this booking and is fresher than the stale cutoff.

## 6. Update pacing (keeps hosting use low)

The phone does not report constantly. The API tells it how often, based on
whether the on-the-way customer has their link open:

| situation | phone reports every |
| --------- | ------------------- |
| a valid view of that booking's link in the last 45 s | 30 seconds |
| nobody is looking | 2 minutes |

- Views are kept in API memory only, so viewing never writes to the database.
  (If the API ever runs as several copies, each only knows its own views.)
- The phone learns the new interval from each `POST /location` reply, so when a
  customer opens the link while the phone is in slow mode they see the last
  position (up to 2 minutes old) until the next check-in.
- The customer page asks every 15 s while live, every 30 s before the trip,
  every 60 s after arrival, and not at all while its tab is hidden.
- Stale cutoff = idle interval + 2 minutes (4 minutes by default). Older than
  that and the link shows "waiting", not a pin.
- The detailer page re-sends the last known fix on schedule ("heartbeat"),
  because phones don't report when parked. Side effect: a phone whose GPS died
  keeps re-sending its last fix.
- Movement is deliberately not used to slow updates. A detailer stuck in
  traffic should keep sending so the customer sees progress. Trip status and
  arrival cover "not heading there yet" and "at the job".

## 7. Configuration

| env var (on Railway) | default | meaning |
| -------------------- | ------- | ------- |
| `ADMIN_API_KEY` | (existing) | the detailer's key, entered once on `/detailer` |
| `LOCATION_ACTIVE_MS` | `30000` | report interval while watched |
| `LOCATION_IDLE_MS` | `120000` | report interval while not watched |
| `LOCATION_WATCH_MS` | `45000` | how recent a view counts as watching |
| `ARRIVE_M` | `120` | metres from destination that count as arrived |
| `ARRIVE_HOLD_MS` | `45000` | how long the detailer must stay that close |
| `SITE_URL` | `https://www.apdetailers.com` | used to build links in reminders |
| `TRACKING_OPEN` | unset | **local testing only**: skips the detailer key. Never set in production |
| `TRACKING_VIEW_TOKEN` | unused | the old shared link. Delete it if you set it |

On the site: `API_BASE_URL` overrides where the proxies send requests (defaults
to the local test API in development and the Railway API otherwise).

## 8. Privacy and security

- **Per-booking secrets.** A link reveals the detailer only while on the way to
  that booking. Before and after, no position is returned, and one customer can
  never see another's trip. Tokens are 192 bits of randomness; guessing is not
  practical. Treat a link like a password: anyone holding it sees that trip.
- The detailer routes are protected by `ADMIN_API_KEY`. The key is stored in
  the detailer phone's browser (`localStorage`).
- Only the latest position is kept, and it is wiped on arrival, stop and done.
  No history.
- The proxies on the site forward only the specific routes the pages use.
- **Consent.** This tracks a person. Tell any detailer who uses it, and add a
  line about live location (and the deposit/texting features) to the privacy
  policy (`src/Pages/Privacy-Policy`). Not done yet.
- Address search and routing call third parties (Photon, U.S. Census, OSRM,
  OpenStreetMap tiles). Requests carry coordinates/addresses and a generic
  client name, nothing about the business. The OSRM demo server and OSM tile
  servers are for modest use; if traffic grows, move to a paid provider.

## 9. Deploying

1. Deploy the API first, then the site.
2. `npm run migrate` against the production database (applies `006`).
3. Remove `TRACKING_VIEW_TOKEN` from Railway if present. Make sure
   `TRACKING_OPEN` is not set.
4. Open `/detailer` on the detailer's phone over HTTPS, allow location for the
   site, enter the key.
5. Do a dry run with a test booking before the first real job.

This branch builds on the admin-key and payments work in
`legacy-import-and-address-backfill` (it uses `requireAdminKey`), so merge that
first. It also carries the reminder job (`reminders.js`, migration `003`,
`REMINDERS.md`) because the reminder messages include the tracking link.

## 10. Troubleshooting

| symptom | likely cause |
| ------- | ------------ |
| "Wrong key" on `/detailer` | the key must be `ADMIN_API_KEY`, not a link token |
| Job list is empty | no bookings between 12 h ago and 36 h ahead, or the booking has no `date_time`, or it is `expired` |
| Customer sees "hasn't left yet" | detailer hasn't tapped **I'm on my way** for that job (or tapped it on another job) |
| Customer sees "Waiting for the detailer's latest location" | phone in slow mode (up to 2 min), phone asleep/page in background, or no signal |
| "Can't get a GPS fix" on a laptop | laptops position by Wi-Fi; check Location Services for the browser, or use the localhost-only **Simulate location** button |
| Sharing stopped by itself | the trip was ended elsewhere (another job started, or Stop/Arrived tapped); the API answers 409 |
| Detailer reloaded the page mid-trip | tap **Resume sharing** on the job |
| Address not in the dropdown | OSM lacks it; the Census fallback usually finds it. Check the spelling and city |

## 11. Testing

- `npm run dev:location` starts the real tracking routes on an in-memory
  Postgres (`pg-mem`) with the real migrations and three demo bookings, on
  port 4100, key `test-key`, printing each demo customer link. Start the site
  with `yarn dev` (it talks to port 4100 in development), open `/detailer`,
  use **Simulate location (testing only)** (shown only on localhost).
- Verified this way: job list and window, token lookup, privacy between
  customers, pacing, one active trip at a time, 409 with no trip, auto-arrival
  and its hold timer (a drive-by doesn't count), stop/arrived/complete, and in
  a real browser the whole flow including wrong key, address pick, live map,
  a second customer seeing nothing, and the arrived/ended messages.
- **Not verified:** a real phone outdoors (GPS, screen lock, iOS Safari vs
  Android Chrome, Wake Lock), the full booking-to-reminder path on a real
  Postgres, and load on the free geocoding/routing services.

## 12. Possible next steps

- Per-booking link also sent to LeadConnector.
- Real-time traffic ETA (paid routing API) instead of the Apple/Google Maps
  buttons.
- Auto-expire a trip that has been `on_the_way` for many hours.
- A health check that warns if the phone keeps re-sending an identical fix.
