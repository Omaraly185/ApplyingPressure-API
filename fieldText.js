// Sends a text message to a client from the business's LeadConnector number,
// so it lands in the same LeadConnector conversation as every other message
// (replies go to the LeadConnector inbox as usual).
//
// Settings (environment):
//   LEADCONNECTOR_TOKEN        Private Integration Token of the sub-account, with scopes
//                              conversations/message.write, contacts.readonly, contacts.write
//                              (+ conversations.readonly, conversations/message.readonly
//                              for the chat view)
//   LEADCONNECTOR_LOCATION_ID  the sub-account's id (needed to check for new replies)
//   LEADCONNECTOR_FROM_NUMBER  optional: which of the account's numbers to send from
//   LEADCONNECTOR_ONLY_TO      optional: comma-separated phone numbers. When set,
//                              texts go to these numbers ONLY and any other is
//                              refused (for testing without texting real clients)
//
// LeadConnector sends to a contact, not to a phone number: the client is looked
// up by phone and created as a contact if they aren't one yet. A client who has
// opted out of texts (replied STOP) is never texted.
const BASE = "https://services.leadconnectorhq.com";
const MAX_CHARS = 600;
const MAX_PICTURES = 3; // per text
const MAX_PICTURE_BYTES = 3 * 1024 * 1024; // the app shrinks pictures well below this
// JPEG or PNG, judged by the file's first bytes (not by what the sender says it is).
const pictureType = (buf) =>
  buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? "image/jpeg"
    : buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? "image/png" : null;

// "(929) 555-0100", "1 929 555 0100" -> "+19295550100"; anything else -> null
const e164 = (phone) => {
  const d = String(phone || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return /^[2-9]\d{9}$/.test(d) ? `+1${d}` : null;
};

// The calendar day in New York that a moment falls on: "2026-03-07".
const nyDay = (when) => {
  const d = new Date(when);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
};
// Text messages (no emails or activity notes)...
const isText = (m) => /SMS/i.test(String(m.messageType || "")) || m.type === 2;
// ...and calls from the client that nobody picked up. LeadConnector records a
// call's outcome as its status: "completed" was answered; "no-answer",
// "voicemail", "busy", "canceled" and "failed" were not.
const MISSED = ["no-answer", "voicemail", "busy", "canceled", "failed", "missed"];
const isMissed = (status) => MISSED.includes(String(status || "").toLowerCase());
const isMissedCall = (m) => (/CALL/i.test(String(m.messageType || "")) || m.type === 1) && m.direction === "inbound" && isMissed(m.status || (m.meta && m.meta.call && m.meta.call.status));
const missedLabel = (status) => (String(status || "").toLowerCase() === "voicemail" ? "Missed call · left a voicemail" : "Missed call");

class TextError extends Error {
  constructor(message, status = 502, code = "failed") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function create({
  token = process.env.LEADCONNECTOR_TOKEN,
  fromNumber = process.env.LEADCONNECTOR_FROM_NUMBER,
  onlyTo = process.env.LEADCONNECTOR_ONLY_TO,
  locationId = process.env.LEADCONNECTOR_LOCATION_ID,
  fetchImpl = fetch,
  now = () => Date.now(),
} = {}) {
  const allowed = String(onlyTo || "").split(",").map(e164).filter(Boolean);
  const from = e164(fromNumber);
  const ready = Boolean(token);

  // body: a plain object is sent as JSON; a FormData (a picture upload) as it is.
  async function api(method, path, body) {
    const form = typeof FormData !== "undefined" && body instanceof FormData;
    let res;
    try {
      res = await fetchImpl(BASE + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, Version: "v4", Accept: "application/json", ...(body && !form ? { "Content-Type": "application/json" } : {}) },
        body: body ? (form ? body : JSON.stringify(body)) : undefined,
        signal: AbortSignal.timeout(form ? 30000 : 12000),
      });
    } catch (err) {
      throw new TextError("The texting service didn't answer. Try again in a moment.");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const said = String((data && (data.message || (data.error && data.error.message))) || "").slice(0, 200);
      if (res.status === 401 && /scope/i.test(said)) throw new TextError("The LeadConnector key is missing a permission for this.", 502, "scope");
      if (res.status === 401 || res.status === 403) throw new TextError("Texting isn't authorized. The LeadConnector key may be wrong or missing a permission.", 502, "auth");
      if (res.status === 429) throw new TextError("Too many texts in a short time. Try again in a minute.", 429, "rate");
      throw new TextError(`The text was not sent${said ? `: ${said}` : "."}`, 502, "refused");
    }
    return data;
  }

  const optedOut = (c) => {
    const sms = c && c.dndSettings && (c.dndSettings.SMS || c.dndSettings.sms);
    return Boolean(c && (c.dnd === true || (sms && ["active", "permanent"].includes(String(sms.status).toLowerCase()))));
  };

  // The checks every outgoing text or picture passes first, and the client's
  // LeadConnector contact (created if they aren't one yet). -> { to, contact }
  async function recipient(phone, name) {
    if (!ready) throw new TextError("Texting isn't set up yet.", 503, "not_set_up");
    const to = e164(phone);
    if (!to) throw new TextError("This client has no valid mobile number on file.", 400, "no_phone");
    if (allowed.length && !allowed.includes(to)) throw new TextError("Texting is in test mode: messages only go to the test number, so this client was not texted.", 403, "test_mode");
    const found = await api("GET", `/contacts/lookup?phone=${encodeURIComponent(to)}`);
    let contact = (found.contacts || [])[0];
    if (!contact) {
      const first = String(name || "").trim().split(/\s+/)[0];
      const made = await api("POST", "/contacts/upsert", { phone: to, ...(first ? { firstName: first } : {}) });
      contact = made.contact;
    }
    if (!contact || !contact.id) throw new TextError("Couldn't find or create this client in LeadConnector.");
    if (optedOut(contact)) throw new TextError("This client has opted out of text messages, so it was not sent.", 409, "opted_out");
    return { to, contact };
  }

  // A picture to go with a text: handed to LeadConnector, which gives back the
  // address the text then carries. Only addresses made here, for that client,
  // in the last 15 minutes can be attached to a text (see send).
  const pictures = new Map(); // address -> { to, until }
  // -> { url } ; throws TextError
  async function addPicture({ phone, name, bytes }) {
    const mime = Buffer.isBuffer(bytes) ? pictureType(bytes) : null;
    if (!mime) throw new TextError("Send the picture as a JPEG or PNG image.", 415, "not_a_picture");
    if (bytes.length > MAX_PICTURE_BYTES) throw new TextError("That picture is too large to text.", 413, "too_large");
    const { to, contact } = await recipient(phone, name);
    const form = new FormData();
    form.append("contactId", contact.id);
    form.append("fileAttachment", new Blob([bytes], { type: mime }), `photo-${now()}.${mime === "image/png" ? "png" : "jpg"}`);
    const up = await api("POST", "/conversations/messages/upload", form);
    const url = Object.values(up.uploadedFiles || {}).find((u) => /^https:\/\//i.test(String(u)));
    if (!url) throw new TextError("The picture couldn't be uploaded.");
    for (const [k, v] of pictures) if (v.until < now()) pictures.delete(k);
    pictures.set(url, { to, until: now() + 15 * 60000 });
    return { url };
  }

  // -> { messageId, conversationId, to } ; throws TextError
  async function send({ phone, message, name, attachments }) {
    if (!ready) throw new TextError("Texting isn't set up yet.", 503, "not_set_up");
    const text = String(message || "").trim();
    const pics = Array.isArray(attachments) ? attachments.map(String) : [];
    if (!text && !pics.length) throw new TextError("Write a message first.", 400, "empty");
    if (text.length > MAX_CHARS) throw new TextError(`Keep the message under ${MAX_CHARS} characters.`, 400, "too_long");
    if (pics.length > MAX_PICTURES) throw new TextError(`Send at most ${MAX_PICTURES} pictures in one text.`, 400, "too_many");
    const { to, contact } = await recipient(phone, name);
    for (const u of pics) {
      const p = pictures.get(u);
      if (!p || p.to !== to || p.until < now()) throw new TextError("A picture needs to be added again before sending.", 400, "picture_expired");
    }
    const sent = await api("POST", "/conversations/messages", { type: "SMS", contactId: contact.id, ...(text ? { message: text } : {}), ...(pics.length ? { attachments: pics } : {}), ...(from ? { fromNumber: from } : {}) });
    for (const u of pics) pictures.delete(u);
    return { messageId: sent.messageId || null, conversationId: sent.conversationId || null, to };
  }

  // A picture we sent is recorded as a LeadConnector file link
  // (services.leadconnectorhq.com/files/d/<id>) that answers with a description
  // of the file, including the address of the picture itself. The app needs
  // that address to show the picture, so the link is followed here. Remembered
  // for 10 minutes; if it can't be followed the link is passed on unchanged.
  const files = new Map(); // link -> { url, until }
  async function direct(link) {
    const u = String(link || "");
    if (!/^https:\/\/services\.leadconnectorhq\.com\/files\/d\/[\w-]+$/i.test(u)) return u;
    const have = files.get(u);
    if (have && have.until > now()) return have.url;
    let url = u;
    try {
      const info = await api("GET", u.slice(BASE.length));
      if (/^https:\/\//i.test(String(info.url || "")) && /^image\//i.test(String(info.content_type || ""))) url = info.url;
    } catch (err) {
      // can't be read right now: the app shows it as a link
    }
    if (files.size > 500) files.clear();
    files.set(u, { url, until: now() + 10 * 60000 });
    return url;
  }

  // The texts exchanged with a client on one day (New York time), and any calls
  // from them that went unanswered that day, oldest first,
  // for the chat view in the field app. Only that day is ever returned: older
  // history stays in LeadConnector. Needs the scopes conversations.readonly and
  // conversations/message.readonly.
  // -> { day, messages: [{ id, kind: "text" | "missed_call", body, mine, at, status, attachments }] }
  async function thread({ phone, day }) {
    if (!ready) throw new TextError("Texting isn't set up yet.", 503, "not_set_up");
    const to = e164(phone);
    if (!to) throw new TextError("This client has no valid mobile number on file.", 400, "no_phone");
    const wanted = /^\d{4}-\d{2}-\d{2}$/.test(String(day || "")) ? day : nyDay(Date.now());
    const contact = ((await api("GET", `/contacts/lookup?phone=${encodeURIComponent(to)}`)).contacts || [])[0];
    if (!contact) return { day: wanted, messages: [] };
    const conv = ((await api("GET", `/conversations/search?contactId=${encodeURIComponent(contact.id)}`)).conversations || [])[0];
    if (!conv) return { day: wanted, messages: [] };
    const kept = [];
    let before = "";
    for (let page = 0; page < 4; page++) {
      const got = (await api("GET", `/conversations/${encodeURIComponent(conv.id)}/messages?limit=100&type=TYPE_SMS,TYPE_CALL${before ? `&lastMessageId=${encodeURIComponent(before)}` : ""}`)).messages || {};
      const list = Array.isArray(got) ? got : got.messages || [];
      for (const m of list) if ((isText(m) || isMissedCall(m)) && nyDay(m.dateAdded) === wanted) kept.push(m);
      // Keep going back only while the page is full and hasn't yet reached a day before the one wanted.
      const reachedEarlier = list.some((m) => nyDay(m.dateAdded) < wanted);
      if (!list.length || !got.nextPage || !got.lastMessageId || reachedEarlier) break;
      before = got.lastMessageId;
    }
    const seen = new Set();
    const day_ = kept.filter((m) => m.id && !seen.has(m.id) && seen.add(m.id)).sort((a, b) => Date.parse(a.dateAdded) - Date.parse(b.dateAdded));
    for (const m of day_) m.attachments = await Promise.all((Array.isArray(m.attachments) ? m.attachments : []).slice(0, 6).map(direct));
    const messages = day_
      .map((m) => ({
        id: m.id,
        kind: isText(m) ? "text" : "missed_call",
        body: isText(m) ? String(m.body || "").slice(0, 2000) : missedLabel(m.status),
        mine: m.direction !== "inbound", // sent by the business
        at: m.dateAdded,
        status: m.status || "",
        attachments: (Array.isArray(m.attachments) ? m.attachments : []).filter((u) => /^https:\/\//i.test(String(u))).slice(0, 6),
      }));
    return { day: wanted, messages };
  }

  // Which of these clients' last contact today is a text they sent us, or a
  // call from them that nobody picked up, and that hasn't been answered yet. One LeadConnector call covers every client: the
  // account's most recently active conversations, remembered for 20 seconds so
  // several phones checking at once share it. Needs LEADCONNECTOR_LOCATION_ID.
  // -> [{ phone: "9295550100", at: <ms>, kind: "text" | "missed_call", preview }]
  let recent = { at: 0, list: [] };
  async function replies(phones) {
    if (!ready || !locationId) throw new TextError("Texting isn't set up yet.", 503, "not_set_up");
    const wanted = new Set((phones || []).map(e164).filter(Boolean));
    if (!wanted.size) return [];
    if (now() - recent.at > 20000) {
      const got = await api("GET", `/conversations/search?locationId=${encodeURIComponent(locationId)}&sortBy=last_message_date&sort=desc&limit=50`);
      recent = { at: now(), list: got.conversations || [] };
    }
    const today = nyDay(now());
    const out = [];
    for (const c of recent.list) {
      const phone = e164(c.phone);
      const at = /^\d+$/.test(String(c.lastMessageDate)) ? Number(c.lastMessageDate) : Date.parse(c.lastMessageDate);
      if (!phone || !wanted.has(phone) || !Number.isFinite(at)) continue;
      if (c.lastMessageDirection !== "inbound" || nyDay(at) !== today) continue;
      const text = /SMS/i.test(String(c.lastMessageType || ""));
      const call = /CALL/i.test(String(c.lastMessageType || "")) && isMissed(c.lastCallStatus);
      if (!text && !call) continue; // an answered call, an email...
      if (out.some((o) => o.phone === phone.slice(2))) continue;
      out.push({ phone: phone.slice(2), at, kind: text ? "text" : "missed_call", preview: text ? String(c.lastMessageBody || "").replace(/\s+/g, " ").trim().slice(0, 160) : missedLabel(c.lastCallStatus) });
    }
    return out;
  }

  return { ready, canCheckReplies: Boolean(ready && locationId), testMode: allowed.length > 0, send, addPicture, thread, replies };
}

module.exports = { create, e164, nyDay, TextError, MAX_CHARS, MAX_PICTURES, MAX_PICTURE_BYTES };
