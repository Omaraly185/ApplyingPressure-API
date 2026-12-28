const express = require("express");
const { google } = require("googleapis");
const moment = require("moment");
const keys = require("./googleKeys");
const https = require("https");
const BREVO_API_KEY = process.env.BREVO_API_KEY;
const prerender = require("prerender-node");
const pool = require("./db");
const app = express();
const port = process.env.PORT || 4000;
const cors = require("cors");

const payments = require("./payments");
// Stripe webhook needs the raw body, so it is mounted before express.json().
app.use(
  payments.webhookRouter({
    sendMail: (opts) => sendMail(opts),
    deleteCalendarEvent: (eventId) =>
      google
        .calendar({ version: "v3", auth: jwtClient })
        .events.delete({ calendarId: "applyingpressureaq@gmail.com", eventId }),
  }),
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cors());
prerender.set("prerenderToken", "wLU47ei7vMJkF5Gitbg7");
app.use(prerender);

const jwtClient = new google.auth.JWT({
  email: keys.client_email,
  key: keys.private_key,
  scopes: ["https://www.googleapis.com/auth/calendar"],
});

const sheetsClient = new google.auth.JWT({
  email: keys.client_email,
  key: keys.private_key,
  // read, and add a row when a job is completed in the field app (fieldSheet.js)
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
});

// Field app (detailers): sign-in and jobs from the calendar. See FIELD_APP.md.
app.use(
  "/field",
  require("./field")({
    pool,
    listEvents: (params) =>
      google
        .calendar({ version: "v3", auth: jwtClient })
        .events.list({ calendarId: "applyingpressureaq@gmail.com", ...params }),
    // The Google Sheet named by FIELD_SHEET_ID.
    readSheet: ({ spreadsheetId, range }) =>
      google
        .sheets({ version: "v4", auth: sheetsClient })
        .spreadsheets.values.get({ spreadsheetId, range })
        .then((r) => r.data.values || []),
    // Cells are entered as if typed (dates and formulas are understood).
    writeSheet: ({ spreadsheetId, data }) =>
      google
        .sheets({ version: "v4", auth: sheetsClient })
        .spreadsheets.values.batchUpdate({ spreadsheetId, requestBody: { valueInputOption: "USER_ENTERED", data } }),
    // A new tab named `title`, copied from the tab named `from`, placed last.
    copySheetTab: async ({ spreadsheetId, from, title }) => {
      const api = google.sheets({ version: "v4", auth: sheetsClient });
      const meta = await api.spreadsheets.get({ spreadsheetId, fields: "sheets.properties(sheetId,title)" });
      const source = meta.data.sheets.find((s) => s.properties.title === from);
      if (!source) throw new Error(`No "${from}" tab to copy`);
      await api.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ duplicateSheet: { sourceSheetId: source.properties.sheetId, insertSheetIndex: meta.data.sheets.length, newSheetName: title } }] },
      });
    },
    listSheetTabs: ({ spreadsheetId }) =>
      google
        .sheets({ version: "v4", auth: sheetsClient })
        .spreadsheets.get({ spreadsheetId, fields: "sheets.properties.title" })
        .then((r) => (r.data.sheets || []).map((s) => s.properties.title)),
  }),
);

jwtClient.authorize((err, tokens) => {
  if (err) {
    console.error("Error during authorization:", err);
    return;
  }
  console.log("Authorization successful!");
});

async function sendMail({ to, subject, text }) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      sender: { name: "Applying Pressure Mobile Detailing", email: "obreezy1965@gmail.com" },
      to: [{ email: to }],
      subject,
      textContent: text,
    });
    const req = https.request(
      {
        hostname: "api.brevo.com",
        path: "/v3/smtp/email",
        method: "POST",
        headers: {
          "api-key": BREVO_API_KEY,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 400) reject(new Error(parsed.message || "Brevo error"));
          else { console.log("Message sent:", parsed.messageId); resolve(parsed); }
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

app.get("/events", async (req, res) => {
  const calendar = google.calendar({ version: "v3", auth: jwtClient });

  // Calculate the date 5 months from nowgit
  const fiveMonthsFromNow = moment()
    .add(5, "months")
    .endOf("month")
    .toISOString();

  let response;
  try {
    response = await calendar.events.list({
      calendarId: "applyingpressureaq@gmail.com",
      timeMin: new Date().toISOString(),
      timeMax: fiveMonthsFromNow,
      singleEvents: true,
      orderBy: "startTime",
      maxResults: 9999,
    });
    console.log(`Fetched ${response.data.items.length} calendar events`);
    const events = response.data.items.map((event) => ({
      title: "Detail",
      start: new Date(event.start.dateTime || event.start.date),
      end: new Date(event.end.dateTime || event.end.date),
    }));
    res.json(events);
  } catch (err) {
    console.error("Error fetching events list:", err);
    res.status(500).send("Error fetching events list: " + err);
  }
});

app.post("/cermaic-quote", async (req, res) => {
  const { name, email, phoneNumber, carType } = req.body;

  const adminEmailText = `MOSTAFA AHMED HASSAN MAKE SURE TO CALL THIS PERSON:

Customer Info:
Name: ${name}
Email: ${email}
Phone Number: ${phoneNumber}
Car Type: ${carType}
`;

  try {
    await sendMail({
      to: "applyingpressureaq@gmail.com",
      subject: `Ceramic Coating Quote request for ${name}`,
      text: adminEmailText,
    });

    res.status(200).json({ success: true, message: "Email sent successfully" });
  } catch (err) {
    console.error("Error sending email:", err);
    res.status(500).json({ success: false, message: "Failed to send email" });
  }
});

app.post("/events", async (req, res) => {
  const {
    selectedDate,
    selectedTime,
    ExteriorPackage,
    interiorPackage,
    description,
    location,
    endTime,
    email,
    name,
    dogHair,
    phoneNumber,
    plusService,
    message,
    carType,
    zipcode,
    servicePrice,
    total,
    quoteMin,
  } = req.body;
  if (!selectedDate || !selectedTime) {
    return res.status(400).json({
      success: false,
      message: "Invalid request: missing selectedDate or selectedTime",
    });
  }
  const calendar = google.calendar({ version: "v3", auth: jwtClient });

  try {
    const eventStartTime = moment(
      `${selectedDate} ${selectedTime}`,
      "MMMM D, YYYY h:mm A",
    );

    const event = {
      summary: "Website Detail Appointment",
      start: {
        dateTime: eventStartTime.format("YYYY-MM-DDTHH:mm:ss"),
        timeZone: "America/New_York",
      },
      end: {
        dateTime: moment(endTime).format("YYYY-MM-DDTHH:mm:ss"),
        timeZone: "America/New_York",
      },
      description: description,
      location: location,
    };

    const createdEvent = await calendar.events.insert({
      calendarId: "applyingpressureaq@gmail.com",
      resource: event,
    });

    console.log("Created calendar event:", createdEvent.data.id);

    const service = [ExteriorPackage, interiorPackage].filter(Boolean).join(" + ");
    const needsDeposit = payments.depositsEnabled();
    const amountCents = needsDeposit ? payments.depositAmountCents(quoteMin) : null;
    const insertResult = await pool.query(
      `INSERT INTO bookings (name, phone, email, date_time, service, service_price, total, car_type, address, zipcode, status, deposit_amount, google_event_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id`,
      [
        name,
        phoneNumber,
        email || null,
        eventStartTime.toISOString(),
        service,
        servicePrice || null,
        total || null,
        carType || null,
        location || null,
        zipcode || null,
        needsDeposit ? "pending_deposit" : "confirmed",
        needsDeposit ? amountCents / 100 : null,
        createdEvent.data.id || null,
      ],
    );
    const bookingId = insertResult.rows[0].id;

    // Deposit checkout link. If Stripe fails, the booking still stands and the
    // owner is told to collect the deposit manually.
    let checkoutUrl = null;
    let depositNote = "";
    if (needsDeposit) {
      try {
        const session = await payments.createDepositSession({
          bookingId,
          name,
          email,
          amountCents,
          service,
        });
        checkoutUrl = session.url;
        await pool.query("UPDATE bookings SET stripe_session_id = $1 WHERE id = $2", [
          session.id,
          bookingId,
        ]);
        depositNote = `\nDeposit of $${(amountCents / 100).toFixed(2)} is PENDING. The slot is released automatically if it is not paid within an hour.`;
      } catch (stripeErr) {
        console.error("Failed to create Stripe session:", stripeErr);
        await pool.query("UPDATE bookings SET status = 'confirmed' WHERE id = $1", [bookingId]);
        depositNote = "\nWARNING: could not create the deposit payment link. Collect the deposit manually.";
      }
    }

    await sendMail({
      to: "applyingpressureaq@gmail.com",
      subject: `Event Created for ${name} Successfully`,
      text: `Hi,
          Great news! Someone just booked one of your services.
        Here are the details:

        Customer Info
Name: ${name}
Email: ${email}
Phone Number: ${phoneNumber}
address:${location}
services:${ExteriorPackage} and ${interiorPackage}
When:${selectedDate} ${selectedTime}
Does the vehicle have pet hair? (check if yes) : ${dogHair}
+ Services:${plusService}
Message:${message}${depositNote}
FYI Omar Aly a G.


"Hello ${name}, thank you for choosing us for your detail appointment. This is Omar from Applying Pressure Mobile Detailing. Confirming your booking for ${ExteriorPackage} and ${interiorPackage} detailing on your ${carType}. Scheduled for ${selectedDate} ${selectedTime} at ${location}. Does that sound about right?
`,
    });
    await sendMail({
      to: email,
      subject: "Confirmation: Your Appointment with Applying Pressure",
      text: `Dear ${name},
 
    Thank you for choosing Applying Pressure for your detailing needs. We are pleased to confirm your upcoming appointment:

    **Date:** ${selectedDate}
    **Time:** ${selectedTime}
${
  checkoutUrl
    ? `
    To hold your appointment, please pay your deposit of $${(amountCents / 100).toFixed(2)} within the hour:
    ${checkoutUrl}
    Your deposit is credited toward your final bill and is non-refundable. If it is not paid in time, the time slot is released.
`
    : ""
}
    We will reach out shortly to verify the details and answer any questions you might have.

    If you need to make any changes to your appointment or if you have any inquiries, please don't hesitate to contact us at applyingpressureaq@gmail.com.

    Thank you for your trust in our services. We look forward to delivering an exceptional experience for you.

    Warm regards,

    The Applying Pressure Team
  `,
    });
    res
      .status(200)
      .json({ success: true, message: "Appointment created successfully", checkoutUrl });
  } catch (err) {
    console.error("Error creating event:", err);
    res
      .status(500)
      .json({ success: false, message: "Failed to create appointment" });
  }
});

const ADMIN_API_KEY = process.env.ADMIN_API_KEY;

// ADMIN_LOCAL_OPEN=1 lets the admin page work without a key when this API runs
// on your own computer: only requests made from this same machine get through,
// and the switch is ignored on Railway or with NODE_ENV=production.
const ADMIN_LOCAL_OPEN =
  process.env.ADMIN_LOCAL_OPEN === "1" && process.env.NODE_ENV !== "production" && !process.env.RAILWAY_ENVIRONMENT;
const isLoopback = (req) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress);

function requireAdminKey(req, res, next) {
  if (ADMIN_LOCAL_OPEN && isLoopback(req) && !req.headers["x-forwarded-for"]) return next();
  if (!ADMIN_API_KEY || req.headers["x-admin-key"] !== ADMIN_API_KEY) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
  next();
}

const BOOKING_FIELDS = ["name", "phone", "date_time", "service", "service_price", "total", "car_type", "address", "zipcode"];

app.get("/bookings", requireAdminKey, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM bookings ORDER BY date_time DESC",
    );
    res.json(result.rows);
  } catch (err) {
    console.error("Error fetching bookings:", err);
    res.status(500).json({ success: false, message: "Failed to fetch bookings" });
  }
});

app.put("/bookings/:id", requireAdminKey, async (req, res) => {
  const { id } = req.params;
  const updates = BOOKING_FIELDS.filter((f) => f in req.body);
  if (updates.length === 0) {
    return res.status(400).json({ success: false, message: "No valid fields to update" });
  }
  const setClause = updates.map((f, i) => `${f} = $${i + 1}`).join(", ");
  const values = updates.map((f) => req.body[f]);
  try {
    const result = await pool.query(
      `UPDATE bookings SET ${setClause} WHERE id = $${updates.length + 1} RETURNING *`,
      [...values, id],
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    res.json({ success: true, booking: result.rows[0] });
  } catch (err) {
    console.error("Error updating booking:", err);
    res.status(500).json({ success: false, message: "Failed to update booking" });
  }
});

app.delete("/bookings/:id", requireAdminKey, async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query("DELETE FROM bookings WHERE id = $1 RETURNING id", [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    res.json({ success: true });
  } catch (err) {
    console.error("Error deleting booking:", err);
    res.status(500).json({ success: false, message: "Failed to delete booking" });
  }
});

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
