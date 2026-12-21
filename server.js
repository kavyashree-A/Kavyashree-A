// TableTap — QR table ordering server
// Customers order and pay online without logging in. Every staff member has their own PIN.
const express = require("express");
const compression = require("compression");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

/* ---------------- configuration ---------------- */
const PORT = process.env.PORT || 3000;
// Render sets RENDER=true. There the owner must choose their own PIN; the 123456 test PIN only works on your own computer.
const ON_RENDER = !!process.env.RENDER;
const OWNER_PIN = process.env.OWNER_PIN || process.env.ADMIN_PIN || (ON_RENDER ? "" : "123456");
const weakPin = p => !/^\d{6,8}$/.test(p) || /^(\d)\1+$/.test(p) || "01234567890".includes(p) || "98765432109".includes(p) || ["123123", "121212", "112233", "123321", "102030"].includes(p);
const OWNER_OK = !!OWNER_PIN && !(ON_RENDER && weakPin(OWNER_PIN));
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
// the restaurant's own food photos are kept next to the data file
const PHOTO_DIR = process.env.PHOTO_DIR || path.join(path.dirname(DATA_FILE), "photos");
// On Render (or any host whose files are wiped on restart) set DATABASE_URL: everything,
// photos included, is then kept in PostgreSQL. Without it, data stays in DATA_FILE.
const DATABASE_URL = process.env.DATABASE_URL || "";
let pool = null;
if (DATABASE_URL) {
  const { Pool } = require("pg");
  const ssl = /sslmode=require|\.render\.com|amazonaws\.com|neon\.tech|supabase/.test(DATABASE_URL) ? { rejectUnauthorized: false } : false;
  pool = new Pool({ connectionString: DATABASE_URL, ssl, max: 4 });
  pool.on("error", e => console.error("database:", e.message));
} else fs.mkdirSync(PHOTO_DIR, { recursive: true });
// without a database, every finished day is kept in its own file: days/2026-12-07.json
const DAY_DIR = process.env.DAY_DIR || path.join(path.dirname(DATA_FILE), "days");
if (!pool) fs.mkdirSync(DAY_DIR, { recursive: true });
const TZ = process.env.RESTAURANT_TZ || "Asia/Kolkata";
const RZP = {
  keyId: process.env.RAZORPAY_KEY_ID || "",
  secret: process.env.RAZORPAY_KEY_SECRET || "",
  webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || "",
  api: process.env.RAZORPAY_API || "https://api.razorpay.com/v1",
};
const LIVE_PAY = !!(RZP.keyId && RZP.secret);
const HOLD_MS = Number(process.env.HOLD_MINUTES || 15) * 60000;      // stock is held while the guest pays
const CHECKOUT_TIMEOUT_S = Math.max(60, Math.floor(HOLD_MS / 1000) - 300); // Razorpay window closes 5 min before the hold ends
const RECONCILE_MS = Number(process.env.RECONCILE_SECONDS || 60) * 1000;

if (!OWNER_PIN) console.warn("OWNER LOGIN IS OFF: set OWNER_PIN (6–8 digits) in Render → Environment, then redeploy.");
else if (ON_RENDER && weakPin(OWNER_PIN)) console.warn("OWNER LOGIN IS OFF: OWNER_PIN is too easy to guess. Use 6–8 digits that aren't a pattern like 123456 or 111111.");
else if (!process.env.OWNER_PIN && !process.env.ADMIN_PIN) console.warn("Testing on your computer with the owner PIN 123456. On Render you must set your own OWNER_PIN.");
if (!LIVE_PAY) console.warn("Payments are OFF (test mode): orders go straight to the kitchen. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to take payments.");
if (LIVE_PAY && !RZP.webhookSecret) console.warn("WARNING: RAZORPAY_WEBHOOK_SECRET is not set. Set up the webhook so payments are never missed.");

/* ---------------- storage ---------------- */
// starter menu: ~280 common dishes with sample prices and drawn placeholder pictures (restaurant replaces with real photos)
const STARTER = JSON.parse(fs.readFileSync(path.join(__dirname, "starter-menu.json"), "utf8"));
const STARTER_NAMES = { "Masala Dosa": { hi: "मसाला डोसा", ta: "மசாலா தோசை", te: "మసాలా దోశ", kn: "ಮಸಾಲೆ ದೋಸೆ" }, "Idli (2 pcs)": { hi: "इडली", ta: "இட்லி", te: "ఇడ్లీ", kn: "ಇಡ್ಲಿ" },
  "Paneer Butter Masala": { hi: "पनीर बटर मसाला" }, "Chicken Biryani": { hi: "चिकन बिरयानी", ta: "சிக்கன் பிரியாணி" }, "Butter Naan": { hi: "बटर नान" },
  "Masala Chai": { hi: "मसाला चाय", ta: "மசாலா டீ" }, "Gulab Jamun": { hi: "गुलाब जामुन" } };
const starterDish = (d, i) => ({ id: "s" + (i + 1), available: true, onMenu: true, from: "", to: "", names: STARTER_NAMES[d.name] || {}, ...d });
const sample = () => STARTER.dishes.map(starterDish);

// kitchen stations: every dish is cooked at one of these; an order is split into one ticket per station
const DEFAULT_STATIONS = () => [{ id: "veg", name: "Veg kitchen" }, { id: "nonveg", name: "Non-veg kitchen" },
  { id: "sweets", name: "Desserts & ice cream" }, { id: "bar", name: "Drinks & juice bar" }];
const EMPTY = () => ({
  settings: { name: "My Restaurant", legalName: "", address: "", gstin: "", fssai: "", phone: "",
    taxPct: 5, pricesIncludeTax: false, invoicePrefix: "INV", baseUrl: "", sections: STARTER.sections, stations: DEFAULT_STATIONS(), autoFreeMins: 45 },
  menu: sample(), staff: [], tables: [], orders: [], counters: {}, audit: [], sessions: {},
  offers: [], reviews: [], alerts: [], dayIndex: {}, orderDays: {}, attendance: [],
  secret: crypto.randomBytes(32).toString("hex"),
});
let db = EMPTY(), ready = false;
async function loadData() {
  if (pool) {
    await pool.query("CREATE TABLE IF NOT EXISTS tabletap_state (id int PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz DEFAULT now())");
    await pool.query("CREATE TABLE IF NOT EXISTS tabletap_photos (name text PRIMARY KEY, mime text NOT NULL, data bytea NOT NULL, created_at timestamptz DEFAULT now())");
    // one row per finished day: that day's orders, bills and activity, kept apart from today's
    await pool.query("CREATE TABLE IF NOT EXISTS tabletap_days (day text PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz DEFAULT now())");
    const r = await pool.query("SELECT data FROM tabletap_state WHERE id = 1");
    return r.rows[0] ? r.rows[0].data : null;
  }
  try { return JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); } catch { return null; }
}

let saveTimer = null, dirty = false, pgBusy = false;
// Postgres: one write at a time, always the latest snapshot
async function writePg() {
  if (pgBusy) { dirty = true; return; }
  pgBusy = true;
  try {
    do {
      dirty = false;
      await pool.query("INSERT INTO tabletap_state (id, data, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()", [JSON.stringify(db)]);
    } while (dirty);
  } catch (e) { console.error("save failed, retrying:", e.message); dirty = true; setTimeout(writeNow, 2000); }
  finally { pgBusy = false; }
}
function writeNow() {
  if (!dirty || !ready) return;      // never write before the saved data has loaded
  if (pool) return writePg();
  dirty = false;
  const tmp = DATA_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DATA_FILE);
}
function save(silent) {
  dirty = true; clearTimeout(saveTimer); saveTimer = setTimeout(writeNow, 100);
  if (!silent) broadcast();
}
// on shutdown (Render sends SIGTERM on every deploy) write everything before exiting
async function flush() {
  clearTimeout(saveTimer);
  if (!pool) return writeNow();
  for (let i = 0; i < 100 && (dirty || pgBusy); i++) { if (!pgBusy) await writePg(); else await new Promise(r => setTimeout(r, 100)); }
}
const stop = () => flush().catch(e => console.error(e)).finally(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("unhandledRejection", e => console.error("error:", e && e.message || e));

const newId = () => crypto.randomBytes(6).toString("hex");
const round2 = n => Math.round(n * 100) / 100;
const str = (v, max) => String(v ?? "").trim().slice(0, max);
const sha = v => crypto.createHash("sha256").update(v).digest("hex");
const hmac = (key, v) => crypto.createHmac("sha256", key).update(v).digest("hex");
const safeEq = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function audit(who, action, detail = "") {
  db.audit.push({ at: Date.now(), who: who ? who.name : "system", role: who ? who.role : "", action, detail: String(detail).slice(0, 200) });
  if (db.audit.length > 2000) db.audit.splice(0, db.audit.length - 2000);
}

/* ---------------- live updates ---------------- */
const clients = new Set();
let rev = 0;
function broadcast() { rev++; for (const res of clients) res.write(`data: ${rev}\n\n`); }

/* ---------------- clock, timings and daily stock ---------------- */
const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function local(ts = Date.now()) {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ts)).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, y: +p.year, mo: +p.month, mins: +p.hour * 60 + +p.minute, time: `${p.hour}:${p.minute}` };
}
const toMin = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ""); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null; };
// when a dish is served: its own time if set, otherwise the times of its meal sections (Breakfast, Lunch…)
function slotsOf(m) {
  const f = toMin(m.from), t = toMin(m.to);
  if (f !== null && t !== null && f !== t) return [{ from: m.from, to: m.to }];
  const out = [];
  for (const name of m.sections || []) {
    const sec = (db.settings.sections || []).find(x => x.name === name);
    if (!sec || toMin(sec.from) === null || toMin(sec.to) === null) return [];   // a section without times = all day
    out.push({ from: sec.from, to: sec.to });
  }
  return out;
}
const inSlot = (sl, mins) => { const f = toMin(sl.from), t = toMin(sl.to); return f < t ? mins >= f && mins < t : mins >= f || mins < t; };
function inWindow(m, mins) { const sl = slotsOf(m); return !sl.length || sl.some(x => inSlot(x, mins)); }
function sectionNow() {
  const mins = local().mins, secs = db.settings.sections || [];
  const timed = secs.find(x => toMin(x.from) !== null && toMin(x.to) !== null && inSlot(x, mins));
  return timed ? timed.name : "";
}
// stock counts paid orders + orders whose payment is in progress (held); cancelled/expired give stock back
const holdsStock = o => o.status === "pending" || (o.paid && !["cancelled", "refunded"].includes(o.status));
function soldToday(exceptId) {
  const today = local().day, sold = {};
  for (const o of db.orders) {
    if (o.id === exceptId || !holdsStock(o) || o.day !== today) continue;
    for (const i of o.items) sold[i.id] = (sold[i.id] || 0) + i.qty;
  }
  return sold;
}
function stockInfo(m, sold, now) {
  const limit = Number.isFinite(m.dailyLimit) && m.dailyLimit >= 0 ? m.dailyLimit : null;
  const remaining = limit === null ? null : Math.max(0, limit - (sold[m.id] || 0));
  let reason = "";
  if (m.available === false || m.onMenu === false) reason = "off";
  else if (!inWindow(m, now.mins)) reason = "time";
  else if (remaining === 0) reason = "soldout";
  return { ok: !reason, reason, remaining, sold: sold[m.id] || 0 };
}
const withStock = list => { const sold = soldToday(), now = local(); return list.map(m => ({ ...m, slots: slotsOf(m), ...stockInfo(m, sold, now) })); };

/* ---------------- today's specials ---------------- */
const offerLive = (f, now) => f.active && f.day === now.day && (!f.from || !f.to || inSlot({ from: f.from, to: f.to }, now.mins));
const offerPrice = (f, unit) => f.type === "pct" ? round2(unit * (1 - f.value / 100)) : Math.min(unit, f.value);
// the best live special for a dish right now (the guest always gets the lowest price)
function offerFor(m, now = local()) {
  let best = null;
  for (const f of db.offers || []) if (f.dishId === m.id && offerLive(f, now)) { const p = offerPrice(f, m.price); if (!best || p < best.p) best = { f, p }; }
  return best && best.f;
}
const offerTag = f => f.type === "pct" ? `${f.value}% OFF` : "SPECIAL PRICE";
function publicOffer(m, now) {
  const f = offerFor(m, now); if (!f) return null;
  return { id: f.id, title: f.title, tag: offerTag(f), type: f.type, value: f.value, price: offerPrice(f, m.price), to: f.to || "",
    variants: (m.variants || []).map(v => ({ name: v.name, price: offerPrice(f, v.price) })) };
}

// check a cart against menu, clock and stock; prices always come from the server
function priceCart(rawItems, exceptOrderId) {
  const lines = [], problems = [], perDish = new Map(), clock = local();
  for (const it of Array.isArray(rawItems) ? rawItems.slice(0, 50) : []) {
    let qty = parseInt(it.qty, 10);
    if (qty > 100) { problems.push({ id: str(it.id, 40), name: "", reason: "left", remaining: 100 }); qty = 100; }
    if (!(qty > 0 && qty <= 100)) continue;
    const m = db.menu.find(x => x.id === String(it.id));
    if (!m) { problems.push({ id: String(it.id), name: "", reason: "off", remaining: 0 }); continue; }
    let unit = m.price, variant = "";
    if (m.variants.length) {
      const v = m.variants.find(x => x.name === it.variant) || null;
      if (!v) { problems.push({ id: m.id, name: m.name, reason: "option", remaining: 0 }); continue; }
      unit = v.price; variant = v.name;
    }
    const f = offerFor(m, clock), mrp = unit; if (f) unit = offerPrice(f, unit);
    const addons = [];
    for (const a of Array.isArray(it.addons) ? [...new Set(it.addons)].slice(0, 10) : []) {
      const ad = m.addons.find(x => x.name === a);
      if (!ad) { problems.push({ id: m.id, name: m.name, reason: "option", remaining: 0 }); continue; }
      addons.push(ad.name); unit += ad.price;
    }
    const line = { id: m.id, name: m.name, variant, addons, unitPrice: round2(unit), qty, lineTotal: round2(unit * qty) };
    // the guest's screen showed a different price (a special ended, or the price was changed): ask them to check
    if (it.seen !== undefined && it.seen !== null && it.seen !== "" && Math.abs(Number(it.seen) - line.unitPrice) > 0.009)
      problems.push({ id: m.id, name: m.name, variant, addons, reason: "price", was: round2(Number(it.seen)), now: line.unitPrice, remaining: 0 });
    if (f) { line.offer = f.title || offerTag(f); line.mrp = round2(mrp + (unit - offerPrice(f, mrp))); }
    lines.push(line);
    perDish.set(m.id, (perDish.get(m.id) || 0) + qty);
  }
  const sold = soldToday(exceptOrderId), now = local();
  for (const [mid, qty] of perDish) {
    const m = db.menu.find(x => x.id === mid), s = stockInfo(m, sold, now);
    if (!s.ok) problems.push({ id: m.id, name: m.name, reason: s.reason, remaining: 0 });
    else if (s.remaining !== null && qty > s.remaining) problems.push({ id: m.id, name: m.name, reason: "left", remaining: s.remaining });
  }
  return { lines, problems, day: now.day };
}

// GST: CGST + SGST split equally (intra-state restaurant supply)
function taxes(subtotal) {
  const r = Number(db.settings.taxPct || 0) / 100;
  let taxable, total;
  if (db.settings.pricesIncludeTax) { total = round2(subtotal); taxable = round2(total / (1 + r)); }
  else { taxable = round2(subtotal); total = round2(taxable * (1 + r)); }
  const tax = round2(total - taxable), cgst = round2(tax / 2), sgst = round2(tax - cgst);
  return { taxable, cgst, sgst, total, taxPct: Number(db.settings.taxPct || 0) };
}
// test orders get their own TEST/… series, so the real GST invoice numbers stay unbroken
function nextInvoiceNo(test) {
  const n = local(), fyStart = n.mo >= 4 ? n.y : n.y - 1;
  const fy = `${fyStart}-${String((fyStart + 1) % 100).padStart(2, "0")}`, key = (test ? "TEST:" : "") + fy;
  db.counters[key] = (db.counters[key] || 0) + 1;
  return `${test ? "TEST" : db.settings.invoicePrefix || "INV"}/${fy}/${String(db.counters[key]).padStart(5, "0")}`;
}

/* ---------------- kitchen stations & cooks ---------------- */
const isLive = o => o.paid && !["cancelled", "refunded"].includes(o.status);
const SWEET_RE = /dessert|sweet|ice ?cream|sundae|kulfi|cake|pastr|brownie|falooda/i;
const DRINK_RE = /drink|juice|shake|lassi|cooler|coffee|\btea\b|chai|mocktail|smoothie|soda|water/i;
const stationIds = () => (db.settings.stations || []).map(x => x.id);
// which station cooks a dish: the one set on the dish, otherwise desserts / drinks / veg / non-veg automatically
function stationOf(m) {
  const ids = stationIds();
  if (m && m.station && ids.includes(m.station)) return m.station;
  const secs = (m && m.sections) || [], c = (m && m.category) || "";
  const auto = secs.includes("Drinks") || DRINK_RE.test(c) ? "bar" : secs.includes("Desserts") || SWEET_RE.test(c) ? "sweets" : m && m.veg ? "veg" : "nonveg";
  return [auto, m && m.veg ? "veg" : "nonveg"].find(x => ids.includes(x)) || ids[0] || "";
}
const stationName = id => ((db.settings.stations || []).find(x => x.id === id) || {}).name || "Kitchen";
// "logged in" = a tab with this person's login was open in the last 3 minutes (the kitchen screen checks in every 20 s),
// so closing the tab without logging out doesn't leave a cook getting tickets for hours
const SEEN_MS = (Number(process.env.SEEN_SECONDS) || 180) * 1000;
const loggedIn = id => Object.values(db.sessions).some(v => v.sub === id && v.exp > Date.now() && (v.seen || 0) > Date.now() - SEEN_MS);
// a cook gets tickets for their station while they are switched on and logged in (no shifts or attendance)
const onDuty = s => s.role === "kitchen" && s.active && loggedIn(s.id);
const cooksFor = station => db.staff.filter(s => onDuty(s) && (!s.station || s.station === station));
function activeFor(name) {
  let n = 0;
  for (const o of db.orders) if (!o.closed && isLive(o)) for (const t of o.tickets || []) if (t.cook === name && ["assigned", "preparing"].includes(t.status)) n++;
  return n;
}
function pickCook(station) {
  const c = cooksFor(station); if (!c.length) return "";
  return [...c].sort((a, b) => activeFor(a.name) - activeFor(b.name))[0].name;
}
const RANK = { new: 0, assigned: 1, preparing: 2, ready: 3, served: 4 };
// the order's status for the guest comes from its station tickets
function syncOrder(o) {
  const ts = o.tickets || []; if (!ts.length || !isLive(o)) return;
  const st = ts.map(t => t.status);
  o.status = st.every(x => x === "served") ? "served" : st.every(x => RANK[x] >= 3) ? "ready" : st.some(x => RANK[x] >= 2) ? "preparing" : st.every(x => x === "assigned") ? "assigned" : "new";
  o.cook = [...new Set(ts.map(t => t.cook).filter(Boolean))].join(", ");
}
// split a paid order into one ticket per station (veg kitchen, non-veg kitchen, desserts…), each with its own cook
function buildTickets(o, keep) {
  const groups = new Map();
  o.items.forEach((l, i) => { const st = stationOf(db.menu.find(x => x.id === l.id) || { veg: true }); l.station = st; if (!groups.has(st)) groups.set(st, []); groups.get(st).push(i); });
  o.tickets = [...groups].map(([station, items]) => ({ station, items, cook: keep ? keep.cook || "" : "", status: keep ? keep.status : "new" }));
  if (!keep) for (const tk of o.tickets) { tk.cook = pickCook(tk.station); tk.status = tk.cook ? "assigned" : "new"; }
  syncOrder(o);
}
// cooks came on or went off duty: waiting tickets of a cook who left go to someone on duty; unowned tickets get a cook
function dutyCheck() {
  const on = new Set(db.staff.filter(onDuty).map(s => s.name)), moved = new Map(); let changed = false;
  for (const o of db.orders) {
    if (o.closed || !isLive(o) || !o.tickets) continue; let ch = false;
    for (const tk of o.tickets) {
      if (tk.status === "assigned" && tk.cook && !on.has(tk.cook)) { moved.set(tk.cook, (moved.get(tk.cook) || 0) + 1); tk.cook = pickCook(tk.station); tk.status = tk.cook ? "assigned" : "new"; ch = true; }
      else if (tk.status === "new" && !tk.cook) { const c = pickCook(tk.station); if (c) { tk.cook = c; tk.status = "assigned"; ch = true; } }
    }
    if (ch) { syncOrder(o); changed = true; }
  }
  for (const [n, k] of moved) audit(null, "tickets moved", `${k} waiting ticket${k > 1 ? "s" : ""} of ${n} (off duty) given to cooks on duty`);
  return changed;
}

/* ---------------- Razorpay ---------------- */
async function rzp(method, p, body) {
  const r = await fetch(RZP.api + p, {
    method, headers: { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from(RZP.keyId + ":" + RZP.secret).toString("base64") },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.description) || "Razorpay error " + r.status);
  return j;
}

// The one place an order becomes paid. Safe to call many times, from any path
// (customer's phone, Razorpay webhook, background check). A payment always ends as
// a confirmed order OR an automatic refund — never "money taken, no order".
async function markPaid(o, paymentId, source) {
  if (o.paid || o.status === "refunded") return o;
  if (o.status === "expired") {
    // payment arrived after the hold ran out: accept only if the food is still available
    const { problems } = priceCart(o.items.map(i => ({ id: i.id, qty: i.qty, variant: i.variant || undefined, addons: i.addons })), o.id);
    if (problems.length) {
      o.status = "refunded"; o.paid = true; o.paymentId = paymentId; o.paidAt = Date.now();
      o.cancelReason = "Paid after the order expired and the dish had sold out";
      audit(null, "auto-refund", `Order ${o.id} table ${o.table} ₹${o.total}: late payment, item sold out`);
      await refund(o, null);
      save(); return o;
    }
  }
  o.paid = true; o.paymentId = paymentId; o.paidAt = Date.now(); o.paidVia = source;
  o.status = "new"; buildTickets(o);
  o.invoiceNo = nextInvoiceNo(source === "test");
  save(); return o;
}

async function refund(o, who) {
  if (!o.paymentId) { o.refundStatus = "none"; return; }
  if (o.paidVia === "test") { o.refundStatus = "none"; return; }        // nothing was charged
  if (!LIVE_PAY) { o.refundStatus = "done"; o.refundId = "demo"; return; }
  try {
    const r = await rzp("POST", `/payments/${o.paymentId}/refund`, { amount: Math.round(o.total * 100), notes: { order: o.id } });
    o.refundStatus = "done"; o.refundId = r.id;
    audit(who, "refund", `₹${o.total} for order ${o.id} (${r.id})`);
  } catch (e) {
    o.refundStatus = "failed"; o.refundError = e.message;
    audit(who, "refund failed", `order ${o.id}: ${e.message}`);
  }
}

// Background check: for payments still "in progress", ask Razorpay what really happened.
// Catches the case where the guest's phone died and the webhook was also missed.
async function reconcile() {
  const now = Date.now();
  for (const o of db.orders.filter(x => x.status === "pending" && x.holdUntil < now)) {
    if (!LIVE_PAY) { o.status = "expired"; save(); continue; }
    try {
      const { items = [] } = await rzp("GET", `/orders/${o.rzpOrderId}/payments`);
      const captured = items.find(p => p.status === "captured");
      const authorized = items.find(p => p.status === "authorized");
      if (captured) await markPaid(o, captured.id, "background check");
      else if (authorized) {
        await rzp("POST", `/payments/${authorized.id}/capture`, { amount: authorized.amount, currency: "INR" });
        await markPaid(o, authorized.id, "background check");
      } else { o.status = "expired"; save(); }
    } catch (e) { console.error("reconcile", o.id, e.message); } // can't reach Razorpay: keep holding, try again
  }
  // retry refunds that failed earlier
  for (const o of db.orders.filter(x => x.refundStatus === "failed" && (x.refundTries || 0) < 5)) {
    o.refundTries = (o.refundTries || 0) + 1; await refund(o, null); save();
  }
}
setInterval(() => reconcile().catch(e => console.error(e)), RECONCILE_MS);

/* ---------------- app ---------------- */
const app = express();
app.set("trust proxy", 1);
// gzip everything except the live-update stream (compressing it would hold events back)
app.use(compression({ filter: (req, res) => req.path !== "/api/events" && compression.filter(req, res) }));
// the page itself is never cached, so a browser always gets the newest version after an update
app.use((req, res, next) => { if (req.path === "/" || req.path.endsWith(".html")) res.set("Cache-Control", "no-cache"); next(); });
// Let the Flutter app (Android, iOS and its web build hosted anywhere) call the API.
// Staff sign in with a token header, not cookies, so allowing any origin is safe here.
app.use((req, res, next) => {
  res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "Access-Control-Max-Age": "86400" });
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});
// the webhook needs the exact raw body to check Razorpay's signature
app.post("/api/razorpay/webhook", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  const sig = String(req.get("x-razorpay-signature") || "");
  if (!RZP.webhookSecret || !safeEq(hmac(RZP.webhookSecret, req.body), sig)) return res.status(400).end();
  let ev; try { ev = JSON.parse(req.body.toString("utf8")); } catch { return res.status(400).end(); }
  const pay = ev.payload && ev.payload.payment && ev.payload.payment.entity;
  if (pay && ["payment.captured", "order.paid"].includes(ev.event)) {
    const o = db.orders.find(x => x.rzpOrderId === pay.order_id);
    if (o && Math.round(o.total * 100) === pay.amount) await markPaid(o, pay.id, "webhook");
  }
  res.json({ ok: true });
});
const smallJson = express.json({ limit: "100kb" });
app.use((req, res, next) => /\/photo$/.test(req.path) ? next() : smallJson(req, res, next));
app.use(express.static(path.join(__dirname, "public")));
app.get("/photos/:name", async (req, res, next) => {
  const name = req.params.name;
  if (!/^[a-z0-9-]+\.(jpg|png|webp)$/.test(name)) return res.status(404).end();
  if (!pool) return next();
  try {
    const r = await pool.query("SELECT mime, data FROM tabletap_photos WHERE name = $1", [name]);
    if (!r.rows[0]) return res.status(404).end();
    res.set({ "Content-Type": r.rows[0].mime, "Cache-Control": "public, max-age=604800, immutable" }).send(r.rows[0].data);
  } catch (e) { res.status(503).end(); }
});
app.use("/photos", express.static(PHOTO_DIR, { maxAge: "7d" }));
// tiny "has anything changed?" check for browsers that can't share one live connection between tabs
app.get("/api/rev", (req, res) => { res.set("Cache-Control", "no-store"); res.json({ rev }); });
app.get("/api/health", (req, res) => res.status(ready ? 200 : 503).json({ ok: ready, storage: pool ? "postgres" : "file", payments: LIVE_PAY ? "razorpay" : "off" }));
app.get("/vendor/qrcode.js", (req, res) => res.sendFile(require.resolve("qrcode-generator/qrcode.js")));

app.get("/api/events", (req, res) => {
  // tabs still running an older page open one live connection EACH; a browser allows only 6, so a few of them
  // freeze every new page on "Loading". 204 tells those old tabs to stop for good (browsers never retry a 204).
  if (req.query.v !== "2") return res.status(204).end();
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  res.flushHeaders(); res.write(`data: ${rev}\n\n`); clients.add(res);
  const ping = setInterval(() => res.write(": ping\n\n"), 25000);
  req.on("close", () => { clearInterval(ping); clients.delete(res); });
});

/* ---- public: customers, no login ---- */
const publicSettings = () => ({ sections: db.settings.sections, nowSection: sectionNow(), name: db.settings.name, taxPct: db.settings.taxPct, pricesIncludeTax: !!db.settings.pricesIncludeTax, live: LIVE_PAY });
const publicOrder = o => ({ id: o.id, table: o.table, items: o.items, subtotal: o.subtotal, total: o.total, paid: !!o.paid, status: o.status,
  cook: o.cook, createdAt: o.createdAt, note: o.note || "", invoiceNo: o.invoiceNo || "", refundStatus: o.refundStatus || "", reviewed: !!o.reviewed,
  parts: (o.tickets || []).length > 1 ? o.tickets.map(t => ({ station: stationName(t.station), status: t.status })) : [] });
const ratingOf = m => m.rating && m.rating.n ? { avg: Math.round(m.rating.sum / m.rating.n * 10) / 10, n: m.rating.n } : null;

app.get("/api/public/menu", (req, res) => {
  const now = local();
  const menu = withStock(db.menu.filter(m => m.onMenu !== false)).map(m => ({ ...m, rating: ratingOf(m), offer: publicOffer(m, now) }));
  res.json({ settings: publicSettings(), now: now.time, menu });
});
// what guests said about a dish (newest first)
app.get("/api/public/reviews/:dishId", (req, res) => {
  const m = db.menu.find(x => x.id === req.params.dishId);
  if (!m) return res.status(404).json({ error: "Dish not found" });
  const list = db.reviews.filter(r => r.dishId === m.id).slice(-40).reverse();
  res.json({ rating: ratingOf(m), reviews: list.filter(r => r.comment).slice(0, 6).map(r => ({ rating: r.rating, comment: r.comment, at: r.at })) });
});
// an order from today, or from an earlier day's record
async function findOrder(id) {
  const o = db.orders.find(x => x.id === id); if (o) return { o };
  const day = db.orderDays[id]; if (!day) return null;
  const data = await readDay(day), a = data && data.orders.find(x => x.id === id);
  return a ? { o: a, day, data } : null;
}
// a guest sees only the orders of their own visit (their phone), never the previous guests' at that table
app.get("/api/public/table/:n", (req, res) => {
  const n = parseInt(req.params.n, 10);
  if (!findTable(n, str(req.query.k, 12))) return res.status(404).json(BAD_TABLE);
  const visit = str(req.query.v, 40);
  res.json({ orders: visit ? db.orders.filter(o => o.table === n && o.visit === visit && !o.closed && (o.paid || o.status === "pending")).map(publicOrder) : [] });
});
app.get("/api/public/invoice/:id", async (req, res) => {
  const f = await findOrder(String(req.params.id)).catch(() => null), o = f && f.o;
  if (!o || !o.invoiceNo) return res.status(404).json({ error: "Bill not found" });
  const s = db.settings;
  res.json({ seller: { name: s.legalName || s.name, brand: s.name, address: s.address, gstin: s.gstin, fssai: s.fssai, phone: s.phone },
    order: { ...publicOrder(o), taxable: o.taxable, cgst: o.cgst, sgst: o.sgst, taxPct: o.taxPct, paidAt: o.paidAt,
      paymentId: o.paymentId, paidVia: o.paidVia || "", custGstin: o.custGstin || "", custName: o.custName || "", pricesIncludeTax: !!o.pricesIncludeTax } });
});

// every table's QR link carries a secret code (#table-5-k3f9), so nobody can order for or look at another table
const CODE_CHARS = "abcdefghjkmnpqrstuvwxyz23456789";
const tableCode = () => [...crypto.randomBytes(6)].map(b => CODE_CHARS[b % CODE_CHARS.length]).join("");
const findTable = (n, code) => { const t = db.tables.find(x => x.number === n); return t && code && safeEq(String(code), t.code) ? t : null; };
const BAD_TABLE = { error: "This table link isn't valid any more. Please scan the QR code on your table.", code: "table" };
const hits = new Map();
function limited(k, max = 8) {
  const now = Date.now(), list = (hits.get(k) || []).filter(t => now - t < 60000);
  list.push(now); hits.set(k, list); return list.length > max;
}
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

// step 1: check the cart, hold the stock, open a Razorpay order. Nothing is charged here.
app.post("/api/public/checkout", async (req, res) => {
  const table = parseInt(req.body.table, 10);
  if (!(table > 0 && table < 10000)) return res.status(400).json({ error: "Invalid table" });
  if (!findTable(table, str(req.body.code, 12))) return res.status(404).json(BAD_TABLE);
  const visit = str(req.body.visit, 40);
  const key = str(req.body.key, 64);
  const prev = key && db.orders.find(o => o.key === key && o.table === table);
  if (prev && prev.status === "pending") return res.json(checkoutReply(prev));
  if (prev && prev.paid) return res.json({ done: true, order: publicOrder(prev) });
  // limits per phone, per table and per network: a big group ordering from many phones on the same Wi-Fi is fine
  if ((visit && limited("v" + visit, 12)) || limited("t" + table, 60) || limited("ip" + req.ip, 400)) return res.status(429).json({ error: "Too many tries, please wait a minute." });

  const { lines, problems, day } = priceCart(req.body.items);
  if (problems.length) return res.status(409).json({ error: "Some items changed", problems });
  if (!lines.length) return res.status(400).json({ error: "Your cart is empty" });
  const custGstin = str(req.body.gstin, 15).toUpperCase();
  if (custGstin && !GSTIN_RE.test(custGstin)) return res.status(400).json({ error: "GSTIN looks wrong — check it or leave it empty", field: "gstin" });

  const subtotal = round2(lines.reduce((a, l) => a + l.lineTotal, 0));
  const o = { id: newId(), key, table, items: lines, subtotal, ...taxes(subtotal), pricesIncludeTax: !!db.settings.pricesIncludeTax,
    note: str(req.body.note, 140), custGstin, custName: str(req.body.gstName, 80), lang: str(req.body.lang, 5),
    paid: false, status: "pending", holdUntil: Date.now() + HOLD_MS, cook: "", createdAt: Date.now(), day, closed: false, visit };
  if (LIVE_PAY) {
    try {
      const r = await rzp("POST", "/orders", { amount: Math.round(o.total * 100), currency: "INR", receipt: o.id, notes: { table: String(table) } });
      o.rzpOrderId = r.id;
    } catch (e) {
      console.error("razorpay order", e.message);
      return res.status(502).json({ error: "Payment service is not reachable right now. Nothing was charged — please try again." });
    }
  }
  db.orders.push(o);
  if (!LIVE_PAY) {           // payment is switched off (test mode): confirm right away
    await markPaid(o, "test_" + newId(), "test");
    return res.json({ done: true, order: publicOrder(o) });
  }
  save(true);
  res.json(checkoutReply(o));
});
function checkoutReply(o) {
  return { orderId: o.id, total: o.total, live: LIVE_PAY, key: RZP.keyId, rzpOrderId: o.rzpOrderId || "",
    name: db.settings.name, timeout: CHECKOUT_TIMEOUT_S, holdUntil: o.holdUntil };
}

// step 2a: the phone reports success — accepted only with Razorpay's valid signature
app.post("/api/public/pay/verify", async (req, res) => {
  const o = db.orders.find(x => x.id === str(req.body.orderId, 40));
  if (!o || !LIVE_PAY) return res.status(404).json({ error: "Order not found" });
  const { razorpay_payment_id: pid, razorpay_order_id: roid, razorpay_signature: sig } = req.body;
  if (roid !== o.rzpOrderId || !safeEq(hmac(RZP.secret, `${roid}|${pid}`), String(sig || "")))
    return res.status(400).json({ error: "Payment could not be verified" });
  await markPaid(o, String(pid), "checkout");
  res.json({ order: publicOrder(o) });
});
// demo mode only: pretend the payment succeeded
app.post("/api/public/pay/demo", async (req, res) => {
  if (LIVE_PAY) return res.status(403).json({ error: "Demo payments are off" });
  const o = db.orders.find(x => x.id === str(req.body.orderId, 40));
  if (!o) return res.status(404).json({ error: "Order not found" });
  await markPaid(o, "demo_" + newId(), "demo");
  res.json({ order: publicOrder(o) });
});
// the guest closed the payment window: free the stock soon, but only after the background
// check confirms with Razorpay that no payment went through (a UPI payment can still be on its way)
app.post("/api/public/pay/abandon", (req, res) => {
  const o = db.orders.find(x => x.id === str(req.body.orderId, 40));
  if (o && o.status === "pending") { o.holdUntil = Math.min(o.holdUntil, Date.now() + 2 * 60000); save(true); }
  res.json({ ok: true });
});
app.get("/api/public/order/:id", async (req, res) => {
  const f = await findOrder(String(req.params.id)).catch(() => null);
  if (!f) return res.status(404).json({ error: "Order not found" });
  res.json({ order: publicOrder(f.o) });
});
// feedback after the food is served: a star rating (and an optional comment) for each dish.
// Anything under 3 stars alerts the owner and managers so they can put it right.
app.post("/api/public/feedback", async (req, res) => {
  if (limited("fb" + req.ip, 20)) return res.status(429).json({ error: "Too many tries, please wait a minute." });
  const f = await findOrder(str(req.body.orderId, 40)).catch(() => null), o = f && f.o;
  if (!o || !isLive(o)) return res.status(404).json({ error: "Order not found" });
  if (o.status !== "served" && !(o.tickets || []).some(t => t.status === "served")) return res.status(400).json({ error: "You can rate your food once it has been served" });
  if (o.reviewed) return res.status(409).json({ error: "Thank you — you have already rated this order" });
  const seen = new Set(), list = [];
  for (const r of Array.isArray(req.body.ratings) ? req.body.ratings.slice(0, 50) : []) {
    const dishId = str(r && r.dishId, 40), rating = parseInt(r && r.rating, 10), line = o.items.find(l => l.id === dishId);
    if (!line || seen.has(dishId) || !(rating >= 1 && rating <= 5)) continue;
    seen.add(dishId); list.push({ dishId, name: line.name, rating, comment: str(r.comment, 300) });
  }
  if (!list.length) return res.status(400).json({ error: "Tap the stars to rate at least one dish" });
  const at = Date.now(), day = local().day;
  for (const r of list) {
    db.reviews.push({ id: newId(), orderId: o.id, table: o.table, ...r, at, day });
    const m = db.menu.find(x => x.id === r.dishId);
    if (m) { m.rating = m.rating || { sum: 0, n: 0 }; m.rating.sum += r.rating; m.rating.n++; }
    if (r.rating < 3) {
      db.alerts.push({ id: newId(), at, kind: "rating", dishId: r.dishId, name: r.name, rating: r.rating, comment: r.comment, table: o.table, orderId: o.id, invoiceNo: o.invoiceNo || "", resolved: false });
      audit(null, "low rating", `${r.name}: ${r.rating}★ from table ${o.table}${r.comment ? " — “" + r.comment + "”" : ""}`);
    }
  }
  if (db.reviews.length > 5000) db.reviews.splice(0, db.reviews.length - 5000);
  if (db.alerts.length > 500) db.alerts.splice(0, db.alerts.length - 500);
  o.reviewed = true;
  if (f.data) await writeDay(f.day, f.data).catch(e => console.error("day save:", e.message));
  save(); res.json({ ok: true, low: list.some(r => r.rating < 3) });
});

/* ---- staff accounts: each person has their own PIN ---- */
const pinHash = pin => hmac(db.secret, "pin:" + pin);
const ROLES = ["manager", "kitchen"];
const fails = new Map();
app.post("/api/staff/login", (req, res) => {
  const ip = req.ip, f = fails.get(ip) || { n: 0, until: 0 };
  if (f.until > Date.now()) return res.status(429).json({ error: `Too many wrong PINs. Try again in ${Math.ceil((f.until - Date.now()) / 60000)} min.` });
  const pin = str(req.body.pin, 12);
  let who = null;
  if (pin && OWNER_OK && safeEq(sha(pin), sha(OWNER_PIN))) who = { sub: "owner", role: "owner", name: "Owner" };
  else { const s = db.staff.find(x => x.active && x.pinHash && safeEq(x.pinHash, pinHash(pin))); if (s) who = { sub: s.id, role: s.role, name: s.name }; }
  if (!who) {
    f.n++; if (f.n >= 5) { f.until = Date.now() + 10 * 60000; f.n = 0; audit(null, "login locked", `5 wrong PINs from ${ip}`); save(true); }
    fails.set(ip, f);
    return res.status(401).json({ error: OWNER_OK ? "Wrong PIN" : "Wrong PIN. (Owner login is off until a strong OWNER_PIN — 6 to 8 digits, not 123456 — is set in Render → Environment.)" });
  }
  fails.delete(ip);
  const token = crypto.randomBytes(32).toString("hex");
  db.sessions[sha(token)] = { ...who, exp: Date.now() + 16 * 3600000, seen: Date.now() };
  for (const [k, v] of Object.entries(db.sessions)) if (v.exp < Date.now()) delete db.sessions[k];
  audit(who, "login"); dutyCheck(); save(who.role !== "kitchen");
  res.json({ token, role: who.role, name: who.name });
});
function session(req) {
  const t = String(req.get("authorization") || "").replace(/^Bearer /, "");
  const s = t && db.sessions[sha(t)];
  if (!s || s.exp <= Date.now()) return null;
  s.seen = Date.now();
  return { ...s, key: sha(t) };
}
// owner: everything. manager: dishes on/off + today's stock, specials, reviews, kitchen reassigning, today's bills (cancel & refund).
// kitchen: own station's tickets, dish on/off.
const need = (...roles) => (req, res, next) => {
  const s = session(req);
  if (!s) return res.status(401).json({ error: "Please log in again" });
  if (s.role !== "owner" && !roles.includes(s.role)) return res.status(403).json({ error: "You don't have permission for this" });
  req.who = s; next();
};
app.post("/api/staff/logout", need("manager", "kitchen"), (req, res) => {
  delete db.sessions[req.who.key]; if (req.who.role === "kitchen") audit(req.who, "logout");
  // logging out doesn't end the shift (the manager does that); the cook simply gets no new tickets while logged out
  save(!dutyCheck() && req.who.role !== "kitchen"); res.json({ ok: true });
});
// a staff tab says "still open" (keeps a cook counted as logged in even while a pop-up is open)
app.post("/api/staff/ping", need("manager", "kitchen"), (req, res) => res.json({ ok: true }));
const endSessions = sub => { for (const [k, v] of Object.entries(db.sessions)) if (v.sub === sub) delete db.sessions[k]; };
const stationParam = v => { const x = str(v, 30); return stationIds().includes(x) ? x : ""; };

function checkPin(pin, exceptId) {
  if (!/^\d{4,8}$/.test(pin)) return "PIN must be 4 to 8 digits";
  if (/^(\d)\1+$/.test(pin) || "0123456789".includes(pin) || "9876543210".includes(pin)) return "Choose a less obvious PIN (not 1111 or 1234)";
  if (pin === OWNER_PIN || db.staff.some(s => s.id !== exceptId && s.pinHash === pinHash(pin))) return "Choose a different PIN";
  return "";
}
app.post("/api/staff/staff", need(), (req, res) => {
  const name = str(req.body.name, 30), role = ROLES.includes(req.body.role) ? req.body.role : "kitchen", pin = str(req.body.pin, 8), station = role === "kitchen" ? stationParam(req.body.station) : "";
  if (!name) return res.status(400).json({ error: "Name required" });
  if (db.staff.some(s => s.name.toLowerCase() === name.toLowerCase())) return res.status(400).json({ error: "Someone with this name already exists" });
  const bad = checkPin(pin); if (bad) return res.status(400).json({ error: bad });
  db.staff.push({ id: newId(), name, role, station, pinHash: pinHash(pin), active: true, createdAt: Date.now() });
  audit(req.who, "staff added", `${name} (${role}${station ? ", " + stationName(station) : ""})`); save(); res.json({ ok: true });
});
app.patch("/api/staff/staff/:id", need(), (req, res) => {
  const s = db.staff.find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "Not found" });
  if ("pin" in req.body) {
    const pin = str(req.body.pin, 8), bad = checkPin(pin, s.id); if (bad) return res.status(400).json({ error: bad });
    s.pinHash = pinHash(pin); endSessions(s.id); audit(req.who, "PIN reset", s.name);
  }
  if ("active" in req.body) { s.active = !!req.body.active; endSessions(s.id); audit(req.who, s.active ? "staff enabled" : "staff disabled", s.name); }
  if ("role" in req.body && ROLES.includes(req.body.role)) { s.role = req.body.role; endSessions(s.id); audit(req.who, "role changed", `${s.name} → ${s.role}`); }
  if ("station" in req.body) { s.station = stationParam(req.body.station); audit(req.who, "station changed", `${s.name} → ${s.station ? stationName(s.station) : "all stations"}`); }
  dutyCheck(); save(); res.json({ ok: true });
});
app.delete("/api/staff/staff/:id", need(), (req, res) => {
  const s = db.staff.find(x => x.id === req.params.id);
  if (s) { endSessions(s.id); audit(req.who, "staff removed", s.name); }
  db.staff = db.staff.filter(x => x.id !== req.params.id); dutyCheck(); save(); res.json({ ok: true });
});
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// activity log: today's, or any earlier day's record
app.get("/api/staff/audit", need(), async (req, res) => {
  const day = str(req.query.day, 10);
  if (!day || day === local().day || !DAY_RE.test(day)) return res.json({ day: local().day, audit: db.audit.slice(-500).reverse() });
  const d = await readDay(day).catch(() => null);
  res.json({ day, audit: d ? d.audit.slice(-2000).reverse() : [] });
});
// earlier days, newest first, with what was collected
app.get("/api/staff/days", need(), (req, res) =>
  res.json({ days: Object.entries(db.dayIndex).map(([day, x]) => ({ day, ...x })).sort((a, b) => b.day.localeCompare(a.day)).slice(0, 400) }));
// bills for a date range (today from live data, earlier days from their own records)
app.get("/api/staff/report", need("manager"), async (req, res) => {
  const today = local().day;
  let from = str(req.query.from, 10), to = str(req.query.to, 10);
  if (!DAY_RE.test(from)) from = today; if (!DAY_RE.test(to)) to = from; if (to < from) [from, to] = [to, from];
  if (req.who.role !== "owner") from = to = today;   // past days' sales are for the owner only
  const days = Object.keys(db.dayIndex).filter(d => d >= from && d <= to).sort().slice(-400);
  const orders = [];
  try { for (const d of days) { const data = await readDay(d); if (data) orders.push(...data.orders.filter(o => o.invoiceNo)); } }
  catch (e) { return res.status(503).json({ error: "Couldn't read earlier days — try again" }); }
  const seen = new Set(orders.map(o => o.id));
  for (const o of db.orders) if (o.invoiceNo && !seen.has(o.id) && (o.day || local(o.createdAt).day) >= from && (o.day || local(o.createdAt).day) <= to) orders.push(o);
  res.json({ from, to, orders: orders.sort((a, b) => (a.paidAt || 0) - (b.paidAt || 0)) });
});

app.get("/api/staff/state", need("manager", "kitchen"), (req, res) => {
  const recent = Date.now() - 1000 * 60 * 60 * 24 * 45;
  const kitchen = req.who.role === "kitchen";
  const now = local();
  res.json({ me: { name: req.who.name, role: req.who.role, sub: req.who.sub }, settings: db.settings, now: now.time, today: now.day, tz: TZ, live: LIVE_PAY,
    menu: withStock(db.menu).map(m => ({ ...m, stationId: stationOf(m), rating: ratingOf(m), offer: publicOffer(m, now) })), tables: kitchen ? [] : db.tables,
    staff: db.staff.map(s => ({ id: s.id, name: s.name, role: s.role, active: s.active, hasPin: !!s.pinHash, active_orders: activeFor(s.name),
      station: s.station || "", loggedIn: loggedIn(s.id), onDuty: onDuty(s) })),
    orders: db.orders.filter(o => (o.paid || o.status === "pending") && (!o.closed || o.createdAt > recent))
      .map(o => kitchen ? { id: o.id, table: o.table, items: o.items, note: o.note, status: o.status, cook: o.cook, createdAt: o.createdAt, paid: o.paid, closed: o.closed, tickets: o.tickets } : o),
    offers: kitchen ? [] : db.offers.filter(f => f.day >= now.day).map(f => ({ ...f, live: offerLive(f, now), dish: (db.menu.find(m => m.id === f.dishId) || {}).name || "(deleted dish)" })),
    alerts: kitchen ? [] : db.alerts.filter(a => !a.resolved || a.at > Date.now() - 7 * 864e5).slice(-100).reverse(),
    reviews: kitchen ? [] : db.reviews.slice(-200).reverse() });
});

// settings (owner only)
app.put("/api/staff/settings", need(), (req, res) => {
  const b = req.body || {}, baseUrl = str(b.baseUrl, 300), gstin = str(b.gstin, 15).toUpperCase();
  if (gstin && !GSTIN_RE.test(gstin)) return res.status(400).json({ error: "Your GSTIN doesn't look right (15 characters, e.g. 29ABCDE1234F1Z5)" });
  db.settings = { ...db.settings, name: str(b.name, 40) || "My Restaurant", legalName: str(b.legalName, 80), address: str(b.address, 200),
    gstin, fssai: str(b.fssai, 20), phone: str(b.phone, 20), taxPct: Math.min(28, Math.max(0, Number(b.taxPct) || 0)),
    pricesIncludeTax: !!b.pricesIncludeTax, invoicePrefix: str(b.invoicePrefix, 10).replace(/[^A-Za-z0-9-]/g, "") || "INV",
    baseUrl: /^https?:\/\//.test(baseUrl) ? baseUrl : "",
    autoFreeMins: "autoFreeMins" in b ? Math.min(600, Math.max(0, parseInt(b.autoFreeMins, 10) || 0)) : (db.settings.autoFreeMins ?? 45) };
  audit(req.who, "settings changed"); save(); res.json({ ok: true });
});

// kitchen stations (Veg kitchen, Non-veg kitchen, Desserts & ice cream …)
app.put("/api/staff/stations", need(), (req, res) => {
  const old = db.settings.stations || [], names = new Set(), list = [];
  for (const x of Array.isArray(req.body.stations) ? req.body.stations.slice(0, 8) : []) {
    const name = str(x && x.name, 30); if (!name || names.has(name.toLowerCase())) continue; names.add(name.toLowerCase());
    const id = old.some(o => o.id === x.id) ? x.id : newId().slice(0, 8); list.push({ id, name });
  }
  if (!list.length) return res.status(400).json({ error: "Keep at least one kitchen station" });
  db.settings.stations = list;
  const ids = list.map(x => x.id);
  for (const st of db.staff) if (st.station && !ids.includes(st.station)) st.station = "";
  for (const m of db.menu) if (m.station && !ids.includes(m.station)) m.station = "";
  audit(req.who, "kitchen stations changed", list.map(x => x.name).join(", ")); dutyCheck(); save(); res.json({ ok: true });
});
// today's specials: a discount on a dish for one day, optionally only between two times
app.post("/api/staff/offers", need("manager"), (req, res) => {
  const b = req.body || {}, m = db.menu.find(x => x.id === str(b.dishId, 40));
  if (!m) return res.status(400).json({ error: "Choose a dish" });
  const type = b.type === "price" ? "price" : "pct", value = round2(Number(b.value));
  if (type === "pct" && !(value >= 1 && value <= 90)) return res.status(400).json({ error: "Discount must be between 1% and 90%" });
  if (type === "price" && (m.variants || []).length) return res.status(400).json({ error: "This dish has sizes — use a % discount instead" });
  if (type === "price" && !(value > 0 && value < m.price)) return res.status(400).json({ error: `Special price must be less than the normal price (${m.price})` });
  const today = local().day, day = DAY_RE.test(str(b.day, 10)) ? str(b.day, 10) : today;
  if (day < today) return res.status(400).json({ error: "Pick today or a later date" });
  const from = toMin(b.from) !== null ? str(b.from, 5) : "", to = toMin(b.to) !== null ? str(b.to, 5) : "";
  const f = { id: newId(), dishId: m.id, type, value, day, from: from && to ? from : "", to: from && to ? to : "", active: true, createdAt: Date.now(),
    title: str(b.title, 40) || (type === "pct" ? `${value}% off ${m.name}` : `${m.name} at ₹${value}`) };
  db.offers.push(f); audit(req.who, "special added", `${f.title} (${day}${f.from ? " " + f.from + "–" + f.to : ""})`); save(); res.json({ ok: true, id: f.id });
});
app.patch("/api/staff/offers/:id", need("manager"), (req, res) => {
  const f = db.offers.find(x => x.id === req.params.id); if (!f) return res.status(404).json({ error: "Not found" });
  if ("active" in req.body) { f.active = !!req.body.active; audit(req.who, f.active ? "special switched on" : "special switched off", f.title); }
  save(); res.json({ ok: true });
});
app.delete("/api/staff/offers/:id", need("manager"), (req, res) => {
  const f = db.offers.find(x => x.id === req.params.id); if (f) audit(req.who, "special removed", f.title);
  db.offers = db.offers.filter(x => x.id !== req.params.id); save(); res.json({ ok: true });
});
// low ratings: the owner or a manager marks them handled
app.patch("/api/staff/alerts/:id", need("manager"), (req, res) => {
  const a = db.alerts.find(x => x.id === req.params.id); if (!a) return res.status(404).json({ error: "Not found" });
  a.resolved = req.body.resolved !== false; a.handledBy = req.who.name; a.handledAt = Date.now(); a.handledNote = str(req.body.note, 200);
  audit(req.who, a.resolved ? "low rating handled" : "low rating reopened", `${a.name} ${a.rating}★ table ${a.table}${a.handledNote ? " — " + a.handledNote : ""}`); save(); res.json({ ok: true });
});

// tables
app.post("/api/staff/tables", need(), (req, res) => {
  const number = parseInt(req.body.number, 10);
  if (!(number > 0 && number < 10000)) return res.status(400).json({ error: "Invalid table number" });
  if (!db.tables.some(t => t.number === number)) { db.tables.push({ id: "t" + number, number, code: tableCode(), createdAt: Date.now() }); audit(req.who, "table added", number); save(); }
  res.json({ ok: true });
});
// staff opening a table by number in their own browser (e.g. typing #table-5): give them the real link.
// the owner can open a table that doesn't exist yet — it is created; a manager only opens existing tables.
app.get("/api/staff/table-link/:n", need(), (req, res) => {
  const n = parseInt(req.params.n, 10); if (!(n > 0 && n < 10000)) return res.status(400).json({ error: "Invalid table number" });
  let t = db.tables.find(x => x.number === n);
  if (!t && req.who.role === "owner") { t = { id: "t" + n, number: n, code: tableCode(), createdAt: Date.now() }; db.tables.push(t); audit(req.who, "table added", n); save(); }
  if (!t) return res.status(404).json({ error: `Table ${n} isn't set up yet — ask the owner to add it.` });
  res.json({ code: t.code });
});
// a QR link was shared or photographed: give the table a new code (the old QR stops working — print the new one)
app.post("/api/staff/tables/:id/code", need(), (req, res) => {
  const t = db.tables.find(x => x.id === req.params.id); if (!t) return res.status(404).json({ error: "Not found" });
  t.code = tableCode(); audit(req.who, "table code changed", `Table ${t.number} — old QR no longer works`); save(); res.json({ ok: true });
});
app.delete("/api/staff/tables/:id", need(), (req, res) => {
  audit(req.who, "table removed", req.params.id); db.tables = db.tables.filter(t => t.id !== req.params.id); save(); res.json({ ok: true });
});

// menu
function pairs(list) {
  return (Array.isArray(list) ? list : []).slice(0, 12).map(p => ({ name: str(p.name, 30), price: round2(Number(p.price)) }))
    .filter(p => p.name && p.price >= 0 && Number.isFinite(p.price));
}
function names(obj) {
  const out = {}; for (const [k, v] of Object.entries(obj && typeof obj === "object" ? obj : {})) if (/^[a-z]{2}$/.test(k) && str(v, 60)) out[k] = str(v, 60);
  return out;
}
function dishFields(b, m = {}) {
  const from = toMin(b.from) !== null ? str(b.from, 5) : "", to = toMin(b.to) !== null ? str(b.to, 5) : "";
  const n = parseInt(b.dailyLimit, 10), variants = pairs(b.variants);
  const sections = (Array.isArray(b.sections) ? b.sections : []).map(x => str(x, 30)).filter(Boolean).slice(0, 8);
  return { name: str(b.name, 60) || m.name, names: names(b.names), category: str(b.category, 30) || "Other", veg: !!b.veg, sections, station: stationParam(b.station),
    price: variants.length ? Math.min(...variants.map(v => v.price)) : round2(Number(b.price)),
    variants, addons: pairs(b.addons), from: from && to ? from : "", to: from && to ? to : "", dailyLimit: n >= 0 ? n : null };
}
app.post("/api/staff/menu", need(), (req, res) => {
  const d = dishFields(req.body);
  if (!d.name || !(d.price >= 0)) return res.status(400).json({ error: "Name and price are required" });
  const id = newId();
  db.menu.push({ id, available: true, onMenu: req.body.onMenu !== false, ...d }); audit(req.who, "dish added", d.name); save(); res.json({ ok: true, id });
});
// add many dishes at once (pasted list); they go to the dish library, or straight onto the menu
app.post("/api/staff/menu/bulk", need(), (req, res) => {
  let added = 0, dup = 0, bad = 0;
  for (const b of Array.isArray(req.body.dishes) ? req.body.dishes.slice(0, 300) : []) {
    const d = dishFields(b);
    if (!d.name || !(d.price >= 0)) { bad++; continue; }
    if (db.menu.some(m => m.name.toLowerCase() === d.name.toLowerCase())) { dup++; continue; }
    db.menu.push({ id: newId(), available: true, onMenu: !!req.body.onMenu, ...d }); added++;
  }
  audit(req.who, "dishes added in bulk", `${added} added`); save(); res.json({ added, dup, bad });
});
// meal times (Breakfast 07:00–11:00 …); a meal with no times is served all day
app.put("/api/staff/sections", need(), (req, res) => {
  const list = (Array.isArray(req.body.sections) ? req.body.sections : []).slice(0, 12).map(x => {
    const name = str(x.name, 30), from = toMin(x.from) !== null ? str(x.from, 5) : "", to = toMin(x.to) !== null ? str(x.to, 5) : "";
    return { name, from: from && to ? from : "", to: from && to ? to : "" };
  }).filter(x => x.name);
  if (!list.length) return res.status(400).json({ error: "Add at least one meal" });
  db.settings.sections = list; audit(req.who, "meal times changed", list.map(x => `${x.name} ${x.from || "all day"}${x.to ? "–" + x.to : ""}`).join(", "));
  save(); res.json({ ok: true });
});
// add the full starter menu to an existing restaurant (skips dishes that already exist; fills in meal + picture for old ones)
app.post("/api/staff/menu/starter", need(), (req, res) => {
  let added = 0, updated = 0;
  STARTER.dishes.forEach((d, i) => {
    const old = db.menu.find(m => m.name.toLowerCase() === d.name.toLowerCase());
    if (old) { if (!old.sections || !old.sections.length) { old.sections = d.sections; old.category = d.category; updated++; } if (!old.photo) old.photo = d.photo; return; }
    db.menu.push({ ...starterDish(d, i), id: newId(), onMenu: req.body.onMenu !== false }); added++;
  });
  for (const x of STARTER.sections) if (!db.settings.sections.some(s => s.name === x.name)) db.settings.sections.push(x);
  audit(req.who, "starter menu loaded", `${added} added, ${updated} updated`); save(); res.json({ added, updated });
});
// start of day: switch every dish on the menu back on
app.post("/api/staff/menu/all-on", need("manager"), (req, res) => {
  let n = 0; for (const m of db.menu) if (m.onMenu !== false && m.available === false) { m.available = true; n++; }
  audit(req.who, "all dishes switched on", n); save(); res.json({ ok: true, n });
});
// food photos: uploaded by the restaurant, already resized on the phone/computer
const removePhoto = m => {
  if (!m || !m.photo) return;
  const name = path.basename(m.photo), own = m.photo.startsWith("/photos/");
  delete m.photo; if (!own) return;
  if (pool) pool.query("DELETE FROM tabletap_photos WHERE name = $1", [name]).catch(e => console.error("photo delete:", e.message));
  else { try { fs.unlinkSync(path.join(PHOTO_DIR, name)); } catch {} }
};
app.post("/api/staff/menu/:id/photo", express.json({ limit: "4mb" }), need(), async (req, res) => {
  const m = db.menu.find(x => x.id === req.params.id);
  if (!m) return res.status(404).json({ error: "Dish not found" });
  const mt = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.data || ""));
  if (!mt) return res.status(400).json({ error: "Please choose a JPG, PNG or WebP photo" });
  const buf = Buffer.from(mt[2], "base64");
  const ok = (buf[0] === 0xff && buf[1] === 0xd8) || buf.slice(0, 4).toString("hex") === "89504e47" || (buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP");
  if (!ok || buf.length > 2.5 * 1024 * 1024) return res.status(400).json({ error: "This photo can't be used — try another one" });
  removePhoto(m);
  const file = `${m.id}-${newId()}.${mt[1] === "jpeg" ? "jpg" : mt[1]}`;
  try {
    if (pool) await pool.query("INSERT INTO tabletap_photos (name, mime, data) VALUES ($1, $2, $3)", [file, "image/" + mt[1], buf]);
    else fs.writeFileSync(path.join(PHOTO_DIR, file), buf);
  } catch (e) { console.error("photo save:", e.message); return res.status(500).json({ error: "Couldn't save the photo — try again" }); }
  m.photo = "/photos/" + file; audit(req.who, "photo added", m.name); save(); res.json({ ok: true, photo: m.photo });
});
app.delete("/api/staff/menu/:id/photo", need(), (req, res) => {
  const m = db.menu.find(x => x.id === req.params.id); removePhoto(m); if (m) audit(req.who, "photo removed", m.name); save(); res.json({ ok: true });
});
// kitchen may only switch a dish on/off ("batter finished")
app.patch("/api/staff/menu/:id", need("manager", "kitchen"), (req, res) => {
  const m = db.menu.find(x => x.id === req.params.id);
  if (!m) return res.status(404).json({ error: "Not found" });
  const b = req.body || {};
  if (req.who.role === "kitchen" && Object.keys(b).some(k => k !== "available")) return res.status(403).json({ error: "Only a manager can edit dishes" });
  if (req.who.role === "manager" && Object.keys(b).some(k => k !== "available" && k !== "dailyLimit")) return res.status(403).json({ error: "Only the owner can change dishes and prices" });
  if (req.who.role === "kitchen" && m.onMenu === false) return res.status(403).json({ error: "This dish isn't on the menu" });
  if ("available" in b) { m.available = !!b.available; audit(req.who, m.available ? "dish on" : "dish off", m.name); }
  if ("dailyLimit" in b && !("name" in b)) { const n = parseInt(b.dailyLimit, 10); m.dailyLimit = n >= 0 ? n : null; audit(req.who, "today's stock set", `${m.name}: ${m.dailyLimit === null ? "no limit" : m.dailyLimit}`); }
  if ("onMenu" in b) { m.onMenu = !!b.onMenu; if (m.onMenu) m.available = true; audit(req.who, m.onMenu ? "added to menu" : "moved to library", m.name); }
  if ("name" in b) { const d = dishFields(b, m); if (!(d.price >= 0)) return res.status(400).json({ error: "Price required" }); Object.assign(m, d); audit(req.who, "dish edited", m.name); }
  save(); res.json({ ok: true });
});
app.delete("/api/staff/menu/:id", need(), (req, res) => {
  const m = db.menu.find(x => x.id === req.params.id); if (m) { audit(req.who, "dish deleted", m.name); removePhoto(m); }
  db.menu = db.menu.filter(x => x.id !== req.params.id); save(); res.json({ ok: true });
});

// orders
const FLOW = { new: ["preparing"], assigned: ["preparing"], preparing: ["ready"], ready: ["served"] };
app.patch("/api/staff/orders/:id", need("manager", "kitchen"), async (req, res) => {
  const o = db.orders.find(x => x.id === req.params.id);
  if (!o || !o.paid) return res.status(404).json({ error: "Not found" });
  const b = req.body || {};
  if (b.cancel === true) {
    if (req.who.role === "kitchen") return res.status(403).json({ error: "Only a manager can cancel orders" });
    if (["served", "cancelled", "refunded"].includes(o.status)) return res.status(400).json({ error: "This order can't be cancelled" });
    o.status = "cancelled"; o.cancelledAt = Date.now(); o.cancelReason = str(b.reason, 100);
    audit(req.who, "order cancelled", `${o.invoiceNo} table ${o.table} ₹${o.total}`);
    await refund(o, req.who); save(); return res.json({ ok: true, refundStatus: o.refundStatus });
  }
  if (b.retryRefund === true && o.refundStatus === "failed" && req.who.role !== "kitchen") { await refund(o, req.who); save(); return res.json({ ok: true, refundStatus: o.refundStatus }); }
  if (["cancelled", "refunded"].includes(o.status)) return res.status(400).json({ error: "This order was cancelled" });
  if (!o.tickets || !o.tickets.length) buildTickets(o, { cook: o.cook, status: RANK[o.status] !== undefined ? o.status : "new" });
  // one station's ticket (ticket: 0, 1 …), or every ticket of the order when none is given
  const one = b.ticket !== undefined && b.ticket !== null && b.ticket !== "";
  const idx = one ? [parseInt(b.ticket, 10)] : o.tickets.map((_, i) => i);
  if (one && !o.tickets[idx[0]]) return res.status(400).json({ error: "Unknown ticket" });
  const tag = i => `Table ${o.table} #${o.id.slice(-4).toUpperCase()} ${stationName(o.tickets[i].station)}`;
  // a cook works on their own station's tickets (a cook set to "all stations" can work on any)
  const me = req.who.role === "kitchen" ? db.staff.find(x => x.id === req.who.sub) : null;
  if (me && b.status && !onDuty(me)) return res.status(403).json({ error: "Your PIN is switched off — ask the owner." });
  // a cook only moves their own tickets — or picks up a free ticket at their station (it becomes theirs)
  const atMyStation = tk => !me.station || me.station === tk.station;
  const mayWork = tk => !me || tk.cook === me.name || (!tk.cook && atMyStation(tk)) || (b.status === "served" && atMyStation(tk));
  if ("cook" in b) {
    // only the owner or a manager decides who cooks; cooks can't move tickets onto or off each other
    if (req.who.role === "kitchen") return res.status(403).json({ error: "Only a manager can change the cook" });
    const cook = str(b.cook, 30); let changed = 0;
    for (const i of idx) {
      const tk = o.tickets[i]; if (!one && RANK[tk.status] >= 3) continue;
      const c = cook && db.staff.find(x => x.name === cook && onDuty(x));
      if (cook && !c) { if (one) return res.status(400).json({ error: `${cook} isn't on duty (not on shift)` }); continue; }
      // any cook on duty may be given a ticket — from another station only as an emergency, and the log says so
      const away = c && c.station && c.station !== tk.station;
      if (cook !== (tk.cook || "")) { audit(req.who, "cook changed", `${tag(i)}: ${tk.cook || "unassigned"} → ${cook || "unassigned"}${away ? " (emergency, from " + stationName(c.station) + ")" : ""}`); changed++; }
      tk.cook = cook; if (["new", "assigned"].includes(tk.status)) tk.status = cook ? "assigned" : "new";
    }
    if (!changed && cook && !one && !o.tickets.some(tk => tk.cook === cook)) return res.status(400).json({ error: `${cook} isn't on duty for this order` });
  }
  if (b.status) {
    const targets = idx.filter(i => (FLOW[o.tickets[i].status] || []).includes(b.status) && mayWork(o.tickets[i]));
    if (!targets.length) { const tk = one && o.tickets[idx[0]];
      return res.status(tk && !mayWork(tk) ? 403 : 400).json({ error: tk && !mayWork(tk) ? (tk.cook ? `This ticket is ${tk.cook}'s — ask a manager to give it to you` : "This ticket belongs to another station") : "Can't move order to " + b.status }); }
    for (const i of targets) {
      const tk = o.tickets[i]; tk.status = b.status; tk[b.status + "At"] = Date.now();
      if (b.status === "preparing" && !tk.cook && me) tk.cook = me.name;     // the cook who starts it owns it
      if (b.status === "served") tk.servedBy = req.who.name;
    }
    if (b.status === "served") o.servedBy = req.who.name;
  }
  syncOrder(o); save(); res.json({ ok: true, status: o.status });
});
app.post("/api/staff/close-table/:n", need(), (req, res) => {
  const n = parseInt(req.params.n, 10);
  db.orders.filter(o => o.table === n && !o.closed && o.paid).forEach(o => { o.closed = true; o.closedAt = Date.now(); });
  audit(req.who, "table closed", n); save(); res.json({ ok: true });
});

/* ---------------- a fresh start every day ---------------- */
// Finished orders and the activity log of earlier days move into that day's own record
// (days/2026-12-07.json, or one database row per day). Today's screens start clean;
// earlier days stay available in Billing and the Activity log, and old bills still open.
async function readDay(day) {
  if (!DAY_RE.test(day)) return null;
  if (pool) { const r = await pool.query("SELECT data FROM tabletap_days WHERE day = $1", [day]); return r.rows[0] ? r.rows[0].data : null; }
  try { return JSON.parse(fs.readFileSync(path.join(DAY_DIR, day + ".json"), "utf8")); } catch { return null; }
}
async function writeDay(day, data) {
  if (pool) return pool.query("INSERT INTO tabletap_days (day, data, updated_at) VALUES ($1, $2, now()) ON CONFLICT (day) DO UPDATE SET data = EXCLUDED.data, updated_at = now()", [day, JSON.stringify(data)]);
  const file = path.join(DAY_DIR, day + ".json"), tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1)); fs.renameSync(tmp, file);
}
const daySummary = orders => {
  const ok = orders.filter(o => o.invoiceNo && isLive(o));
  return { orders: ok.length, total: round2(ok.reduce((a, o) => a + o.total, 0)), cancelled: orders.filter(o => o.invoiceNo && !isLive(o)).length, test: ok.some(o => o.paidVia === "test") };
};
// an order from an earlier day is finished once it's served, cancelled, expired or its table was freed
const stillOpen = o => o.status === "pending" || o.refundStatus === "failed" || (isLive(o) && !o.closed && RANK[o.status] < 4 && Date.now() - o.createdAt < 36 * 3600000);
let rolling = false;
async function rollover() {
  if (rolling || !ready) return; rolling = true;
  try {
    const today = local().day, byDay = new Map(), put = (d, k, x) => { if (!byDay.has(d)) byDay.set(d, { orders: [], audit: [], attendance: [] }); byDay.get(d)[k].push(x); };
    for (const o of db.orders) { const d = o.day || local(o.createdAt).day; if (d < today && !stillOpen(o)) put(d, "orders", o); }
    for (const a of db.audit) { const d = local(a.at).day; if (d < today) put(d, "audit", a); }
    for (const a of db.attendance) if (a.day < today && a.out) put(a.day, "attendance", a);
    if (!byDay.size) return;
    const doneOrders = new Set(), doneAudit = new Set(), doneAtt = new Set();
    for (const [day, add] of [...byDay].sort()) {
      const rec = (await readDay(day)) || { day, orders: [], audit: [] };
      const ids = new Set(add.orders.map(o => o.id));
      rec.orders = rec.orders.filter(o => !ids.has(o.id)).concat(add.orders.map(o => ({ ...o, closed: true, closedAt: o.closedAt || Date.now() })));
      const key = a => a.at + "|" + a.who + "|" + a.action + "|" + a.detail, have = new Set(rec.audit.map(key));
      rec.audit = rec.audit.concat(add.audit.filter(a => !have.has(key(a)))).sort((a, b) => a.at - b.at);
      const aid = new Set(add.attendance.map(a => a.id));
      rec.attendance = (rec.attendance || []).filter(a => !aid.has(a.id)).concat(add.attendance);
      rec.summary = daySummary(rec.orders);
      await writeDay(day, rec);
      db.dayIndex[day] = rec.summary;
      for (const o of add.orders) { db.orderDays[o.id] = day; doneOrders.add(o); }
      for (const a of add.audit) doneAudit.add(a);
      for (const a of add.attendance) doneAtt.add(a);
    }
    db.orders = db.orders.filter(o => !doneOrders.has(o));
    db.audit = db.audit.filter(a => !doneAudit.has(a));
    db.attendance = db.attendance.filter(a => !doneAtt.has(a));
    // specials from more than a week ago are no longer needed
    const weekAgo = local(Date.now() - 7 * 864e5).day; db.offers = db.offers.filter(f => f.day >= weekAgo);
    console.log(`New day: ${doneOrders.size} orders and ${doneAudit.size} log entries moved to ${[...byDay.keys()].join(", ")}`);
    save();
  } catch (e) { console.error("day records:", e.message); }   // try again next minute; nothing is lost
  finally { rolling = false; }
}
// a table whose food has all been served is freed by itself after a while (Business settings), so the next guests start clean
function autoFree() {
  const mins = Number(db.settings.autoFreeMins); if (!(mins > 0)) return false;
  const byT = new Map(), now = Date.now(); let n = 0;
  for (const o of db.orders) if (!o.closed && (o.paid || o.status === "pending")) { if (!byT.has(o.table)) byT.set(o.table, []); byT.get(o.table).push(o); }
  for (const [t, os] of byT) {
    if (os.some(o => o.status === "pending" || (isLive(o) && RANK[o.status] < 4))) continue;      // still cooking or paying
    const last = Math.max(...os.map(o => Math.max(o.createdAt, o.cancelledAt || 0, ...(o.tickets || []).map(k => k.servedAt || 0))));
    if (now - last < mins * 60000) continue;
    for (const o of os) if (o.paid) { o.closed = true; o.closedAt = now; o.autoFreed = true; }
    audit(null, "table freed automatically", `Table ${t}, ${mins} min after everything was served`); n++;
  }
  return n > 0;
}
// every minute: start a new day when the date changes, keep tickets with cooks on duty, free finished tables
setInterval(() => { const a = dutyCheck(), b = autoFree(); if (a || b) save(); rollover().catch(() => {}); }, 60000);

async function boot() {
  for (let attempt = 1; ; attempt++) {
    try { const saved = await loadData(); if (saved) db = { ...EMPTY(), ...saved }; break; }
    catch (e) { if (attempt >= 10) throw e; console.error(`database not ready (${e.message}), retrying…`); await new Promise(r => setTimeout(r, 3000)); }
  }
  // upgrade data from older versions
  db.staff = db.staff.map(s => ({ role: "kitchen", active: true, createdAt: Date.now(), ...s }));
  db.menu = db.menu.map(m => ({ variants: [], addons: [], names: {}, sections: [], ...m }));
  if (!Array.isArray(db.settings.sections)) db.settings.sections = STARTER.sections;
  if (!Array.isArray(db.settings.stations) || !db.settings.stations.length) db.settings.stations = DEFAULT_STATIONS();
  for (const k of ["offers", "reviews", "alerts", "attendance"]) if (!Array.isArray(db[k])) db[k] = [];
  for (const t of db.tables) if (!t.code) t.code = tableCode();               // tables from before secret codes
  if (db.settings.autoFreeMins === undefined) db.settings.autoFreeMins = 45;
  for (const k of ["dayIndex", "orderDays"]) if (!db[k] || typeof db[k] !== "object") db[k] = {};
  // orders from before kitchen stations: give them tickets, keeping their cook and progress
  for (const o of db.orders) if (isLive(o) && !o.tickets) buildTickets(o, { cook: o.cook, status: RANK[o.status] !== undefined ? o.status : "new" });
  ready = true; save(true);
  await rollover();
  app.listen(PORT, () => console.log(`TableTap running on port ${PORT} · open http://localhost:${PORT} · data: ${pool ? "PostgreSQL" : DATA_FILE} · payments: ${LIVE_PAY ? "Razorpay" : "OFF (test mode)"}`))
    .on("error", e => {
      if (e.code === "EADDRINUSE") {
        console.error(`\nPort ${PORT} is already in use — TableTap (or another app) is already running.\n` +
          `  • Close the other TableTap window (Ctrl + C there), then run npm start again, or\n` +
          `  • start this one on another port:  PowerShell: $env:PORT=3001; npm start   ·   Mac/Linux: PORT=3001 npm start\n`);
        process.exit(1);
      }
      throw e;
    });
  reconcile().catch(() => {});
}
boot().catch(e => { console.error("Could not start:", e.message); process.exit(1); });
