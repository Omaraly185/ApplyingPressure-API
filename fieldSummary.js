// The job summary a client gets a link to when their job is completed.
//
//   GET /field/summary/:token   a plain web page, no sign-in: what was done,
//                               when, by whom and what was charged.
//
// Deliberately NOT on the page: pictures, the checklist, the booking's own
// notes, the client's phone number and address.
//
// The link holds the report's number and a signature made with
// FIELD_TOKEN_SECRET, so a link can't be guessed or changed to open another
// client's job. Nothing is stored for it. Mounted by field.js.
const crypto = require("crypto");

const BUSINESS = "Applying Pressure Mobile Detailing";
const ZONE = "America/New_York";
const LINK_DAYS = 14; // a link stops opening this long after the job was finished
const SEND_WINDOW_MS = 24 * 60 * 60 * 1000; // a job finished longer ago than this is never texted about

const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const firstName = (v) => String(v || "").trim().split(/\s+/)[0] || "";
const money = (n) => (Number.isFinite(Number(n)) && n !== null ? `$${Number(n).toFixed(2).replace(/\.00$/, "")}` : "");
const day = (d) => new Date(d).toLocaleDateString("en-US", { timeZone: ZONE, weekday: "long", month: "long", day: "numeric", year: "numeric" });
const clock = (d) => new Date(d).toLocaleTimeString("en-US", { timeZone: ZONE, hour: "numeric", minute: "2-digit" });
const lasted = (m) => (m >= 60 ? `${Math.floor(m / 60)} hr${m % 60 ? ` ${m % 60} min` : ""}` : `${m} min`);

function sign(secret, id) {
  return crypto.createHmac("sha256", secret).update(`job-summary:${id}`).digest("base64url").slice(0, 22);
}

function tokenFor(secret, id) {
  return secret ? `${id}-${sign(secret, id)}` : null;
}

// The report number a link is for, or null when the link isn't one of ours.
function readToken(secret, token) {
  const m = /^(\d{1,12})-([A-Za-z0-9_-]{22})$/.exec(String(token || ""));
  if (!m || !secret) return null;
  const a = Buffer.from(m[2]);
  const b = Buffer.from(sign(secret, m[1]));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? Number(m[1]) : null;
}

const CSS = `
*{box-sizing:border-box}
html{background:#07090d}
body{margin:0;min-height:100vh;background:#07090d;color:#f4f6f9;font-family:-apple-system,BlinkMacSystemFont,"Helvetica Neue",Roboto,"Segoe UI",Arial,sans-serif;-webkit-font-smoothing:antialiased;line-height:1.45}
main{max-width:480px;margin:0 auto;padding:28px 18px 40px}
.brand{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#07b3f7;font-weight:700}
h1{font-size:26px;margin:6px 0 2px}
.sub{color:#9aa5b1;margin:0 0 20px}
section{background:#11151c;border:1px solid #1e2530;border-radius:14px;padding:4px 16px;margin:0 0 14px}
.row{display:flex;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:1px solid #1e2530}
.row:last-child{border-bottom:0}
.label{color:#9aa5b1;flex:none}
.value{text-align:right;overflow-wrap:anywhere}
.total .label,.total .value{color:#f4f6f9;font-weight:700;font-size:18px}
.small{display:block;color:#9aa5b1;font-size:12px;font-weight:400}
h2{font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:#9aa5b1;margin:20px 2px 8px}
.notes{padding:14px 16px;white-space:pre-wrap;overflow-wrap:anywhere}
.btn{display:block;text-align:center;background:#028ce3;color:#fff;text-decoration:none;font-weight:700;padding:14px;border-radius:12px;margin:18px 0 0}
footer{color:#9aa5b1;font-size:13px;text-align:center;margin-top:24px}
footer a{color:#07b3f7}
`;

function shell(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head>
<body><main>
<div class="brand">${esc(BUSINESS)}</div>
${body}
</main></body>
</html>`;
}

// The page for one completed report (a job_reports row).
function page(r, { reviewLink } = {}) {
  const row = (label, value, cls = "") => (value ? `<div class="row ${cls}"><span class="label">${label}</span><span class="value">${value}</span></div>` : "");
  const name = firstName(r.customer);
  const upsells = (Array.isArray(r.upsells) ? r.upsells : []).filter((u) => u && u.name);
  const vehicle = [r.vehicle, r.vehicle_type].filter(Boolean).join(" · ");
  const times = r.detailing_started_at && r.completed_at ? `${clock(r.detailing_started_at)} – ${clock(r.completed_at)}` : r.completed_at ? `Finished ${clock(r.completed_at)}` : "";
  const notes = String(r.inspection_notes || "").trim();
  const safeReview = /^https:\/\//.test(reviewLink || "") ? reviewLink : "";
  return shell(
    `Your detail summary · ${BUSINESS}`,
    `<h1>${name ? `Thank you, ${esc(name)}!` : "Thank you!"}</h1>
<p class="sub">Here's a summary of your detail on ${esc(day(r.completed_at))}.</p>
<section>
${row("Vehicle", esc(vehicle))}
${row("Service", esc(r.updated_service || r.booked_service))}
${upsells.map((u) => row("Added", `${esc(u.name)}${u.price != null && Number(u.price) > 0 ? ` <span class="small">${esc(money(u.price))}</span>` : ""}`)).join("\n")}
${row("Detailer", esc(firstName(r.detailer_name)))}
${row("Time", esc(times))}
${row("Duration", r.worked_minutes ? esc(lasted(r.worked_minutes)) : "")}
${r.final_price != null ? row(`Total<span class="small">Not including tip</span>`, esc(money(r.final_price)), "total") : ""}
</section>
${notes ? `<h2>Notes from your detailer</h2>\n<section class="notes">${esc(notes)}</section>` : ""}
${safeReview ? `<a class="btn" href="${esc(safeReview)}" rel="noopener noreferrer">Leave us a review</a>` : ""}
<footer>Questions about your detail? Reply to our text or visit <a href="https://www.apdetailers.com">apdetailers.com</a>.</footer>`,
  );
}

const missing = () => shell(`Summary not found · ${BUSINESS}`, `<h1>Summary not found</h1><p class="sub">This link isn't valid. Please use the link from our text message, or reply to it and we'll help.</p>`);

// texter: fieldText's sender. baseUrl: the address clients open, with the
// token added on the end (FIELD_SUMMARY_URL, e.g. https://www.example.com/summary).
// That is the business's own website, which passes the request on to
// GET /field/summary/:token here, so clients never see the API's or the field
// app's address. Until it is set to an https address no client is texted a link.
module.exports = function fieldSummary({ pool, secret, texter, baseUrl = process.env.FIELD_SUMMARY_URL, reviewLink = process.env.FIELD_REVIEW_LINK, now = () => Date.now() }) {
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  const link = (id) => (base && secret ? `${base}/${tokenFor(secret, id)}` : null);

  async function show(req, res) {
    res.set({
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    const id = readToken(secret, req.params.token);
    let row = null;
    if (id != null) {
      try {
        const r = await pool.query(
          `SELECT customer, vehicle, vehicle_type, booked_service, updated_service, upsells, final_price, detailer_name,
                  detailing_started_at, completed_at, worked_minutes, inspection_notes
             FROM job_reports WHERE id = $1 AND status = 'completed'`,
          [id],
        );
        row = r.rows[0] || null;
      } catch (err) {
        console.error("Job summary lookup failed:", err.message);
        return res.status(503).type("html").send(shell(`Summary · ${BUSINESS}`, `<h1>One moment</h1><p class="sub">The summary can't be shown right now. Please try again shortly.</p>`));
      }
    }
    if (!row) return res.status(404).type("html").send(missing());
    if (now() - new Date(row.completed_at).getTime() > LINK_DAYS * 86400000) {
      return res.status(410).type("html").send(shell(`Summary no longer available · ${BUSINESS}`, `<h1>This link has expired</h1><p class="sub">Job summaries are available for ${LINK_DAYS} days. Reply to our text if you'd like the details again.</p>`));
    }
    res.type("html").send(page(row, { reviewLink }));
  }

  // Texts the client the link to their summary. Never throws:
  // -> { sent: true } or { sent: false, reason } (the reason is shown to the detailer).
  async function send({ id, phone, customer, completedAt }) {
    if (!texter || !texter.ready) return { sent: false, reason: "Texting isn't set up." };
    if (!/^https:\/\//.test(base) || !secret) return { sent: false, reason: "The summary page has no public address yet (FIELD_SUMMARY_URL)." };
    if (!phone) return { sent: false, reason: "The job has no phone number." };
    if (completedAt && now() - new Date(completedAt).getTime() > SEND_WINDOW_MS) return { sent: false, reason: "The job was finished more than a day ago." };
    const name = firstName(customer);
    const message = `Hi${name ? ` ${name}` : ""}, thank you for choosing ${BUSINESS}! Here's a summary of your detail: ${link(id)}`;
    try {
      await texter.send({ phone, message, name: customer || undefined });
      return { sent: true };
    } catch (err) {
      // fieldText's own errors (test mode, opted out, no valid number...) already read plainly.
      if (!err.code) console.error("Texting the job summary failed:", err.message);
      return { sent: false, reason: err.code ? err.message : "The text couldn't be sent." };
    }
  }

  return { show, send, link, token: (id) => tokenFor(secret, id), read: (t) => readToken(secret, t), page };
};
