# Booking deposits (Stripe)

Customers pay a deposit to hold their appointment slot. The deposit is credited
toward the final bill and is non-refundable. Money goes to Stripe, which pays
it out to the bank account linked in the Stripe dashboard.

Status as of writing: **code is written but not yet deployed or tested end to
end.** See [Checklist](#checklist) for what is left.

## How it works

1. Customer submits the booking form (`src/Pages/Monthly/MonthlySub.js` in the
   site repo). The form posts to `/api/events`, which proxies to this API's
   `POST /events`.
2. `POST /events` creates the Google Calendar event and inserts the booking
   with `status = 'pending_deposit'`, then creates a Stripe Checkout session.
3. The API returns `checkoutUrl`. The site redirects the browser to it. The same
   URL is in the customer's confirmation email as a backup (plain text, sent
   through Brevo).
4. Stripe calls `POST /stripe-webhook`:
   - `checkout.session.completed` -> booking becomes `deposit_paid`, owner gets
     a "Deposit paid" email.
   - `checkout.session.expired` (unpaid after 1 hour) -> booking becomes
     `expired`, the calendar event is deleted so the slot is free, owner gets
     a "Booking released" email.
5. Stripe sends the customer back to `/Book_Now?deposit=success` or
   `?deposit=cancelled`, and the page shows a message.

If Stripe is not configured (`STRIPE_SECRET_KEY` unset), bookings work exactly
as before: status `confirmed`, no deposit, no redirect.

If creating the Stripe session fails, the booking still stands as `confirmed`
and the owner email says to collect the deposit manually.

### Booking statuses

| status            | meaning                                              |
| ----------------- | ---------------------------------------------------- |
| `confirmed`       | No deposit required (or Stripe was off / failed)     |
| `pending_deposit` | Waiting for payment, slot held for up to 1 hour      |
| `deposit_paid`    | Paid                                                 |
| `expired`         | Not paid in time, slot released                      |

Rows that existed before deposits default to `confirmed`.

### Deposit amount

`max(DEPOSIT_PERCENT% of the quote's minimum price, DEPOSIT_MIN)`.
Defaults: 20% with a $25 floor. A sedan exterior + interior at $140 gives $28.

The minimum price (`quoteMin`) is calculated in the browser from
`carPricing.json` and sent to the API. The API does not recalculate it, so a
technical user could send a low number and pay the floor ($25). Accepted for
now; fixing it means moving the price table to the API.

## Where the code is

API repo (`ApplyingPressure-API`):

- `payments.js` - deposit math, Checkout session creation, webhook router
- `server.js` - webhook mounted before `express.json()` (Stripe needs the raw
  body); `/events` route creates the booking and the Checkout session
- `migrations/002_add_deposit_fields.sql` - new `bookings` columns: `email`,
  `status`, `deposit_amount`, `deposit_paid_at`, `stripe_session_id`,
  `google_event_id`
- `scripts/migrate.js` - now runs every `migrations/*.sql` file in order

Site repo (`ApplyingPressure`):

- `src/Pages/Monthly/MonthlySub.js` - sends `quoteMin` and `zipcode`,
  redirects to `checkoutUrl`, shows the return message, shows the deposit note
  under the form

## Environment variables (set on Railway)

| name                    | required | notes                                              |
| ----------------------- | -------- | -------------------------------------------------- |
| `STRIPE_SECRET_KEY`     | yes      | `sk_test_...` while testing, `sk_live_...` for live. Deposits are off if unset. |
| `STRIPE_WEBHOOK_SECRET` | yes      | `whsec_...`, from the webhook endpoint you create  |
| `SITE_URL`              | no       | Default `https://www.apdetailers.com`              |
| `DEPOSIT_PERCENT`       | no       | Default `20`                                       |
| `DEPOSIT_MIN`           | no       | Default `25` (dollars)                             |

Never commit keys or put them in the site repo. Test mode and live mode have
separate keys and separate webhooks.

## Setup

1. **Stripe account.** Finish activation (business details, identity
   verification) in the Stripe dashboard.
2. **Payouts.** In Stripe's payout settings, add your bank account and choose a
   schedule. Enter bank details only in Stripe's dashboard. New accounts
   usually wait about 1 to 2 weeks before the first payout. Test-mode payments
   never reach the bank.
3. **Migrate.** Run `npm run migrate` against the Railway database.
4. **API key.** Developers -> API keys -> copy the secret key, add it to
   Railway as `STRIPE_SECRET_KEY`.
5. **Webhook.** Developers -> Webhooks -> Add endpoint:
   - URL: `https://applyingpressure-api-production.up.railway.app/stripe-webhook`
   - Events: `checkout.session.completed`, `checkout.session.expired`
   - Copy the signing secret into Railway as `STRIPE_WEBHOOK_SECRET`.
6. **Deploy the API first, then the site.** The site now tells customers a
   deposit is collected, so it must not go out before the API can charge one.

## Testing (do this in test mode before going live)

1. Make a booking on the site. You should be redirected to Stripe.
2. Pay with test card `4242 4242 4242 4242`, any future expiry, any CVC.
3. Check: you land on `/Book_Now?deposit=success`, the booking row is
   `deposit_paid`, and you receive the "Deposit paid" email.
4. Make another booking and do not pay. Expire the session from the Stripe
   dashboard (or wait an hour). Check: row is `expired`, the calendar event is
   gone, and you receive the "Booking released" email.
5. Make a booking and close the Stripe tab. Check that the emailed link works.
6. Only then repeat setup steps 4 and 5 with live-mode keys and a live
   webhook.

What has already been tested (offline, with a stubbed database and a locally
signed event): deposit math, bad webhook signature rejected, a replayed event
is ignored, a paid booking is never released by a later expiry event, an
expired booking frees its calendar event.

What has **not** been tested: the full `/events` -> Stripe -> webhook flow with
the real database, Google Calendar, Brevo and Stripe together.

## Checklist

- [ ] Harden `/events`: a failed email currently makes the route return an
      error, so the browser shows "Failed to book" and skips the Stripe
      redirect even though the booking and link exist. Wrap the email sends so
      a mail failure does not block the response.
- [ ] Add the deposit policy to the terms page
      (`src/Pages/Privacy-Policy/terms-condtions.js`). Today only the form note
      and emails mention it.
- [ ] Commit both repos. The API repo has separate uncommitted changes in
      `server.js` (admin-key endpoints) that are unrelated to deposits.
- [ ] Run the migration on Railway.
- [ ] Stripe account activated, bank account linked.
- [ ] `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` set on Railway, webhook
      created.
- [ ] Deploy API, then site.
- [ ] Full end-to-end test in test mode (see Testing).
- [ ] Switch to live keys and a live webhook.
- [ ] If Railway installs with yarn, run `yarn install` once: `npm install`
      updated `package-lock.json` but not `yarn.lock`.

## Known limits

- No reminder is sent to customers who do not pay. The slot is released after
  an hour (Stripe's minimum session length is 30 minutes; set by
  `SESSION_MINUTES` in `payments.js`).
- The deposit amount is derived from a price the browser sends (see above).
- The percentage is not shown on the form, only "a deposit". If you change
  `DEPOSIT_PERCENT`, no site change is needed.
- Refunds are manual, from the Stripe dashboard.

## Why Stripe and not Chase QuickAccept

QuickAccept is used by hand (invoices and payment links created in Chase's app
or Business Online). No developer API was found that lets the site create a
payment and be told when it is paid, which the automatic slot-hold and release
depends on. Stripe pays out to a Chase account, so you can still receive the
money there. If you prefer QuickAccept, the deposit becomes a manual step: send
a payment link yourself and mark the booking paid by hand, and the Stripe code
should be switched off by leaving `STRIPE_SECRET_KEY` unset.
