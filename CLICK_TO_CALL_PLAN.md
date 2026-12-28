# Click-to-call from the field app: build plan

Status: **not built.** This is a plan written on 2026-12-26 so the work can be
picked up later. Nothing in the API or the field app implements it yet.

To build it, give an agent this file and say: "Build click-to-call as described
in CLICK_TO_CALL_PLAN.md." Do the owner's setup in section 4 first; the agent
cannot do those steps.

## 1. Goal

A detailer taps Call on a job in the field app and is connected to the client
by phone, without the detailer's personal number being shown to the client.
The client should see the business's LeadConnector number.

A related goal, decided separately (section 8): the detailer should not see
the client's number either.

## 2. Decisions already made

- **Use a LeadConnector workflow, not a second calling service.** Everything
  stays in the LeadConnector account.
- **Detailers do not get LeadConnector access.** Each detailer is created as a
  LeadConnector user the owner controls: an email address the owner owns, a
  password never shared, the detailer's mobile as the user's phone. The user
  record exists only so the workflow has a phone to ring.
- **Same access rule as texting.** A client can be called only once the
  detailer has started heading to the job, and for the rest of the day the job
  is completed. See `startedPhones()` in `field.js`.
- **Test mode applies.** While `LEADCONNECTOR_ONLY_TO` is set, only those
  numbers can be called.

## 3. How it works

LeadConnector's API has no endpoint that places a call. The only call endpoint
(`POST /conversations/messages/outbound`) records a call that already
happened. A workflow can place one:

1. The detailer taps Call. The app asks the API to call the client on that job.
2. The API finds the client's LeadConnector contact, assigns it to the
   detailer's LeadConnector user, and adds the contact to the call workflow.
3. The workflow's **Call** action rings the assigned user (the detailer's
   mobile) and plays a short whisper message.
4. The detailer presses a key. LeadConnector dials the client and bridges the
   two calls.
5. The API puts the contact's previous assigned user back.

The Call action rings **the user assigned to the contact, or the Company Phone
when nobody is assigned**. It has no documented option to ring an arbitrary
number, which is why each detailer needs a LeadConnector user record.

## 4. Owner's setup in LeadConnector (before any code)

Menu names are from LeadConnector's help articles and may differ slightly.

1. **Create a user per detailer.** Settings → My Staff → add user.
   - Email: an address the owner controls (password resets go there).
   - Phone: the detailer's mobile.
   - Role: User, permissions at the minimum, "only assigned data" on.
   - Turn off that user's email, text and app notifications.
2. **Create the workflow.** Automation → Workflows → Create Workflow → Start
   from Scratch. Name it "Field app: call client". No trigger.
3. **Add one action: Call** (not "Manual Call", which only creates a task).
   - Call Whisper: e.g. "Connecting you to {{contact.first_name}}".
   - Call Timeout: about 30 seconds.
   - Connect Call After Keypress: on.
   - Disable Voicemail Detect: off.
4. **Workflow Settings → Allow re-entry: on.** Without it a client can be
   called only once, ever.
5. **Publish** the workflow and copy its ID from the page address.
6. **Check incoming-call routing** on the business number. If incoming calls
   ring the contact's assigned user, a client calling back could ring a
   detailer's mobile directly. Route incoming calls to a fixed number instead.
7. **Run the manual test** (section 5) and write the answers into section 9.

## 5. Manual test to run before building

Assign the owner's own test contact to one of the new detailer users, then add
that contact to the workflow from the contact page. Record:

- Does the detailer's phone ring? If not, stop: the Call action is not working
  on this account and no app work will fix it.
- What number does the detailer's phone show?
- What number does the client's phone show? It must be the business number,
  or this approach does not meet the goal.
- What does the call cost on the billing page (both legs)?
- Does the Call action's settings screen have any field that accepts a phone
  number or custom value for who to ring? If it does, detailer user records
  may not be needed and this plan can be simplified.

## 6. What to build in the API (`ApplyingPressure-API`)

Read `FIELD_APP.md` ("Texting a client") and `fieldText.js` first; calling
follows the same shape and reuses its helpers.

**Settings (environment, documented in `FIELD_APP.md`):**

| Variable | What it is |
|---|---|
| `LEADCONNECTOR_CALL_WORKFLOW_ID` | ID of the published call workflow |
| `FIELD_CALL_USERS` | which LeadConnector user each field account rings, as `email=userId` pairs separated by commas |

**In `fieldText.js`:** add `call({ phone, name, userId })`.

- Reuse `recipient()` for the checks it already does: texting set up, valid
  number, test mode, contact found or created, opted out.
- Read the contact's current `assignedTo` and remember it.
- `PUT /contacts/{contactId}` with `assignedTo: userId`.
- `POST /contacts/{contactId}/workflows/{workflowId}` (note the plural
  "workflows"). Scope `contacts.write`, header `Version: v4`.
- Restore the previous `assignedTo` once the call has had time to start. Do
  not restore immediately: the workflow reads the assignment when it runs.
  Verify the safe delay in testing; start with 60 seconds.
- Throw `TextError` with clear codes, as `send()` does.

**In `field.js`:** add `POST /field/calls { phone, customer, jobKey }`
(signed in).

- Refuse with 403 `not_started` unless `startedPhones()` has the phone.
- Refuse with 503 when the workflow ID is missing, and with a clear message
  when the signed-in account has no entry in `FIELD_CALL_USERS`.
- Limit to a few calls per client per detailer per 10 minutes, so a repeated
  tap cannot ring the client over and over.
- Log who called which job, without the phone number.
- Add `calls: true` to `GET /field/texts` when calling is set up, so the app
  knows whether to offer it.

**Fallback if the API refuses to add a contact to a workflow** (the docs
mention limited availability, error `WORKFLOW_API_NOT_ENABLED_FOR_LOCATION`):
give the workflow a "Contact Tag added" trigger for a tag such as
`field-call`, end the workflow with a "Remove tag" action, and have the API
add that tag with `POST /contacts/{contactId}/tags` instead.

## 7. What to build in the field app (`applyingpressurefield`)

- **`src/api.js`:** `callClient(token, { phone, customer, jobKey })`.
- **`src/pages/JobDetails.jsx`:** the Call button currently is a `tel:` link
  to the client's number. When calling is set up and the job is started,
  replace it with a button that calls `callClient` and shows "Your phone will
  ring in a few seconds. Answer and press any key to reach the client." Show
  the server's message on failure. Before the job is started, show the same
  kind of hint the text button has.
- **Texting sheet (`src/pages/TextClient.jsx`):** add the same Call button
  next to a missed-call line, so a detailer can call back from the
  conversation.
- **Demo account** (no token): pretend to call, nothing is sent.
- **Profile tab:** show the detailer's number as read-only if the API can read
  it from the LeadConnector user; otherwise leave it out. The number is edited
  in LeadConnector.

## 8. Hiding the client's number from detailers (separate, optional)

Click-to-call alone does not hide the client's number: the app shows it on
Job Details and holds it in memory for texting. If the owner wants it hidden:

- `/field/jobs` and `/field/history` send only a masked number
  ("(•••) •••-9661") and no full number.
- Texting, the conversation, reply checks and calling go by job: the app sends
  the job key and the API looks up the number (from the booking or the
  calendar event, the same way `toJob` builds a job).
- History's phone search matches on the server, or on the last four digits.
- Strip phone numbers out of the "Original calendar note" text.

This touches every texting route and the app's reply-watching code, so do it
as its own piece of work with its own checks.

## 9. Open questions (fill in from the manual test)

- Number shown to the client: _unknown_
- Number shown to the detailer: _unknown_
- Cost per call: _unknown_
- Does the Call action accept a custom number to ring: _unknown_
- Does the API allow adding a contact to a workflow on this account: _unknown_
- Safe delay before restoring the contact's assigned user: _unknown_
- Does the account's plan charge per user: _unknown_

## 10. Rules for whoever builds this

- Keep `LEADCONNECTOR_ONLY_TO` set while testing. Never place a test call to a
  real client. The owner's test number is the value of that setting.
- Do not print client names, numbers or message text while testing; print
  counts, statuses and field names.
- Do not commit or deploy unless the owner asks.
- The API's `.env` holds the LeadConnector key and cannot be read by the
  agent; load it with `node --env-file=.env`.

## 11. How to check it

- **Logic:** tests against a pretend LeadConnector (inject `fetchImpl` into
  `fieldText.create`, as the texting checks do): the contact is assigned, the
  workflow is started, the assignment is restored; test mode, opt-out and a
  missing workflow ID each refuse before any request is made.
- **Access rule:** a job not started, a cancelled trip and a job completed
  days ago all answer 403 `not_started`.
- **App:** in a browser against a stand-in API, the Call button is hidden
  before the job is started, shows the "your phone will ring" message after a
  tap, and shows the server's reason on failure.
- **For real:** one call to the owner's test number with test mode on. Confirm
  the detailer's phone rings, the client's phone shows the business number,
  and the contact's assigned user is back to what it was afterwards.

## 12. Alternatives considered

- **One shared phone.** Leave contacts unassigned and set the Company Phone.
  No user records needed, but every call rings one phone.
- **Twilio bridge.** Rings any number, so the detailer's number could live in
  the field app's Profile, and a verified caller ID can show the business
  number. Rejected for now: a second account and bill, calls are not logged in
  LeadConnector, and carriers may trust such calls less.
- **LeadConnector mobile app.** Detailers call from its dialer. Rejected:
  detailers would need real LeadConnector access.
- **Swapping the Company Phone per call.** Rejected: two detailers calling at
  once would cross wires, and it rewrites a business-wide setting per call.

## 13. Sources

- LeadConnector API docs (v4): https://marketplace.gohighlevel.com/docs/
  (send a message, add an external outbound call, add contact to workflow,
  contact tags, list active numbers).
- Help article "Workflow Action - Call":
  https://help.gohighlevel.com/support/solutions/articles/155000003274-workflow-action-call
- Help article on the Inbound Webhook trigger (a paid trigger, not used here):
  https://help.gohighlevel.com/support/solutions/articles/48001237383-how-to-use-the-inbound-webhook-workflow-premium-trigger
