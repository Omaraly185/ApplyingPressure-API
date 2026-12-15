# Reminder and review-request messages (email + text)

Written for: the site owner/developer. Companion to `DEPOSITS.md`.

Status: **code written, not deployed, not tested against real Twilio, Brevo or
the real database.** The logic (who gets messaged, consent, retries) is covered
by offline tests only.

## What it does

A scheduled job (`reminders.js`) runs every 15 minutes inside the API process:

| message         | when                                              | who                          |
| --------------- | ------------------------------------------------- | ---------------------------- |
| Reminder        | booking starts within 24h                         | email, plus text if opted in |
| Review request  | 1 to 3 days after the appointment                 | email, plus text if opted in |

Rules built in:

- Only website bookings are messaged. Rows imported from the legacy
  spreadsheet are excluded (their `created_at` is after their `date_time`), and
  they have no email or text consent anyway.
- The reminder is skipped for bookings made less than 24h ahead (the customer
  was just told the time).
- Only `confirmed` and `deposit_paid` bookings are messaged. Unpaid
  (`pending_deposit`) and `expired` ones are not.
- Each message is sent once (`reminder_sent_at`, `review_request_sent_at`). If
  every channel fails, the stamp is cleared and the next run retries.
- Texts go only to customers who ticked the unchecked "Text me..." box on the
  booking form (`sms_consent`). Customers with no email and no consent are
  skipped.
- Phone numbers must be US numbers; others are skipped for text.

## Turning it on

Nothing is sent unless `REMINDERS_ENABLED=true`.

| env var                         | notes                                                       |
| ------------------------------- | ----------------------------------------------------------- |
| `REMINDERS_ENABLED`             | `true` to run the job                                       |
| `REVIEW_URL`                    | Your Google review link. Review requests are skipped if unset |
| `TWILIO_ACCOUNT_SID`            | Text messages are skipped unless these three are all set    |
| `TWILIO_AUTH_TOKEN`             |                                                             |
| `TWILIO_FROM`                   | Your Twilio number, e.g. `+1XXXXXXXXXX`                     |
| `TWILIO_MESSAGING_SERVICE_SID`  | Optional, instead of `TWILIO_FROM`                          |

Run `npm run migrate` first (adds `sms_consent`, `reminder_sent_at`,
`review_request_sent_at`). Emails alone work without any Twilio setup.

Your review link: in Google Business Profile, use "Get more reviews" / "Share
review form" to copy it.

## Text messages: things to do before they actually deliver

- **Register for US business texting.** Carriers block unregistered business
  texts. For a normal local number that means registering your brand and
  campaign with Twilio (A2P 10DLC), which takes days to a couple of weeks. A
  toll-free number needs its own verification instead. Do this early.
- **Costs.** About a cent or two per text plus Twilio's registration fees and
  the monthly number fee. Check Twilio's current pricing.
- **Opt-out.** Twilio handles STOP replies automatically on its numbers, and
  every text says "Reply STOP to opt out". Replies are not read by anyone, so
  the texts tell people to call instead.
- **Consent wording** is on the booking form under the phone field. If you
  change the wording, keep: what they'll get, "message and data rates may
  apply", how to opt out, and that consent is not required to book.

## Testing

1. Set `REMINDERS_ENABLED=true` on a test setup with your own phone and email.
2. Book an appointment more than 24h out with the box ticked, then in the
   database set that booking's `date_time` to about 12 hours from now. Within
   15 minutes you should get the reminder by email and text.
3. Set `date_time` to about 30 hours ago and check you get the review request.
4. Book again without ticking the box: you should get email only.

## Known limits

- The job lives inside the API process. If you run more than one instance it
  is still safe (rows are claimed atomically), but if the API is down at the
  time, messages go out late rather than being lost.
- The 24h reminder window is approximate (15 minute granularity).
- No way yet for a customer to reschedule from the message.
