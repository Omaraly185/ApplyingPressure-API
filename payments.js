// Stripe deposit handling.
//
// Env vars:
//   STRIPE_SECRET_KEY      required to enable deposits (if unset, bookings work as before, no deposit)
//   STRIPE_WEBHOOK_SECRET  required for the webhook to verify Stripe's signature
//   SITE_URL               where Stripe sends the customer back (default https://www.apdetailers.com)
//   DEPOSIT_PERCENT        % of the booking's minimum price (default 20)
//   DEPOSIT_MIN            floor in dollars (default 25)
const express = require("express");
const Stripe = require("stripe");
const pool = require("./db");

const SITE_URL = process.env.SITE_URL || "https://www.apdetailers.com";
const DEPOSIT_PERCENT = Number(process.env.DEPOSIT_PERCENT || 20);
const DEPOSIT_MIN = Number(process.env.DEPOSIT_MIN || 25);
// Stripe requires Checkout sessions to live at least 30 minutes. Unpaid slots
// are released when the session expires.
const SESSION_MINUTES = 60;

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

const depositsEnabled = () => Boolean(stripe);

// minTotal is the low end of the quoted price in dollars (sent by the client).
function depositAmountCents(minTotal) {
  const base = Number(minTotal);
  const pct = Number.isFinite(base) && base > 0 ? (base * DEPOSIT_PERCENT) / 100 : 0;
  return Math.round(Math.max(pct, DEPOSIT_MIN) * 100);
}

async function createDepositSession({ bookingId, name, email, amountCents, service }) {
  return stripe.checkout.sessions.create({
    mode: "payment",
    customer_email: email || undefined,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: amountCents,
          product_data: {
            name: "Booking deposit - Applying Pressure Mobile Detailing",
            description: `${service || "Detail appointment"}. Credited toward your final bill. Non-refundable.`,
          },
        },
      },
    ],
    metadata: { bookingId: String(bookingId) },
    expires_at: Math.floor(Date.now() / 1000) + SESSION_MINUTES * 60,
    success_url: `${SITE_URL}/Book_Now?deposit=success`,
    cancel_url: `${SITE_URL}/Book_Now?deposit=cancelled`,
  });
}

// Router for the Stripe webhook. Must be mounted BEFORE express.json() because
// signature verification needs the raw request body.
function webhookRouter({ sendMail, deleteCalendarEvent }) {
  const router = express.Router();

  router.post("/stripe-webhook", express.raw({ type: "application/json" }), async (req, res) => {
    if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
      return res.status(503).send("Stripe webhook not configured");
    }

    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        req.headers["stripe-signature"],
        process.env.STRIPE_WEBHOOK_SECRET,
      );
    } catch (err) {
      console.error("Stripe webhook signature check failed:", err.message);
      return res.status(400).send("Invalid signature");
    }

    try {
      const session = event.data.object;
      const bookingId = session.metadata && session.metadata.bookingId;

      if (event.type === "checkout.session.completed" && bookingId) {
        // Idempotent: only transitions a pending booking.
        const { rows } = await pool.query(
          `UPDATE bookings
              SET status = 'deposit_paid', deposit_paid_at = now()
            WHERE id = $1 AND status = 'pending_deposit'
        RETURNING name, phone, service, date_time, deposit_amount`,
          [bookingId],
        );
        if (rows[0]) {
          const b = rows[0];
          await sendMail({
            to: "applyingpressureaq@gmail.com",
            subject: `Deposit paid: ${b.name}`,
            text: `${b.name} (${b.phone}) paid a $${b.deposit_amount} deposit.\nService: ${b.service}\nWhen: ${b.date_time}`,
          });
        }
      } else if (event.type === "checkout.session.expired" && bookingId) {
        // Customer never paid: release the slot.
        const { rows } = await pool.query(
          `UPDATE bookings SET status = 'expired'
            WHERE id = $1 AND status = 'pending_deposit'
        RETURNING name, phone, service, date_time, google_event_id`,
          [bookingId],
        );
        if (rows[0]) {
          const b = rows[0];
          if (b.google_event_id) {
            await deleteCalendarEvent(b.google_event_id).catch((e) =>
              console.error("Failed to delete calendar event for expired booking:", e),
            );
          }
          await sendMail({
            to: "applyingpressureaq@gmail.com",
            subject: `Booking released (deposit not paid): ${b.name}`,
            text: `${b.name} (${b.phone}) did not pay the deposit in time, so the slot was released.\nService: ${b.service}\nWhen was: ${b.date_time}`,
          });
        }
      }
      res.json({ received: true });
    } catch (err) {
      console.error("Stripe webhook handler error:", err);
      // 500 makes Stripe retry.
      res.status(500).send("Webhook handler failed");
    }
  });

  return router;
}

module.exports = { depositsEnabled, depositAmountCents, createDepositSession, webhookRouter };
