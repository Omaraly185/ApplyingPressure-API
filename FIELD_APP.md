# Field app API

Lets the detailers' field app (`applyingpressurefield`) sign in and read the
jobs on the Google Calendar. Code: `field.js`, mounted at `/field` in `server.js`.

## What it does

| Endpoint | Who can call it | Returns |
| --- | --- | --- |
| `POST /field/login` with `{ email, password }` | anyone | `{ token, expiresAt, user: { email, name } }` |
| `GET /field/jobs` with `Authorization: Bearer <token>` | signed-in detailers | `{ jobs: [...] }` |

`/field/jobs` reads the same calendar the website books into, then looks up
each event in the `bookings` table by `google_event_id` to add the client's
name, phone, address, car type, service and price.

- Events added by hand in Google Calendar have no booking behind them. They
  still come through, with the event title, location and description only.
- All-day entries and cancelled events are left out.
- Default range is 45 days back to 60 days ahead. `?from=YYYY-MM-DD&to=YYYY-MM-DD`
  changes it (200 days at most).
- The client's email is never sent to the field app.

- Meetings and blocked time are left out by title ("meeting", "no availability",
  "day off" and similar; the list is `NOT_A_JOB` in `fieldParse.js`).
- What's left counts as a job when its title has a job word ("appointment",
  "detail", "maintenance", "wash"...; `JOB_WORDS`), or it has a booking row, or
  its description names a car or a service. Anything else is treated as personal.

Each job: `id` (calendar event id), `bookingId`, `start`, `end`, `title`,
`customer`, `phone`, `altPhones`, `address`, `vehicle`, `vehicleType`, `service`,
`servicePrice`, `total`, `bookingStatus`, `comments`, `timeNotes`, `otherNotes`,
`salesRep`, `manager`, `detailers`, `description`.

## History

`GET /field/history` (signed in) returns past bookings from the `bookings`
table, newest first, from 1 January 2025 (or `?from=YYYY-MM-DD`) up to now, in
the same shape as `/field/jobs`. Expired and cancelled bookings are left out.
The field app's History screen adds these to the recent jobs from the
calendar; a booking linked to a calendar event shares its id, so it shows once.

## Reading the event description

Most events are not website bookings, so their details live in the description
text. `fieldParse.js` reads it and fills in the fields above:

| Field | Where it comes from |
| --- | --- |
| `phone` | `Phone:-` in the booking tool's footer, else a number on a name line. Extra numbers go to `altPhones`. |
| `address` | the booking row, else the event's location, else an `Address:` block |
| `vehicle` | `Car:` or the plain line naming the car |
| `vehicleType` | size words ("2 row suv", "sedan/coupe", "wagon"), else the model ("Camry", "Tahoe"). Null when neither is there, e.g. only "Volvo". |
| `service` | `Service -` lines and any line with a price |
| `customer` | `Name:`, a "name + phone" line, or the plain line before the car |
| `detailers`, `salesRep`, `manager` | `APD:`, `Sales rep:` / `APL:`, `C.O.M:` |
| `comments`, `timeNotes` | `Comment(s):`, `Time/...:` |

Lines it can't place go to `otherNotes`, and `description` keeps the full text,
so nothing is dropped. The footer's reschedule and cancel links are never sent
to the field app. A booking row, when there is one, wins over the description.

To keep it reliable, write new events with labels: `Name:`, `Car:` (include the
size, e.g. "BMW X5, 2 row suv"), `Service -`, `Address:`, `Comments:`.

## Arrival check

`GET /field/geocode?address=...` (signed in) returns `{ found, lat, lng }` for a
job's street address. The field app uses it to check a detailer is within 100
metres of the job before "I'm Here (Arrived)" goes through; if they are further
away, or the position can't be checked, the app warns them and asks twice
before letting them mark arrived anyway.

- The lookup sends only the address text (no name or phone) to the U.S. Census
  Bureau geocoder, then to Photon (OpenStreetMap) if that finds nothing.
- Jobs are expected in the NYC / New Jersey / Long Island area. A match outside
  it is treated as the wrong one (the same street name exists in many states):
  the address is looked up again pinned to the area, and the closest match to
  NYC wins. If nothing in the area turns up, the answer is `found: false,
  outsideArea: true` and the job gets no pin. `FIELD_AREA` changes the box.
- The fallback search (Photon) is fuzzy, so its answer only counts when the
  house number, street name and zip match what was asked. Otherwise a similar
  address somewhere else would get the pin.
- Calendar locations are tidied first: the country is dropped, a zip stuck to
  the next word is separated, and run-together words ("12 Oak AveBrooklyn")
  are split.
- An address with no city, state or zip ("120 Oak Ave") is tried in each NYC
  borough (and in Queens' "109-13" form). One match pins it; more than one
  answers `ambiguous: true`, because guessing the borough would be wrong.
- A location that is a maps link: a full Apple Maps link carries the address
  and exact point, which `/field/jobs` returns as `address`, `coords` and
  `mapUrl`. A short link (`maps.apple/p/...`, `maps.app.goo.gl/...`) has to be
  followed: `GET /field/geocode?link=...` does that, for Apple and Google maps
  addresses only.
- Only matches with a house number count. "Hyattsville, MD" alone is not
  precise enough, so those jobs can't be checked and the app says so.
- Results are saved in the `address_positions` table (migration 014,
  `fieldPlaces.js`), so each address is looked up once ever. `/field/jobs` and
  `/field/history` send saved positions with each job (`coords`, or `place` for
  an address known not to be placeable). A "not found" is tried again after a
  week; a lookup service that didn't answer is not saved at all. Without the
  table, results are only remembered in memory until the next deploy.

## Google Sheet

`GET /field/sheet` (signed in) returns the connected Google Sheet: `headers`
(the first row) and `rows` (each later row as `{ header: value }`, blank rows
skipped). It is read fresh on every request, so the field app sees the
current sheet each time it refreshes. Access is read-only.

The workbook has one tab per month ("Dec 26", "March 26"...). The endpoint
reads this month's tab, or the one for `?month=YYYY-MM`, and answers with
`tab: null` and no rows if that month has no tab. Only columns A to L (the job
columns) are read, so the earnings summary to the right of them is never sent
to the field app. `FIELD_SHEET_COLUMNS` changes the columns.

Setup:

1. Turn on the **Google Sheets API** in the same Google Cloud project the
   calendar uses.
2. Share the sheet (Viewer) with the service account's email: the
   `client_email` in the key file the API already uses for the calendar.
3. Set `FIELD_SHEET_ID` to the long id in the sheet's address
   (`docs.google.com/spreadsheets/d/<this part>/edit`). To read one fixed
   range instead of the month's tab, set `FIELD_SHEET_RANGE`, e.g. `Prices!A1:F200`.

Until `FIELD_SHEET_ID` is set the endpoint answers `configured: false`.

### Completed jobs are added to the sheet

When a job is completed in the field app it is also written to this sheet
(`fieldSheet.js`), in the tab of the job's month, on the first row whose Name,
Phone and Date/Time are empty, filled the way the rows are filled by hand:

| Column | Gets |
| --- | --- |
| Name | the client's name |
| Phone | the ten digits, or `N/A` |
| Date/Time | the appointment time, e.g. `12/3/26 10:00 AM` |
| Service | the service done (the updated one if it was changed), then each upsell, comma separated |
| Total | the final price charged (not including tip) |
| Service Price | the total minus the upsells |
| Upsell | the upsells added up |
| Who Did The job | the detailer who completed it |
| APCM | the C.O.M named on the calendar event, when there is one |

If the month has no tab yet (the first job of January, say), one is made as a
copy of the **Template** tab, named like the others ("Jan 27", "March 27") and
placed after the last tab. If there is no Template tab the app says the month
has no tab and nothing is written.

APD Payment and APCM Payment are the formulas already filled down the sheet and
are left alone (they are only added if the row has none). Nothing outside
columns A to K of that one row is touched. A job is written once: the report
remembers the tab and row (`sheet_tab`, `sheet_row`, migration 011). If the
sheet can't be written the report is still saved, and the app says why and
offers to try again.

For this to work the sheet must be shared with the API's Google service account
as an **Editor** (Viewer is enough only for reading).

### Correcting a completed job

`PATCH /field/reports/:id` corrects a completed job. It takes any of `customer`,
`phone`, `address`, `vehicle`, `vehicleType`, `finalService`, `upsells`,
`finalPrice`, `bookingNotes`, `inspectionNotes`, `checklist`,
`detailingStartedAt` and `completedAt`; pictures are replaced or removed with
the photo routes. It is what the app's **Edit** button on the Job
Summary uses. The report is updated and stamped with who corrected it and when
(`edited_by`, `edited_at`); the booking's service and total are rebuilt from
what the booking said before the app first changed it
(`booking_original_service`, migration 013); and the job's row on the sheet
gets the new Name, Phone, Service, Total, Service Price and Upsell (only the
cells whose value changed). Once a job has been corrected, the app shows the
report's copy of the client, car and notes instead of the calendar's. The sheet row is only
changed if it still holds that client's name. If it was moved, the app says so
and the row has to be corrected by hand.

## Why it has its own sign-in

Jobs contain client names, phone numbers and home addresses. The public
`GET /events` deliberately shows times only, and the admin key can edit and
delete bookings, so neither is safe to put in an app on detailers' phones.
The field app gets its own accounts and a token that expires.

- Passwords are stored only as salted scrypt hashes, in the `FIELD_USERS` variable.
- Tokens are signed with `FIELD_TOKEN_SECRET` and last 12 hours (`FIELD_TOKEN_HOURS`).
- After 8 wrong passwords for one email from one address, sign-in is blocked for 15 minutes.
- Removing someone from `FIELD_USERS` (and redeploying) cuts off their token at once.
  Changing `FIELD_TOKEN_SECRET` signs everyone out.
- Every detailer sees every job on the calendar. There is no per-detailer assignment yet.

## Setup (Railway variables)

1. Make a user entry. It asks for the password and prints the entry and a fresh secret:

   ```
   node scripts/make-field-user.js detailer@example.com "First Name"
   ```

2. Set the variables:

   ```
   FIELD_TOKEN_SECRET=<64 random hex characters>
   FIELD_USERS=[{"email":"...","name":"...","salt":"...","hash":"..."}]
   ```

   `FIELD_USERS` is a JSON list: one object per detailer.

Until both are set, every `/field` request answers 503 and nothing is exposed.

3. In the field app, set `VITE_API_URL` to this API's address (see its `.env.example`).
   Without it the field app keeps running on mock data.

## Trying it locally without real data

```
npm run dev:field        # http://localhost:4200, dev@example.com / dev-password-1
```

This runs the real router against a made-up calendar and made-up bookings, so
no Google or database access is needed and no client data is involved. Then in
the field app: `VITE_API_URL=http://localhost:4200 npm run dev`.

## Not built yet

- Job progress (on the way, arrived, photos, checklist, completed) stays on the
  detailer's phone. The API doesn't store it, so the field app treats any job
  before today as completed.
- Starting a trip in the field app does not yet start live tracking for the client.
- Tokens can't be revoked one at a time, only by the steps above.

## Job reports (what the detailer recorded)

When a detailer presses **Complete Job**, the field app saves the whole job to
the database. Code: `fieldReports.js`. Tables: `migrations/008_job_reports.sql`
(run that one file against the database once, e.g. `psql "$DATABASE_URL" -f
migrations/008_job_reports.sql`; it only creates that table. Note that `npm
run migrate` runs every migration, including 002 and the one-off clean-up in
007, so only use it if you mean to apply those too. Until 008 has run the app
works as before and saving answers "isn't set up on the server yet").

Everything goes in one table, `job_reports`, one row per completed job: who did
it, arrival time and distance from the address (and whether they pressed
"arrived anyway"), detailing start / finish / completion times,
`worked_minutes`, the booking's notes, the walkaround (damage) notes, the
checklist with what was ticked, how many required photos were skipped, a copy
of the client / car / service / price as the detailer saw them, and the
pictures. The pictures sit in two columns: `photo_list` (which pictures exist:
damage / before / after and which shot) and `photos` (the images). Lists only
read `photo_list`, so History stays quick. The bookings table holds no photos.

The last screen before Complete Job is **Final Price**: the detailer can correct
the service, add upsells and write the price. The report keeps them apart:
`booked_service` (the service as originally booked), `updated_service` (the
corrected one, only filled when it was changed) and `upsells` (its own column:
name and price each) and must write the total the client paid, not including tip
(`final_price`). `quote` stays the price that was booked. These columns come
from migrations 009 and 010.

On completion the job's row in `bookings` is brought up to date too: `service`
becomes the service that was done with each upsell added on the end ("Interior
Gold + Pet hair removal"), and `total` becomes the final price. `service_price`
is left as booked, and the report keeps the original quote.

The job still lives in `bookings`: each report points at its booking
(`booking_id`). If the job had no booking row (added by hand in the calendar),
one is added on completion, with the price taken from the booking or from the
last `$` amount in the service line. An existing booking is found by its id, its
calendar event, the same start time, or the same day and phone number, so a job
is never added twice. Saving the same job again updates its report.

Routes (all need sign-in):

- `POST /field/reports` — the report, without pictures → `{ reportId, bookingId, bookingAdded }`
- `PUT /field/reports/:id/photos/:kind/:shot` — one picture as the request body (JPEG, PNG or WebP, 3 MB at most, 40 per job)
- `GET /field/reports/:id/photos/:kind/:shot` — one picture back

`/field/jobs` and `/field/history` attach the saved report to each job
(`report`, with a list of its pictures). A job with a report counts as
completed, so it shows in the Completed tab and in History with its times,
notes, checklist and photos on every device.

In the app: pictures are shrunk to 1600 px JPEGs (roughly 100–400 KB each)
before they are sent, one at a time. If the connection drops, the Job Complete
screen and My Jobs say the report isn't saved and offer to try again; it also
retries on the next refresh, and only sends the pictures that are missing. The
demo account saves nothing.

Pictures are stored in Postgres, inside the report's row. At about 25 pictures
a job that is a few MB per job; if the database grows too large, move the image
bytes to file storage and keep `photo_list`.

## Texting a client (LeadConnector)

The job details screen has a text button next to the call button. The detailer
picks a ready-made message (on my way, running late, arrived, job complete,
review link) or writes their own, sees the wording, and sends it. Nothing is
texted automatically. The text goes out from the business's LeadConnector
number (`fieldText.js`), so it appears in that client's LeadConnector
conversation and replies go to the LeadConnector inbox.

- `GET /field/texts` (signed in) -> `{ enabled, testMode, reviewLink }`
- `POST /field/texts { phone, message, customer, jobKey, kind }` (signed in)
- `POST /field/texts/picture?phone=...` (signed in, JPEG or PNG body, 3 MB max)
  -> `{ url }`: uploads a picture to LeadConnector. The app then sends
  `attachments: [url]` in `POST /field/texts` (up to 3 per text, with or
  without words). Only addresses made by this route, for the same client, in
  the last 15 minutes are accepted.
- `GET /field/texts/thread?phone=...&day=YYYY-MM-DD` (signed in) ->
  `{ day, messages: [{ id, body, mine, at, status, attachments }] }`: the texts
  exchanged with that client on that one day (New York time; default today),
  shown as a chat in the app. Earlier history is never sent to the app. This
  needs two more scopes on the token: `conversations.readonly` and
  `conversations/message.readonly`.

- `GET /field/texts/replies?phones=a,b,c` (signed in) -> `{ replies: [{ phone, at }] }`:
  which of those clients' last text today is one they sent. The app asks every
  30 seconds while it is on screen, for today's jobs only, and shows "New text
  from ..." with a mark on the job. One LeadConnector call covers all clients
  and is shared for 20 seconds. Needs `LEADCONNECTOR_LOCATION_ID`. The app must
  be open: a closed app or locked phone is not notified. A call from the client
  that nobody picked up (LeadConnector status `no-answer`, `voicemail`, `busy`,
  `canceled`, `failed`) is reported the same way, with `kind: "missed_call"`,
  and appears in the day's conversation as "Missed call".

Settings:

| Variable | What it is |
|---|---|
| `LEADCONNECTOR_LOCATION_ID` | the sub-account's id, used to check for new replies |
| `LEADCONNECTOR_TOKEN` | Private Integration Token of the sub-account, with scopes `conversations/message.write`, `contacts.readonly`, `contacts.write` |
| `LEADCONNECTOR_FROM_NUMBER` | optional: which of the account's numbers to send from (blank = the account's default) |
| `LEADCONNECTOR_ONLY_TO` | optional: comma-separated numbers. When set, texts go to these numbers only and every other number is refused. Use it for testing; remove it to text clients |
| `FIELD_REVIEW_LINK` | optional: the review page address. When set, the app offers a "Review link" message |

Access: a client can only be texted, their conversation read, and their
replies announced once a detailer has started heading to their job (the job is
saved as on the way, arrived or in progress), and for the rest of the day the
job is completed. Before that, and after a trip is cancelled, every texting
route answers 403 `not_started` for that client and the app shows no text
button.

Rules: the client is looked up in LeadConnector by phone and created as a
contact if missing; a client who has opted out of texts is never texted; a
message is at most 600 characters; one detailer can send at most 40 texts an
hour. The app only keeps "last text sent" on the device; the full record is
the LeadConnector conversation.


## Job summary link for the client

When a job is completed in the app, the client is texted a link to a summary
of their job (`fieldSummary.js`):

    Hi Nora, thank you for choosing Applying Pressure Mobile Detailing!
    Here's a summary of your detail: https://www.apdetailers.com/summary/<token>

- `GET /field/summary/:token` is a plain web page with no sign-in. It shows the
  client's first name, the date, vehicle, service, upsells, the detailer's
  first name, start and finish time, duration, the total charged ("not
  including tip") and the detailer's walkaround notes. If `FIELD_REVIEW_LINK`
  is set it also has a "Leave us a review" button.
- It does **not** show pictures, the checklist, the booking's own notes, the
  phone number or the address.
- The page always shows the report as it is now, so a job corrected later in
  the app shows the corrected service and total.
- The token is the report number plus a signature made with
  `FIELD_TOKEN_SECRET`: a link can't be guessed or altered to open another
  job. Nothing extra is stored. Changing `FIELD_TOKEN_SECRET` breaks links
  already sent.
- A link stops opening 14 days after the job was finished (`LINK_DAYS` in
  `fieldSummary.js`); the page then says it has expired.
- The text is sent once per job. When it was sent is kept in the completed
  report's `progress` (`summaryTextAt`), so saving the job again never texts
  twice. If the text fails, the job is still saved, the app's Job Complete
  screen says why, and saving again retries.
- It is not sent when: texting isn't set up, `FIELD_SUMMARY_URL` isn't an
  `https://` address, the job has no valid phone number, the client opted out,
  test mode is on and the number isn't the test number, or the job was
  finished more than 24 hours ago.
- It follows the same rules as every other text (`LEADCONNECTOR_ONLY_TO` test
  mode, opt-outs) but is sent by the server itself, so it doesn't count
  against the detailer's 40 texts an hour.

| Variable | What it is |
| --- | --- |
| `FIELD_SUMMARY_URL` | the address clients open, with the token added on the end: `https://www.apdetailers.com/summary`. Until this is set no summary link is texted |

The client only ever sees the website's domain, never the API's or the field
app's. The website (`next.config.js`, `rewrites`) passes `/summary/:token` on
to this API's `/field/summary/:token`; it uses the Railway address unless the
website's `SUMMARY_API_URL` says otherwise. Both the API and the website have
to be deployed for a link to open.

## Sales Desk (sales reps)

A desktop screen in the same field app, for a sales rep on a call. It answers
three questions and changes nothing (appointments are still booked in
LeadConnector): do we serve this ZIP, what does the job cost and how long is
it, and when could it fit given the schedule, the drive and the weather.

Code: `sales/` here (routes in `sales/index.js`), `src/sales/` in the field app.

### Roles

Each `FIELD_USERS` entry may carry `"role"`:

| role | sees | API |
|---|---|---|
| `detailer` (default, and every account made before roles) | the field app | everything except `/field/sales/...` |
| `sales` | the Sales Desk only | only `/field/sales/...` |
| `admin` | both, with a switch | both |

Make a sales rep: `node scripts/make-field-user.js --role sales <email> <name>`
and add the printed entry to `FIELD_USERS`. The role is read from `FIELD_USERS`
on every request, so changing it takes effect on the next deploy.

### Settings

| Variable | What it does |
|---|---|
| (none needed) | The hourly forecast comes from the U.S. National Weather Service: free, no key, about six and a half days ahead. Days past that show "Weather pending". |
| `WEATHERAPI_KEY` | Optional: use WeatherAPI.com instead (free plan 3 days, Starter $7/month 7 days). |
| `SALES_WEATHER` | Optional: `nws`, `weatherapi` or `none` to pick the source outright. |
| `NWS_USER_AGENT` | Optional: how this server names itself to the Weather Service, which asks for a contact, e.g. `(yoursite.com, you@yoursite.com)`. Default is a generic name. |
| `SALES_VAN_BASE`, `SALES_VAN_BASE_NAME` | Where the van starts and ends every day (`lat,lng`, and what to call it). Default: Astoria Park. |
| `SALES_OSRM_URL` | Another OSRM server for driving times. Default: the public demo server (no uptime promise). |
| `SALES_ADDRESS_LOOKUPS=off` | Don't look up (and save) map positions for jobs that have none yet. Those jobs then show as "not on the map" with a rough drive time. |
| `SALES_ROUTING=estimate` | Skip the routing service and use straight-line estimates. |
| `SALES_WEATHER_MOCK=1` | Development only: a made-up forecast. Ignored on a deployed server. |

Business rules live in files, not in the screens:

- `sales/servedZips.json`, `sales/serviceArea.js`: served and excluded ZIPs, travel fees, minimums, per-ZIP limits. The served list is a copy of the website's (`monthlyValidation.js`).
- `sales/config.js`: vans, working hours, days off, set-up and pack-up time, weather limits.
- **Traffic-aware drive times (TomTom)**: `sales/tomtom.js` (the TomTom Calculate Route request), `sales/traffic.js` (the one service everything goes through), `sales/usage.js` (the monthly count), `fieldTravel.js` (the detailers' "leave by" time). Rules are in `sales/config.js` under `travel`.
  - Set `TOMTOM_API_KEY` on the server (never in the app). Without it nothing breaks: the Sales Desk uses plain driving times (OSRM, no traffic) and the detailers' card says the drive time isn't available. `TOMTOM_MONTHLY_LIMIT` (default 20000) is the number of requests a month we allow ourselves; `SALES_TRAFFIC=off` turns TomTom off; `SALES_TRAFFIC=mock` is made-up traffic for local trials only.
  - Run `migrations/015_routing_usage.sql` so the monthly count survives restarts (until then it is counted in memory).
  - Usage: below 80% normal; 80% a notice for admins on the Sales Desk; 90% only the detailers' calculations go out (the Sales Desk falls back to plain driving times); 100% no requests.
  - Sales Desk openings: a job after another job starts no earlier than that job's end + the drive + a 10-minute buffer, and must leave the drive + 10 minutes before the next job. Each drive is asked for the time it would start. "Additional driving" uses raw drives only. Spare time before the next job: 15 minutes or more is comfortable, less is tight. `holdDriveTime: false` in `sales/config.js` goes back to "the van is free the minute a job ends".
  - Detailers: when one has arrived at a job, `GET /field/travel/next?job=<id>` works out the drive to the next job of the day once (leaving when the current job is expected to end) and saves it in that job's report (`progress.travel`). Later calls return the saved one. Leave by = next start - drive - 10 minutes. The app's Next Appointment card and the Sales Desk's Upcoming page both read the saved estimate and count down on their own clocks.
- `sales/upcoming.js`: the "Upcoming appointments" tab. `GET /field/sales/upcoming?days=7` lists the booked jobs still to come with the forecast at each job's own address, hour by hour: **At risk** (an hour the rules block: below 35°F, gusts above 25 mph, rain chance above 40% or snow), **Watch** (35–39°F or gusts of 21–25 mph), **Clear**, or **Pending** (no forecast yet). Read-only.
- Field app `src/data/services.js`: prices (the booking page's). `src/sales/salesConfig.js`: how long a job takes.

Calendar entries titled "day off", "vacation", "unavailable", "blocked" and
the like count as time the van can't work; an all-day one closes the day.

### Outside services

Only a ZIP code or map coordinates are ever sent out, never a client's name,
phone or address text: U.S. Census TIGERweb (ZIP outline), Zippopotam.us (ZIP
place name), the National Weather Service (forecast), OSRM (driving times).

### Trying it locally

`npm run dev:field` starts a stand-in API on port 4200 with made-up jobs and
weather: sign in as `sales@example.com`, `admin@example.com` or
`dev@example.com` (password `dev-password-1`). `npm test` runs the rules.
