// Scheduled customer messages: a reminder the day before the appointment and a
// review request the day after. Sent by email, and by text when the customer
// opted in to texts on the booking form.
//
// Env vars:
//   REMINDERS_ENABLED          must be "true" or the job does not run at all
//   REVIEW_URL                 your Google review link; review requests are skipped if unset
//   TWILIO_ACCOUNT_SID         ]
//   TWILIO_AUTH_TOKEN          ] SMS is skipped unless all three of these
//   TWILIO_FROM                ] are set (TWILIO_FROM = your Twilio number, E.164)
//   TWILIO_MESSAGING_SERVICE_SID  optional: use instead of TWILIO_FROM
const https = require("https");
const querystring = require("querystring");
const pool = require("./db");

const TZ = "America/New_York";
const INTERVAL_MS = 15 * 60 * 1000;
const BUSINESS_PHONE = "929-528-5191";
const SITE_URL = process.env.SITE_URL || "https://www.apdetailers.com";
const trackLink = (b) => (b.tracking_token ? `${SITE_URL}/track?t=${b.tracking_token}` : null);

const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM, TWILIO_MESSAGING_SERVICE_SID, REVIEW_URL } =
  process.env;

const smsEnabled = () =>
  Boolean(TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN && (TWILIO_FROM || TWILIO_MESSAGING_SERVICE_SID));

// US numbers only. Returns +1XXXXXXXXXX or null.
function toE164(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits[0] === "1") return `+${digits}`;
  return null;
}

function formatWhen(date) {
  return new Date(date).toLocaleString("en-US", {
    timeZone: TZ,
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function sendSms(to, body) {
  return new Promise((resolve, reject) => {
    const form = {
      To: to,
      Body: body,
      ...(TWILIO_MESSAGING_SERVICE_SID
        ? { MessagingServiceSid: TWILIO_MESSAGING_SERVICE_SID }
        : { From: TWILIO_FROM }),
    };
    const payload = querystring.stringify(form);
    const req = https.request(
      {
        hostname: "api.twilio.com",
        path: `/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
        method: "POST",
        auth: `${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let parsed = {};
          try {
            parsed = JSON.parse(data);
          } catch (e) {
            /* leave empty */
          }
          if (res.statusCode >= 400) reject(new Error(parsed.message || `Twilio error ${res.statusCode}`));
          else resolve(parsed);
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

// Sends via every channel the customer is reachable on. Returns how many sent.
async function deliver(booking, { subject, emailText, smsText }, sendMail) {
  let sent = 0;
  let attempted = 0;

  if (booking.email) {
    attempted++;
    try {
      await sendMail({ to: booking.email, subject, text: emailText });
      sent++;
    } catch (err) {
      console.error(`Email failed for booking ${booking.id}:`, err.message);
    }
  }

  const to = booking.sms_consent && smsEnabled() ? toE164(booking.phone) : null;
  if (to) {
    attempted++;
    try {
      await sendSms(to, smsText);
      sent++;
    } catch (err) {
      console.error(`SMS failed for booking ${booking.id}:`, err.message);
    }
  }

  return { sent, attempted };
}

// Claims rows by stamping the column first, so overlapping runs can never send
// twice. If every attempted channel failed, the stamp is cleared so the next run
// retries.
async function processBatch({ claimSql, column, build, sendMail }) {
  const { rows } = await pool.query(claimSql);
  for (const booking of rows) {
    const { sent, attempted } = await deliver(booking, build(booking), sendMail);
    if (attempted > 0 && sent === 0) {
      await pool.query(`UPDATE bookings SET ${column} = NULL WHERE id = $1`, [booking.id]);
    }
  }
  return rows.length;
}

const COLUMNS = "id, name, phone, email, date_time, service, address, sms_consent, tracking_token";

// Bookings made more than 24h ahead, starting within the next 24h.
const REMINDER_SQL = `
  UPDATE bookings SET reminder_sent_at = now()
   WHERE id IN (
     SELECT id FROM bookings
      WHERE reminder_sent_at IS NULL
        AND status IN ('confirmed', 'deposit_paid')
        AND date_time > now()
        AND date_time <= now() + interval '24 hours'
        AND created_at < date_time - interval '24 hours'
      FOR UPDATE SKIP LOCKED)
  RETURNING ${COLUMNS}`;

// Real website bookings only: created_at < date_time excludes jobs imported
// after the fact from the legacy spreadsheet.
const REVIEW_SQL = `
  UPDATE bookings SET review_request_sent_at = now()
   WHERE id IN (
     SELECT id FROM bookings
      WHERE review_request_sent_at IS NULL
        AND status IN ('confirmed', 'deposit_paid')
        AND date_time < now() - interval '1 day'
        AND date_time > now() - interval '3 days'
        AND created_at < date_time
      FOR UPDATE SKIP LOCKED)
  RETURNING ${COLUMNS}`;

function buildReminder(b) {
  const when = formatWhen(b.date_time);
  return {
    subject: "Reminder: your detail appointment is tomorrow",
    emailText: `Hi ${b.name},

This is a reminder of your upcoming appointment with Applying Pressure Mobile Detailing:

When: ${when}
Service: ${b.service || "Detail appointment"}
Where: ${b.address || "your location"}

${trackLink(b) ? `On the day, follow your detailer's arrival here: ${trackLink(b)}\n\n` : ""}If you need to change anything, reply to this email or call us at ${BUSINESS_PHONE}.

See you soon,
The Applying Pressure Team`,
    smsText: `Applying Pressure Mobile Detailing: reminder, your ${b.service || "detail"} appointment is ${when}. ${trackLink(b) ? `Track your detailer: ${trackLink(b)} ` : ""}Questions? Call ${BUSINESS_PHONE}. Reply STOP to opt out.`,
  };
}

function buildReview(b) {
  return {
    subject: "How did we do?",
    emailText: `Hi ${b.name},

Thank you for choosing Applying Pressure Mobile Detailing. If you're happy with the result, a quick Google review helps us a lot:

${REVIEW_URL}

If anything wasn't right, reply to this email or call ${BUSINESS_PHONE} and we'll make it right.

Thanks again,
The Applying Pressure Team`,
    smsText: `Thanks for choosing Applying Pressure! If you're happy with the results, a quick review helps a lot: ${REVIEW_URL} Reply STOP to opt out.`,
  };
}

let running = false;

async function runOnce(sendMail) {
  if (running) return;
  running = true;
  try {
    await processBatch({ claimSql: REMINDER_SQL, column: "reminder_sent_at", build: buildReminder, sendMail });
    if (REVIEW_URL) {
      await processBatch({ claimSql: REVIEW_SQL, column: "review_request_sent_at", build: buildReview, sendMail });
    }
  } catch (err) {
    console.error("Reminder job error:", err);
  } finally {
    running = false;
  }
}

function startReminderJob({ sendMail }) {
  if (process.env.REMINDERS_ENABLED !== "true") {
    console.log("Reminders disabled (set REMINDERS_ENABLED=true to enable)");
    return;
  }
  console.log(
    `Reminders enabled. SMS: ${smsEnabled() ? "on" : "off"}. Review requests: ${REVIEW_URL ? "on" : "off (REVIEW_URL not set)"}.`,
  );
  setTimeout(() => runOnce(sendMail), 30 * 1000);
  setInterval(() => runOnce(sendMail), INTERVAL_MS);
}

module.exports = { startReminderJob, runOnce, toE164, formatWhen, buildReminder, buildReview, sendSms };
