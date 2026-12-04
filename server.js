// High Society DM Bot - live demo server. No packages needed: plain Node 18+.
// Settings come from Render "Environment" variables:
//   ANTHROPIC_API_KEY  (required)  your Claude API key
//   DEMO_PIN           (optional)  a code people must type to use the demo
//   DAILY_LIMIT        (optional)  max AI replies per day, default 400
//   MODEL              (optional)  default claude-sonnet-5-5
// Instagram (live DMs) - set all of these to switch the real Instagram bot on:
//   IG_ACCESS_TOKEN    system-user access token for @highsocietycebu (Meta app > Instagram API > Unified login > Generate token; never expires)
//   IG_APP_SECRET      the Instagram app secret (checks that webhooks really come from Meta)
//   IG_VERIFY_TOKEN    any word you choose; type the same word into the Meta webhook settings
//   IG_BOT_ON          "off" = the bot stops answering Instagram (staff handle everything)
//   QR_IMAGE_URL       link to the club's real InstaPay QR picture (optional; without it staff send the QR)
// ManyChat route (Instagram via ManyChat, no Meta App Review needed):
//   MANYCHAT_API_KEY   ManyChat > Settings > API > Generate API key
//   MANYCHAT_SECRET    optional extra check (header "x-hiso-secret"); without it each request is checked against ManyChat's own API
//   DATA_DIR           folder to save bookings in (point it at a Render Disk so they survive deploys)
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const K = require("./knowledge");

const API_KEY = process.env.ANTHROPIC_API_KEY || "";
const API_URL = process.env.ANTHROPIC_URL || "https://api.anthropic.com/v1/messages";
const MODEL = process.env.MODEL || "claude-sonnet-5-5";
const PIN = (process.env.DEMO_PIN || "").trim();
const DAILY_LIMIT = Number(process.env.DAILY_LIMIT) || 400;
const PORT = process.env.PORT || 3000;
const MAX_TURNS_PER_CHAT = 40;
const IG_TOKEN = (process.env.IG_ACCESS_TOKEN || "").trim();
const IG_SECRETS = (process.env.IG_APP_SECRET || "").split(",").map(x => x.trim()).filter(Boolean); // one or more app secrets, comma separated
const IG_VERIFY = (process.env.IG_VERIFY_TOKEN || "hiso-webhook-2026").trim(); // public word Meta echoes back when the webhook is set up; not a secret
const IG_LIVE = !!IG_TOKEN;
const IG_BOT_ON = (process.env.IG_BOT_ON || "on").toLowerCase() !== "off";
// BOT_ONLY: test mode. The bot only answers these ManyChat usernames / subscriber IDs (comma-separated).
// Everyone else is ignored and left for staff. Set BOT_ONLY=all to answer every guest.
const BOT_ONLY = (process.env.BOT_ONLY || "youngceoraoul,866514381").toLowerCase().split(",").map(x => x.trim().replace(/^@/, "")).filter(Boolean);
const botAllowed = (sub, username) => BOT_ONLY.includes("all") || BOT_ONLY.includes(String(sub)) || (username && BOT_ONLY.includes(String(username).toLowerCase().replace(/^@/, "")));
const QR_URL = (process.env.QR_IMAGE_URL || "").trim();
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "state.json");
const MC_KEY = (process.env.MANYCHAT_API_KEY || "").trim();
const MC_SECRET = (process.env.MANYCHAT_SECRET || "").trim();
const LIVE = IG_LIVE || !!MC_KEY;
const GRAPH = process.env.IG_GRAPH_URL || "https://graph.facebook.com/v26.0"; // Unified Login (system-user token) uses graph.facebook.com
const IG_ID = (process.env.IG_ACCOUNT_ID || "17841421414848332").trim(); // @highsocietycebu

/* ---------- dates in Cebu time ---------- */
const DN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function cebuNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return { today: new Date(Date.UTC(+p.year, +p.month - 1, +p.day)), hour: +p.hour, min: +p.minute, year: p.year };
}
const addD = (d, n) => new Date(d.getTime() + n * 864e5);
const iso = d => d.toISOString().slice(0, 10);
const fromIso = s => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ""); return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null; };
const nice = d => `${DN[d.getUTCDay()]} ${d.getUTCDate()} ${MN[d.getUTCMonth()]}`;
const isOpen = d => [0, 4, 5, 6].includes(d.getUTCDay());
const rate = (d, key) => K.PRICES[key][d.getUTCDay() === 4 ? 1 : 0];
const peso = n => "₱" + Number(n).toLocaleString("en-US");
function clock() { const { hour, min } = cebuNow(); return `${((hour + 11) % 12) + 1}:${String(min).padStart(2, "0")}${hour < 12 ? "AM" : "PM"}`; }
function respLine() { const { today, hour } = cebuNow(); return (hour >= 21 && isOpen(today)) || (hour < 4 && isOpen(addD(today, -1))) ? "as soon as we can" : "shortly"; }
function nextDow(w) { const { today } = cebuNow(); for (let i = 0; i < 8; i++) { const d = addD(today, i); if (d.getUTCDay() === w) return d; } }

/* ---------- demo state (in memory; resets when the server restarts) ---------- */
const ACTIVE = ["Pending", "Deposit sent", "Confirmed"];
let S;
function fresh() {
  const sat = nextDow(6), fri = nextDow(5);
  return {
    seq: 1000, hseq: 100, chatSeq: 0, chats: {},
    book: (process.env.IG_ACCESS_TOKEN || process.env.MANYCHAT_API_KEY) ? [] : [
      { id: "HS-0991", date: iso(sat), time: "10:30PM", table: "C", key: "Al Capone VVIP", pax: 14, name: "Mark R.", contact: "0917 xxx xxxx", gl: "", req: "", status: "Confirmed", by: "Joy", demo: 1 },
      { id: "HS-0992", date: iso(sat), time: "11:00PM", table: "A", key: "Pablo Escobar VIP", pax: 9, name: "Kaye L.", contact: "0998 xxx xxxx", gl: "DJ Kokas", req: "", status: "Deposit sent", by: "", demo: 1 },
      { id: "HS-0993", date: iso(sat), time: "10:00PM", table: "10+11", key: "Square pair", pax: 6, name: "Jho M.", contact: "0927 xxx xxxx", gl: "", req: "", status: "Pending", by: "", demo: 1 },
      { id: "HS-0994", date: iso(fri), time: "10:00PM", table: "13+14", key: "Square pair", pax: 7, name: "Ryan T.", contact: "0939 xxx xxxx", gl: "", req: "", status: "Confirmed", by: "Joy", demo: 1 },
    ],
    hand: [],
  };
}
S = fresh();
/* ---------- saving (so real bookings survive restarts) ---------- */
function load() {
  try { const j = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); if (j && j.book) { S = Object.assign(fresh(), j); for (const c of Object.values(S.chats)) c.busy = false; console.log("Loaded saved state:", S.book.length, "bookings"); } }
  catch (e) { if (e.code !== "ENOENT") console.error("Could not load state:", e.message); }
}
function prune() { // privacy policy: delete booking details 2 weeks after the booking date
  const cut = iso(addD(cebuNow().today, -14));
  S.book = S.book.filter(b => b.demo || b.date >= cut);
  const old = Date.now() - 14 * 864e5;
  for (const [id, c] of Object.entries(S.chats)) if (c.at < old) delete S.chats[id];
  S.hand = S.hand.filter(h => S.chats[h.chat]);
}
function save() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(DATA_FILE + ".tmp", JSON.stringify(S)); fs.renameSync(DATA_FILE + ".tmp", DATA_FILE); }
  catch (e) { console.error("Could not save state:", e.message); }
}
load(); prune();

setInterval(() => { prune(); save(); }, 10000);
process.on("SIGTERM", () => { save(); process.exit(0); });
const taken = (date, id) => S.book.some(b => b.date === date && b.table === id && ACTIVE.includes(b.status));
function getChat(id) {
  id = String(id || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
  if (!id) return null;
  if (!S.chats[id]) S.chats[id] = { id, name: "Guest " + (++S.chatSeq), msgs: [], api: [], bot: true, turns: 0, busy: false, at: Date.now() };
  return S.chats[id];
}
function push(chat, m) { chat.msgs.push(m); chat.at = Date.now(); }

/* ---------- the bot's tools ---------- */
function checkAvailability(_, { date, pax }) {
  const { today } = cebuNow();
  const d = fromIso(date); pax = Math.max(1, Math.round(+pax || 0));
  if (!d) return { error: "Date must be YYYY-MM-DD." };
  if (d < today) return { error: "That date has passed." };
  if (!isOpen(d)) return { open: false, date, day: DN[d.getUTCDay()], note: "Closed Monday to Wednesday. Open Thursday to Sunday." };
  const opts = Object.keys(K.PRICES).map(key => {
    const ts = K.TABLES.filter(t => t.key === key), free = ts.filter(t => !taken(date, t.id));
    const t = ts[0], r = rate(d, key), extra = Math.max(0, pax - t.inc);
    return { price_key: key, table_type: K.LABEL[key], seated: K.SEATED.includes(key), free_count: free.length, included_people: t.inc,
      max_people: t.max >= K.NO_LIMIT ? "no limit" : t.max, fits: pax <= t.max, rate: r, extra_people: extra, extra_fee: extra * K.EXTRA_FEE, total_before_service: r + extra * K.EXTRA_FEE };
  }).filter(o => o.fits && o.free_count > 0);
  const noExtra = opts.filter(o => o.seated && o.extra_people === 0).sort((a, b) => a.rate - b.rate)[0];
  const anySeated = opts.filter(o => o.seated).sort((a, b) => a.total_before_service - b.total_before_service)[0];
  const standing = opts.filter(o => !o.seated)[0];
  const sold = Object.keys(K.PRICES).filter(k => K.TABLES.filter(t => t.key === k).every(t => taken(date, t.id))).map(k => K.LABEL[k]);
  return { open: true, date, day: DN[d.getUTCDay()], rate_type: d.getUTCDay() === 4 ? "Thursday rate" : "weekend rate", pax,
    best_seated_fit: noExtra || anySeated || null,
    cheaper_seated_with_extras: anySeated && noExtra && anySeated.total_before_service < noExtra.rate ? anySeated : null,
    standing_option: standing || null, fully_booked_types: sold,
    note: "Rates are consumable, plus 10% service charge. Extra people are paid at the venue." };
}
function createBooking(chat, a) {
  const d = fromIso(a.date); if (!d || !isOpen(d)) return { error: "Not an open night." };
  const key = Object.keys(K.PRICES).find(k => k === a.price_key) || Object.keys(K.PRICES).find(k => K.LABEL[k] === a.price_key);
  if (!key) return { error: "Unknown price_key. Use one from check_availability." };
  const t = K.TABLES.find(t => t.key === key && !taken(a.date, t.id)); if (!t) return { error: "No free table of that type on that date." };
  const pax = Math.round(+a.pax || 0); if (pax < 1 || pax > t.max) return { error: "Number of people does not fit this table type." };
  const b = { id: "HS-" + (++S.seq), date: a.date, time: String(a.arrival_time || "").slice(0, 20), table: t.id, key, pax,
    name: String(a.guest_name || "").slice(0, 60), contact: String(a.contact || "").slice(0, 40), gl: String(a.guest_list || "").slice(0, 60),
    req: String(a.special_request || "").slice(0, 200), status: "Pending", by: "", chat: chat.id };
  S.book.push(b);
  const r = rate(d, key), extra = Math.max(0, pax - t.inc);
  return { booking_id: b.id, status: "Pending", table_type: K.LABEL[key], table_id: t.id, rate: r, deposit: r * K.DEPOSIT, extra_people: extra, extra_fee_paid_at_venue: extra * K.EXTRA_FEE };
}
function sendQR(chat, { booking_id }) {
  const b = S.book.find(x => x.id === booking_id); if (!b) return { error: "Unknown booking_id." };
  const amt = rate(fromIso(b.date), b.key) * K.DEPOSIT;
  if ((chat.ig || chat.mc) && !QR_URL) {
    logHandover(chat, { reason: "Send deposit QR", booking_id: b.id, summary: `Please send the InstaPay QR for ${b.id}: deposit ${peso(amt)} (${K.LABEL[b.key]} ${b.table}, ${nice(fromIso(b.date))}, ${b.pax} pax, ${b.name}).` });
    return { sent: false, deposit: amt, booking_id, tell_guest: "The team will send the deposit QR here in this chat. The guest pays by scanning it, then sends the screenshot here." };
  }
  b.status = "Deposit sent";
  push(chat, { k: "qr", amt, id: b.id });
  if (chat.ig || chat.mc) chatSendImage(chat, QR_URL);
  return { sent: true, deposit: amt, booking_id };
}
function logHandover(chat, { reason, summary, booking_id }) {
  const h = { id: "H-" + (++S.hseq), at: clock(), reason: String(reason || "Other").slice(0, 60), summary: String(summary || "").slice(0, 600),
    bid: booking_id || "", prio: /complain|safety/i.test(reason || ""), status: "Open", chat: chat.id, reply: "" };
  S.hand.push(h); chat.handedOver = true;
  return { logged: true, handover_id: h.id, tell_guest: `The team will follow up ${respLine()}.` };
}
function recordProof(chat, { booking_id }) {
  const b = S.book.find(x => x.id === booking_id) || S.book.filter(x => x.chat === chat.id).slice(-1)[0];
  return logHandover(chat, { reason: "Payment proof to check", booking_id: b ? b.id : "",
    summary: b ? `Guest sent the deposit screenshot for ${b.id}: ${nice(fromIso(b.date))}, ${b.pax} pax, ${K.LABEL[b.key]} (${b.table}), deposit ${peso(rate(fromIso(b.date), b.key) * K.DEPOSIT)}.` : "Guest sent a payment screenshot." });
}
const TOOLS = [
  { name: "check_availability", run: checkAvailability, description: "Check open status, free table types and exact prices for a date and group size. Call before quoting any price for a specific night.",
    input_schema: { type: "object", properties: { date: { type: "string", description: "YYYY-MM-DD" }, pax: { type: "integer" } }, required: ["date", "pax"] } },
  { name: "create_booking", run: createBooking, description: "Create a Pending booking after you have date, pax, table type, name, contact and arrival time.",
    input_schema: { type: "object", properties: { date: { type: "string" }, pax: { type: "integer" }, price_key: { type: "string", description: "price_key from check_availability" }, guest_name: { type: "string" }, contact: { type: "string" }, arrival_time: { type: "string" }, guest_list: { type: "string", description: "whose guest list, or empty" }, special_request: { type: "string" } }, required: ["date", "pax", "price_key", "guest_name", "contact"] } },
  { name: "send_deposit_qr", run: sendQR, description: "Send the InstaPay deposit QR (50% of the table rate) into the chat. Call right after create_booking.",
    input_schema: { type: "object", properties: { booking_id: { type: "string" } }, required: ["booking_id"] } },
  { name: "record_payment_proof", run: recordProof, description: "The guest sent a payment screenshot. Logs it for staff to check. This hands the chat to staff.",
    input_schema: { type: "object", properties: { booking_id: { type: "string" } }, required: ["booking_id"] } },
  { name: "log_handover", run: logHandover, description: "Pass the chat to staff. reason is one of: Special request, Private event / buyout, Exception, Discount / free entry, Complaint, Safety, Payment problem, Refund / cancellation, Lost and found, Question not approved yet, Asked for a person.",
    input_schema: { type: "object", properties: { reason: { type: "string" }, summary: { type: "string" }, booking_id: { type: "string" } }, required: ["reason", "summary"] } },
];
const TOOL_DEFS = TOOLS.map(({ name, description, input_schema }) => ({ name, description, input_schema }));

/* ---------- talking to Claude ---------- */
const SYSTEM_BASE = `You are the High Society Club Cebu Instagram DM assistant. Follow these notes exactly. If something is not in the notes, do not guess: hand over.\n\n${K.KB}\n\nOUTPUT: write only the message text the guest will see. To send two separate messages, put a line with only --- between them.`;
function nowBlock(chat) {
  const { today, year } = cebuNow();
  const days = []; for (let i = 0; i < 60; i++) { const d = addD(today, i); days.push(`${nice(d)} = ${iso(d)}${isOpen(d) ? "" : " (closed)"}${i === 0 ? " (today)" : ""}`); }
  const mine = S.book.filter(b => b.chat === chat.id);
  return `NOW\nCurrent time in Cebu: ${clock()}, ${nice(today)} ${year}. Response time line to use: "${respLine()}".\nNext 60 days: ${days.join("; ")}.\nThis guest's bookings: ${mine.length ? mine.map(b => `${b.id} ${b.date} ${K.LABEL[b.key]} ${b.pax} pax, ${b.status}`).join("; ") : "none"}.`;
}
async function callClaude(chat, now) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: MODEL, max_tokens: 1500, tools: TOOL_DEFS, messages: chat.api,
      system: [{ type: "text", text: SYSTEM_BASE, cache_control: { type: "ephemeral" } }, { type: "text", text: now }] }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error((data.error && data.error.message) || "HTTP " + res.status); e.status = res.status; throw e; }
  return data;
}
let day = "", dayCount = 0;
async function botTurn(chat, userText) {
  const d = iso(cebuNow().today); if (d !== day) { day = d; dayCount = 0; }
  if (dayCount >= DAILY_LIMIT) { push(chat, { k: "note", t: "The demo has reached today's message limit. Try again tomorrow." }); return; }
  if (chat.turns >= MAX_TURNS_PER_CHAT) { push(chat, { k: "note", t: "This chat is full. Start a new guest chat to keep testing." }); return; }
  dayCount++; chat.turns++;
  // earlier turns: keep only text/tool blocks (reasoning blocks are tied to the exact prompt they came from)
  for (const m of chat.api) if (m.role === "assistant" && Array.isArray(m.content)) m.content = m.content.filter(c => c.type !== "thinking" && c.type !== "redacted_thinking");
  chat.api = chat.api.filter(m => !(m.role === "assistant" && Array.isArray(m.content) && m.content.length === 0));
  const now = nowBlock(chat); // same prompt for every step of this turn
  const mark = chat.api.length;
  chat.api.push({ role: "user", content: userText });
  try {
    let out;
    for (let i = 0; i < 6; i++) {
      out = await callClaude(chat, now);
      chat.api.push({ role: "assistant", content: out.content });
      if (out.stop_reason !== "tool_use") break;
      const results = [];
      for (const blk of out.content.filter(c => c.type === "tool_use")) {
        const tool = TOOLS.find(t => t.name === blk.name);
        let r; try { r = tool ? tool.run(chat, blk.input || {}) : { error: "Unknown tool" }; } catch (e) { r = { error: String(e.message || e) }; }
        results.push({ type: "tool_result", tool_use_id: blk.id, content: JSON.stringify(r) });
      }
      chat.api.push({ role: "user", content: results });
    }
    const text = (out.content || []).filter(c => c.type === "text").map(c => c.text).join("\n").trim();
    const lastBlocks = out.content || [];
    if (out.stop_reason === "tool_use" || lastBlocks.some(c => c.type === "tool_use")) {
      // too many tool steps: drop this turn from the AI's history so the chat can continue cleanly
      chat.api.length = mark;
      push(chat, { k: "note", t: "The bot got stuck on that one. Try rephrasing." });
      return;
    }
    text.split(/\n\s*---\s*\n/).map(s => s.trim()).filter(Boolean).forEach(t => push(chat, { k: "bot", t }));
    if (chat.handedOver) { chat.bot = false; push(chat, { k: "note", t: "Passed to staff. The bot stops replying in this chat (see Handovers)." }); }
  } catch (e) {
    chat.api.length = mark; chat.turns--;
    console.error("Claude error:", e.status || "", e.message);
    const m = String(e.message || "");
    if (/tool_use|tool_result/i.test(m)) chat.api = []; // broken history: start this chat's AI memory fresh
    const why = !API_KEY ? "The server has no ANTHROPIC_API_KEY set."
      : e.status === 429 || e.status === 529 ? "The AI is busy. Wait a few seconds and try again."
      : e.status === 401 || e.status === 403 ? "The API key was rejected (" + m.slice(0, 120) + ")."
      : /credit|balance|billing/i.test(m) ? "The API account is out of credit (" + m.slice(0, 120) + ")."
      : "The bot couldn't reply just now (" + (e.status || "") + " " + m.slice(0, 120) + "). Try again.";
    push(chat, { k: "note", t: why });
  }
}

/* ---------- staff actions ---------- */
function confirmBooking(id) {
  const b = S.book.find(x => x.id === id); if (!b || !ACTIVE.includes(b.status)) return "Booking not found";
  if (!S.hand.some(h => h.bid === b.id && /proof/i.test(h.reason))) return "Waiting for payment proof";
  b.status = "Confirmed"; b.by = "Staff (demo)";
  S.hand.filter(h => h.bid === b.id).forEach(h => h.status = "Done");
  const chat = S.chats[b.chat];
  if (chat) {
    chat.bot = false;
    const ctext = `Confirmed ✅\n${b.name}, you're booked for ${nice(fromIso(b.date))}: ${K.LABEL[b.key]} (${b.table}), ${b.pax} pax${b.time ? `, arriving ${b.time}` : ""}.\nWe hold your table for 15 minutes after that. Kita-kits! 🥂`;
    chatSendText(chat, ctext);
    push(chat, { k: "staff", t: `Confirmed ✅\n${b.name}, you're booked for ${nice(fromIso(b.date))}: ${K.LABEL[b.key]} (${b.table}), ${b.pax} pax${b.time ? `, arriving ${b.time}` : ""}.\nWe hold your table for 15 minutes after that. Kita-kits! 🥂` });
    push(chat, { k: "note", t: "Staff confirmed the booking. The bot stays silent here from now on." });
  }
  return "";
}
function staffReply(hid, text) {
  const h = S.hand.find(x => x.id === hid); if (!h) return "Handover not found";
  h.reply = text; h.status = "In progress";
  const chat = S.chats[h.chat];
  if (chat) { chat.bot = false; chatSendText(chat, text); push(chat, { k: "staff", t: text }); push(chat, { k: "note", t: "Staff has taken over this chat. The bot stays silent here from now on." }); }
  return "";
}

/* ---------- Instagram ---------- */
const recentOut = []; // texts/ids the bot itself sent, so their echoes are not mistaken for staff replies
function rememberOut(x) { recentOut.push({ x, t: Date.now() }); while (recentOut.length > 200) recentOut.shift(); }
function isOurs(mid, text, hasAtt) { const now = Date.now(); return recentOut.some(o => now - o.t < 120000 && (o.x === mid || (text && o.x === text) || (hasAtt && !text && o.x === "#ATTACHMENT" && now - o.t < 30000))); }
async function igSend(igsid, message) {
  if (!IG_TOKEN) return;
  if (message.attachment) rememberOut("#ATTACHMENT");
  try {
    const r = await fetch(`${GRAPH}/${IG_ID}/messages`, { method: "POST", headers: { "content-type": "application/json", Authorization: "Bearer " + IG_TOKEN },
      body: JSON.stringify({ recipient: { id: igsid }, message }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) console.error("IG send failed:", r.status, JSON.stringify(j).slice(0, 300)); else { console.log("IG reply sent to " + igsid); if (j.message_id) rememberOut(j.message_id); }
  } catch (e) { console.error("IG send error:", e.message); }
}
function splitText(t) { // Instagram allows max 1000 bytes per message
  const out = []; let cur = "";
  for (const line of t.split(/(?<=\n)/)) { if (Buffer.byteLength(cur + line) > 950 && cur) { out.push(cur); cur = ""; } cur += line; }
  if (cur) out.push(cur);
  return out.flatMap(x => Buffer.byteLength(x) > 1000 ? x.match(/[\s\S]{1,300}/g) : [x]);
}
async function chatSendText(chat, text) { if (chat.mc) return mcSendText(chat, text); if (chat.ig) return igSendText(chat, text); }
async function chatSendImage(chat, url) {
  if (chat.mc) return mcSend(chat, [{ type: "image", url }]);
  if (chat.ig) return igSend(chat.igsid, { attachment: { type: "image", payload: { url } } });
}
/* ----- ManyChat ----- */
async function mcSend(chat, messages) {
  if (!MC_KEY) return;
  try {
    const r = await fetch((process.env.MANYCHAT_URL || "https://api.manychat.com") + "/fb/sending/sendContent", { method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer " + MC_KEY },
      body: JSON.stringify({ subscriber_id: Number(chat.mcid) || chat.mcid, data: { version: "v2", content: { type: "instagram", messages } } }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.status === "error") console.error("ManyChat send failed:", r.status, JSON.stringify(j).slice(0, 300)); else console.log("ManyChat reply sent to " + chat.mcid);
  } catch (e) { console.error("ManyChat send error:", e.message); }
}
// Without a shared secret, confirm the request is real: the subscriber must exist in the club's ManyChat
// account and their last message must match what we were sent.
async function mcVerify(b) {
  const sub = String(b.subscriber_id || "").trim();
  if (!/^\d{3,30}$/.test(sub)) { console.error("ManyChat request rejected: bad subscriber_id"); return false; }
  try {
    const r = await fetch((process.env.MANYCHAT_URL || "https://api.manychat.com") + "/fb/subscriber/getInfo?subscriber_id=" + sub, { headers: { Authorization: "Bearer " + MC_KEY } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.status !== "success" || !j.data) { console.error("ManyChat request rejected: subscriber not found", r.status); return false; }
    const last = String(j.data.last_input_text || "").trim(), text = String(b.text || "").trim();
    if (text && last && last !== text) { console.error("ManyChat request rejected: text does not match the subscriber's last message"); return false; }
    if (!b.username && j.data.ig_username) b.username = j.data.ig_username;
    if (!b.name && j.data.name) b.name = j.data.name;
    return true;
  } catch (e) { console.error("ManyChat verify error:", e.message); return false; }
}
async function mcSendText(chat, text) { for (const part of splitText(text)) await mcSend(chat, [{ type: "text", text: part }]); }
function mcChat(sub, name, username) {
  const id = "mc_" + String(sub).replace(/[^0-9a-zA-Z]/g, "");
  const c = getChat(id); c.mc = true; c.mcid = String(sub);
  if (!c.named) { c.name = username ? "@" + String(username).replace(/^@/, "").slice(0, 30) : (name ? String(name).slice(0, 30) : "IG guest …" + String(sub).slice(-4)); c.named = true; }
  return c;
}
async function runQueue(c, send) {
  if (c.busy) return;
  c.busy = true;
  try {
    while (c.queue.length && c.bot) {
      const text = c.queue.join("\n"); c.queue = [];
      const before = c.msgs.length;
      await botTurn(c, text);
      const fresh = c.msgs.slice(before), bots = fresh.filter(x => x.k === "bot");
      for (const msg of bots) await send(c, msg.t);
      if (!bots.length && c.bot) {
        await send(c, "Sorry, give us a moment. The team will reply here " + respLine() + ". 🙏");
        logHandover(c, { reason: "Question not approved yet", summary: "The bot could not answer (" + ((fresh.find(x => x.k === "note") || {}).t || "error") + "). Last message: " + text.slice(0, 200) });
        c.bot = false;
      }
    }
  } finally { c.busy = false; save(); }
}
async function mcHandle(b) {
  const sub = String(b.subscriber_id || "").trim();
  if (!/^\d{3,30}$/.test(sub)) { console.error("ManyChat: missing subscriber_id", JSON.stringify(b).slice(0, 200)); return; }
  if (!botAllowed(sub, b.username)) { console.log(`ManyChat message from ${sub} ignored (test mode, BOT_ONLY)`); return; }
  const c = mcChat(sub, b.name, b.username);
  const text = String(b.text || "").trim().slice(0, 1000);
  const att = String(b.attachment || "").trim();
  console.log(`ManyChat message from ${sub}: ${text.slice(0, 80) || (att ? "[attachment]" : "[empty]")}`);
  let forBot;
  if (text) { push(c, { k: "g", t: text }); forBot = text; }
  else if (att) { push(c, { k: "photo", t: "" }); forBot = "[The guest sent a photo. If they have a booking waiting for its deposit, treat it as their payment screenshot.]"; }
  else { push(c, { k: "g", t: "[sent something without text]" }); forBot = "[The guest sent a sticker, voice note or other non-text message that you cannot see. Reply kindly and ask what they need.]"; }
  if (!IG_BOT_ON || !c.bot) return;
  c.queue = (c.queue || []).concat(forBot);
  runQueue(c, chatSendText);
}
async function igSendText(chat, text) { for (const part of splitText(text)) { rememberOut(part.trim()); await igSend(chat.igsid, { text: part }); } }
function igChat(igsid) {
  const id = "ig_" + igsid.replace(/[^0-9a-zA-Z]/g, "");
  const c = getChat(id); c.ig = true; c.igsid = igsid;
  if (!c.named) { c.name = "IG guest …" + igsid.slice(-4); c.named = true; }
  return c;
}
const seenMids = new Set();
async function igHandle(ev) {
  const m = ev.message; if (!m || !ev.sender || !ev.recipient) return;
  console.log(`IG ${m.is_echo ? "echo" : "message"} from ${ev.sender.id}: ${(m.text || (m.attachments ? "[attachment]" : "")).slice(0, 80)}`);
  if (m.mid) { if (seenMids.has(m.mid)) return; seenMids.add(m.mid); if (seenMids.size > 2000) seenMids.clear(); }
  if (m.is_echo) { // something the club account sent: the bot, or staff typing in the Instagram inbox
    if (isOurs(m.mid, (m.text || "").trim(), !!(m.attachments && m.attachments.length))) return;
    const c = igChat(ev.recipient.id);
    if (c.bot) { c.bot = false; push(c, { k: "note", t: "Staff replied in the Instagram inbox. The bot stays silent in this chat from now on." }); }
    push(c, { k: "staff", t: m.text || "[staff sent an attachment]" });
    return;
  }
  const c = igChat(ev.sender.id);
  const att = (m.attachments || [])[0];
  let shown, forBot;
  if (m.text) { shown = { k: "g", t: m.text.slice(0, 1000) }; forBot = m.text.slice(0, 1000); }
  else if (att && att.type === "image") { shown = { k: "photo", t: "" }; forBot = "[The guest sent a photo. If they have a booking waiting for its deposit, treat it as their payment screenshot.]"; }
  else { const ty = att ? att.type : "message"; shown = { k: "g", t: `[sent ${ty}]` }; forBot = `[The guest sent a ${ty} that you cannot see. Reply kindly and ask what they need, or hand over if it looks like a complaint.]`; }
  push(c, shown);
  if (!IG_BOT_ON || !c.bot) return;
  c.queue = (c.queue || []).concat(forBot);
  runQueue(c, igSendText);
}
function sigOk(raw, header) {
  if (!IG_SECRETS.length) return true;
  const a = Buffer.from(String(header || ""));
  return IG_SECRETS.some(sec => { const b = Buffer.from("sha256=" + crypto.createHmac("sha256", sec).update(raw).digest("hex")); return a.length === b.length && crypto.timingSafeEqual(a, b); });
}
// Ask Meta to send this account's DMs to our webhook (safe to repeat on every start)
async function igSubscribe() {
  if (!IG_TOKEN) return;
  try {
    const r = await fetch(`${GRAPH}/${IG_ID}/subscribed_apps?subscribed_fields=messages`, { method: "POST", headers: { Authorization: "Bearer " + IG_TOKEN } });
    const j = await r.json().catch(() => ({}));
    console.log(r.ok ? "Instagram webhook subscription OK: " + JSON.stringify(j) : "Instagram webhook subscription failed: " + r.status + " " + JSON.stringify(j).slice(0, 300));
  } catch (e) { console.error("Instagram subscribe error:", e.message); }
}

/* ---------- web server ---------- */
const hits = new Map();
function limited(ip) { const now = Date.now(), arr = (hits.get(ip) || []).filter(t => now - t < 600000); arr.push(now); hits.set(ip, arr); return arr.length > 40; }
function publicState(chatId) {
  const chats = Object.values(S.chats).sort((a, b) => b.at - a.at).slice(0, 30).map(c => ({ id: c.id, name: c.name, bot: c.bot, n: c.msgs.length }));
  const c = S.chats[chatId];
  return { chats, chat: c ? { id: c.id, name: c.name, bot: c.bot, busy: c.busy, msgs: c.msgs } : null,
    book: S.book.map(({ chat, ...b }) => ({ ...b, mine: !!chatId && chat === chatId })), hand: S.hand, today: iso(cebuNow().today) };
}
function send(res, code, obj) { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); }
function body(req) { return new Promise(ok => { let s = ""; req.on("data", c => { s += c; if (s.length > 10000) req.destroy(); }); req.on("end", () => { try { ok(JSON.parse(s || "{}")); } catch { ok({}); } }); }); }
const PUB = path.join(__dirname, "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (p === "/webhook" && req.method === "GET") {
      const q = url.searchParams;
      if (q.get("hub.mode") === "subscribe" && IG_VERIFY && q.get("hub.verify_token") === IG_VERIFY) { res.writeHead(200, { "content-type": "text/plain" }); return res.end(q.get("hub.challenge") || ""); }
      res.writeHead(403); return res.end("Forbidden");
    }
    if (p === "/webhook" && req.method === "POST") {
      const chunks = []; let size = 0;
      req.on("data", c => { size += c.length; if (size < 1e6) chunks.push(c); });
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        if (!sigOk(raw, req.headers["x-hub-signature-256"])) { console.error("Webhook signature mismatch"); res.writeHead(403); return res.end(); }
        res.writeHead(200); res.end("EVENT_RECEIVED");
        let body; try { body = JSON.parse(raw.toString("utf8")); } catch { return; }
        let n = 0;
        for (const entry of body.entry || []) {
          const evs = (entry.messaging || []).concat((entry.changes || []).filter(c => c && c.field === "messages" && c.value).map(c => c.value));
          for (const ev of evs) { n++; igHandle(ev).catch(e => console.error("IG handle error:", e)); }
        }
        console.log(`Webhook received: object=${body.object} events=${n}` + (n ? "" : " raw=" + raw.toString("utf8").slice(0, 300)));
      });
      return;
    }
    if (p === "/manychat" && req.method === "POST") {
      if (!MC_KEY) return send(res, 503, { error: "ManyChat not set up" });
      if (MC_SECRET && req.headers["x-hiso-secret"] !== MC_SECRET) { console.error("ManyChat request rejected (wrong x-hiso-secret)"); return send(res, 403, { error: "Forbidden" }); }
      const raw0 = await body(req);
      // accept either our own small body or ManyChat's "Full Contact Data"
      const b = { subscriber_id: raw0.subscriber_id || raw0.id, text: raw0.text != null ? raw0.text : raw0.last_input_text,
        name: raw0.name || [raw0.first_name, raw0.last_name].filter(Boolean).join(" "), username: raw0.username || raw0.ig_username,
        attachment: raw0.attachment || raw0.last_input_attachment || "" };
      if (!MC_SECRET && !(await mcVerify(b))) return send(res, 403, { error: "Forbidden" });
      send(res, 200, { version: "v2", content: { type: "instagram", messages: [] } }); // answer ManyChat at once; the real reply follows via the API
      mcHandle(b).catch(e => console.error("ManyChat handle error:", e));
      return;
    }
    if (p.startsWith("/api/")) {
      if (p === "/api/config") return send(res, 200, { live: LIVE, pin: !!PIN, model: MODEL, prices: K.PRICES, label: K.LABEL, short: K.SHORT, tables: K.TABLES, kb: K.KB, changes: K.CHANGES, extraFee: K.EXTRA_FEE, deposit: K.DEPOSIT });
      if (PIN && req.headers["x-demo-pin"] !== PIN) return send(res, 401, { error: "PIN needed" });
      if (req.method === "GET" && p === "/api/state") return send(res, 200, publicState(url.searchParams.get("chat")));
      if (req.method !== "POST") return send(res, 405, { error: "POST only" });
      const b = await body(req);
      if (p === "/api/chat") {
        const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
        const chat = getChat(b.chatId); if (!chat) return send(res, 400, { error: "No chat" });
        if (chat.busy) return send(res, 409, { error: "Still replying" });
        const text = String(b.text || "").trim().slice(0, 500);
        if (!text && !b.photo) return send(res, 400, { error: "Empty" });
        if (b.photo) push(chat, { k: "photo", t: b.photoLabel ? String(b.photoLabel).slice(0, 20) : "" }); else push(chat, { k: "g", t: text });
        if (!chat.bot) { push(chat, { k: "note", t: "Staff has this chat. The bot does not reply." }); return send(res, 200, publicState(chat.id)); }
        if (limited(ip)) { push(chat, { k: "note", t: "Too many messages too fast. Wait a minute." }); return send(res, 200, publicState(chat.id)); }
        chat.busy = true;
        try { await botTurn(chat, b.photo ? "[The guest sent a photo: a payment screenshot]" : text); } finally { chat.busy = false; }
        return send(res, 200, publicState(chat.id));
      }
      if (p === "/api/new-chat") { const id = "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); getChat(id); return send(res, 200, { id }); }
      if (p === "/api/staff/confirm") { const e = confirmBooking(b.id); return send(res, e ? 400 : 200, e ? { error: e } : publicState(b.chatId)); }
      if (p === "/api/staff/cancel") { const x = S.book.find(y => y.id === b.id); if (x) x.status = "Cancelled"; return send(res, 200, publicState(b.chatId)); }
      if (p === "/api/staff/reply") { const e = staffReply(b.hid, String(b.text || "").trim().slice(0, 500)); return send(res, e ? 400 : 200, e ? { error: e } : publicState(b.chatId)); }
      if (p === "/api/staff/done") { const h = S.hand.find(x => x.id === b.hid); if (h) h.status = "Done"; return send(res, 200, publicState(b.chatId)); }
      if (p === "/api/reset") { if (LIVE) return send(res, 403, { error: "Reset is off while the Instagram bot is live" }); S = fresh(); return send(res, 200, publicState("")); }
      return send(res, 404, { error: "Not found" });
    }
    const file = p === "/" ? "index.html" : p === "/privacy" ? "privacy.html" : p.slice(1);
    const fp = path.join(PUB, path.normalize(file).replace(/^(\.\.[\/\\])+/, ""));
    if (!fp.startsWith(PUB) || !fs.existsSync(fp)) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "content-type": TYPES[path.extname(fp)] || "application/octet-stream" });
    fs.createReadStream(fp).pipe(res);
  } catch (e) { console.error(e); send(res, 500, { error: "Server error" }); }
}).listen(PORT, () => {
  console.log(`High Society DM Bot running on port ${PORT}${API_KEY ? "" : " (WARNING: no ANTHROPIC_API_KEY)"} - Instagram ${IG_LIVE ? (IG_BOT_ON ? "LIVE" : "connected, bot OFF") : "not connected"} - ManyChat ${MC_KEY ? "LIVE" : "not connected"}${BOT_ONLY.includes("all") ? "" : " (test mode: only " + BOT_ONLY.join(", ") + ")"}${IG_LIVE && !IG_SECRETS.length ? " (WARNING: no IG_APP_SECRET)" : ""}`);
  if (IG_TOKEN) setTimeout(igSubscribe, 5000);
});
