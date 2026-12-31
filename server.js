// Tinhmk auto Robux: ABA PayWay QR (sandbox by default) -> buysellrobux delivery,
// with Firebase orders/balance, Bakong legacy reconciliation, anti-spam and live stock.
require('dotenv').config();
const crypto = require('crypto');
const net = require('net');
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const QRCode = require('qrcode');
const { BakongKHQR, khqrData, IndividualInfo } = require('bakong-khqr');

const E = process.env;
// Keep the API alive on stray async errors: a crash/restart shows up to mobile users as 502/503.
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', (e && e.stack) || e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', (e && e.stack) || e));
admin.initializeApp({ projectId: E.FIREBASE_PROJECT_ID || 'buymk-data' });
const db = admin.firestore();
const FV = admin.firestore.FieldValue;
const app = express();
app.set('trust proxy', E.TRUST_PROXY === '1' ? 1 : false);
const isIp = (s) => !!s && net.isIP(String(s).trim()) !== 0;
// Real visitor IP. Cloudflare sits in front of Render, so req.ip can be the Cloudflare edge IP
// (which made every visitor share one rate-limit counter and caused random 429s).
// Cloudflare always sets CF-Connecting-IP to the visitor; True-Client-IP is a fallback.
function clientIp(req) {
  if (E.TRUST_PROXY === '1') {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (isIp(cf)) return cf;
    const tc = String(req.headers['true-client-ip'] || '').trim();
    if (isIp(tc)) return tc;
  }
  return String(req.ip || (req.socket && req.socket.remoteAddress) || '');
}
app.use(express.json({ limit: '20kb' }));
const ALLOWED_ORIGINS = (E.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/$/, '').toLowerCase()).filter(Boolean);
for (const o of [...ALLOWED_ORIGINS]) { // also accept the www / non-www twin of each configured site
  try {
    const u = new URL(o);
    const twin = u.hostname.startsWith('www.') ? u.origin.replace('://www.', '://') : u.origin.replace('://', '://www.');
    if (!ALLOWED_ORIGINS.includes(twin)) ALLOWED_ORIGINS.push(twin);
  } catch (_) {}
}
app.use(cors({ origin: (origin, cb) => { if (!origin) return cb(null, true); cb(null, ALLOWED_ORIGINS.includes(String(origin).replace(/\/$/, '').toLowerCase()) ? origin : false); } }));

const WINDOW_MS = (Number(E.PAY_WINDOW_MINUTES) || 10) * 60 * 1000;
const MIN_RATE = Number(E.MIN_USD_PER_ROBUX || 0.0085); // fallback only when config/prices is missing
const SUPPLIER_URL = 'https://buysellrobux.com/api/v1/robux/orders';
const REF_PTS = 25, REF_MAX = 5, DAILY_PTS = 10;
const DEFAULT_TIERS = [[50, .55], [100, .95], [200, 1.89], [300, 2.69], [400, 3.59], [500, 4.49], [600, 5.39], [700, 6.29], [800, 7.19], [1000, 8.99]];
const bgBudgetUsed = () => limited('bg:global', Number(E.BAKONG_BG_CHECKS_PER_HOUR || 30), 3600e3);
const bad = (m, status = 400, extra) => Object.assign(new Error(m), { status }, extra ? { extra } : {});
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ error: e.message, ...(e.extra || {}) });
  console.error(e); res.status(500).json({ error: 'Server error' });
});
const qrImg = (s) => QRCode.toDataURL(s, { width: 520, margin: 1 });
const robuxOf = (o) => (o.items || []).reduce((s, i) => s + Number(i.key) * Number(i.qty), 0);
const ipHash = (req) => crypto.createHash('sha256').update(clientIp(req) + (E.IP_SALT || '')).digest('hex').slice(0, 16);
const GUEST_MAX_ROBUX = Number(E.GUEST_MAX_ROBUX || 5000);            // max Robux per guest order
const GUEST_PAID_PER_HOUR = Number(E.GUEST_PAID_PER_HOUR || 3);        // paid guest orders per network per hour
const GUEST_MAX_SESSIONS = Number(E.GUEST_MAX_SESSIONS_PER_IP || 5);   // guest sessions per network per day
const guestSessions = new Map();
setInterval(() => { const n = Date.now(); for (const [ip, m] of guestSessions) { for (const [u, t] of m) if (n - t > 24 * 3600e3) m.delete(u); if (!m.size) guestSessions.delete(ip); } }, 600e3).unref();
const member = (req, res, next) => (req.guest ? res.status(403).json({ error: 'Please sign in to use this feature' }) : next());
const maskName = (n) => { n = String(n || ''); return n.length <= 2 ? (n[0] || '?') + '***' : n.slice(0, 2) + '***'; };
const todayKey = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10); // Cambodia day

// ---------- anti-spam ----------
const hits = new Map();
// Returns 0 when allowed (and records the hit), or the seconds to wait when the limit is reached.
function limitedWait(key, max, ms) {
  const now = Date.now(), a = (hits.get(key) || []).filter((t) => now - t < ms);
  if (a.length >= max) { hits.set(key, a); return Math.max(1, Math.ceil((ms - (now - a[0])) / 1000)); }
  a.push(now); hits.set(key, a); return 0;
}
function limited(key, max, ms) { return limitedWait(key, max, ms) > 0; }
setInterval(() => { const n = Date.now(); for (const [k, a] of hits) if (!a.some((t) => n - t < 3600e3)) hits.delete(k); }, 600e3).unref();

// QR generation is UNLIMITED: making, re-making or abandoning QRs never counts toward any limit.
// Only a short flood-guard gap (not a limit) protects the server.
// The real limit counts ONLY successfully PAID orders / top-ups.
const paidHits = new Map();
const PAID_PER_HOUR = Number(E.LIMIT_PAID_PER_HOUR || 6);
const paidRecent = (k) => { const a = (paidHits.get(k) || []).filter((t) => Date.now() - t < 3600e3); paidHits.set(k, a); return a; };
function markPaid(uid, scope) { hits.delete(`qr:${uid}`); const k = `${scope}:${uid}`; const a = paidRecent(k); a.push(Date.now()); paidHits.set(k, a); }
function slowDown(key, gapFor) {
  const a = (hits.get(key) || []).filter((t) => Date.now() - t < 3600e3); hits.set(key, a);
  const gap = gapFor(a.length), wait = gap - (Date.now() - (a[a.length - 1] || 0));
  if (wait > 0) throw bad(`Please wait ${Math.ceil(wait / 1000)}s before making another QR.`, 429);
}
function guardNew(req, scope) {
  const uid = req.user.uid, ip = clientIp(req);
  if (req.guest) {   // stricter, network-based limits for guests (they have no account to trace)
    const ih = ipHash(req), now = Date.now(), sess = guestSessions.get(ih) || new Map();
    if (!sess.has(uid) && sess.size >= GUEST_MAX_SESSIONS) throw bad('Too many guest sessions from this network. Please sign in to continue.', 429);
    slowDown(`gq:ip:${ih}`, (n) => (n < 5 ? 5000 : n < 10 ? 30000 : 120000));
    if (paidRecent(`gorder:${ih}`).length >= GUEST_PAID_PER_HOUR) throw bad('Too many guest purchases from this network. Please sign in to continue.', 429);
    sess.set(uid, now); guestSessions.set(ih, sess); hits.get(`gq:ip:${ih}`).push(now);
  }
  // Unlimited QRs, but the more UNPAID QRs someone makes in an hour, the longer the pause between new ones.
  // (Never a hard block; paying successfully resets the user's counter.)
  slowDown(`qr:${uid}`, (n) => (n < 8 ? 3000 : n < 16 ? 10000 : n < 30 ? 30000 : 60000));
  slowDown(`qr:ip:${ip}`, (n) => (n < 30 ? 0 : n < 60 ? 10000 : 30000));
  if (paidRecent(`${scope}:${uid}`).length >= PAID_PER_HOUR) throw bad('You reached the hourly limit of completed payments. Please try again later.', 429);
  hits.get(`qr:${uid}`).push(Date.now());
  const ipa = hits.get(`qr:ip:${ip}`) || []; ipa.push(Date.now()); hits.set(`qr:ip:${ip}`, ipa);
}
const pollLimit = (req) => { const wait = limitedWait(`poll:${clientIp(req)}`, 150, 60000); if (wait) throw bad('Too many requests', 429, { retryAfter: wait }); };

async function auth(req, res, next) {
  try {
    const t = (req.headers.authorization || '').replace(/^Bearer /, '');
    req.user = await admin.auth().verifyIdToken(t);
    req.guest = req.user.firebase?.sign_in_provider === 'anonymous';
    if (req.guest) req.user.email = '';
    else if (!req.user.email) throw new Error('no email');
    req.user.guest = req.guest;
  } catch { return res.status(401).json({ error: 'Please sign in again' }); }
  // Firebase App Check: set ENFORCE_APP_CHECK=1 on Render once the site key is live in index.html.
  if (E.ENFORCE_APP_CHECK === '1') {
    try { await admin.appCheck().verifyToken(String(req.headers['x-firebase-appcheck'] || '')); }
    catch { return res.status(401).json({ error: 'App check failed. Please refresh the page.' }); }
  }
  next();
}

// ---------- server-side price verification ----------
let cfgCache = { at: 0, prices: {} };
async function pricesCfg() {
  if (Date.now() - cfgCache.at > 60000) {
    const s = await db.collection('config').doc('prices').get();
    cfgCache = { at: Date.now(), prices: s.exists ? s.data() : {} };
  }
  return cfgCache.prices;
}
// Accept legacy [amount, price] tuples and object/map rows saved in Firestore.
function normalizePricePairs(rows, fallback) {
  let source = [];
  if (Array.isArray(rows)) source = rows;
  else if (rows && typeof rows === 'object') {
    const isRow = ['a', 'amount', 'robux', 'robuxAmount', 'quantity', 'units'].some((k) => k in rows) || ('key' in rows && ['price', 'usd', 'cost', 'value'].some((k) => k in rows));
    source = isRow ? [rows] : Object.entries(rows).map(([k, v]) =>
      Array.isArray(v) ? v : (v && typeof v === 'object' ? { amount: k, ...v } : [k, v]));
  }
  const pairs = [];
  for (const row of source) {
    let amount, price;
    if (Array.isArray(row)) { amount = row[0]; price = row[1]; }
    else if (row && typeof row === 'object') {
      amount = row.a ?? row.amount ?? row.robux ?? row.robuxAmount ?? row.quantity ?? row.units ?? row.key;
      price = row.p ?? row.price ?? row.usd ?? row.cost ?? row.amountUsd ?? row.priceUsd ?? row.usdPrice ?? row.total ?? row.value;
    }
    const a = Number(amount), p = Number(price);
    if (Number.isInteger(a) && a > 0 && Number.isFinite(p) && p > 0) pairs.push([a, p]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  return pairs.length ? pairs : fallback.map((r) => [Number(r[0]), Number(r[1])]);
}

// Lowest price a customer can legitimately pay (best tier rate - active sale - promo). Points are subtracted in parseOrder.
async function minCents(robux, promo) {
  const c = await pricesCfg();
  const tiers = normalizePricePairs(c.tiers, DEFAULT_TIERS);
  const sale = c.sale && c.sale.pct > 0 && new Date(c.sale.until) > new Date() ? Number(c.sale.pct) : 0;
  let rate = Math.min(...tiers.map(([a, p]) => p / a)) * (1 - sale / 100);
  if (!Number.isFinite(rate) || rate <= 0) rate = MIN_RATE;
  let disc = 0;
  if (promo) {
    const s = await db.collection('promos').doc(promo).get(), x = s.exists && s.data();
    if (!x || Date.now() > Date.parse(x.end + 'T23:59:59+07:00') || x.used >= x.limit) throw bad('Promo code is invalid or used up');
    disc = Number(x.pct) / 100;
  }
  return Math.floor(robux * rate * (1 - disc) * 100) - 1;
}

// ---------- paying with points ----------
const ptsLimit = (robux) => (robux <= 500 ? 200 : 500); // most points one order may use
async function pointsDiscount(pts, robux, user) {
  if (!user || user.guest) throw bad('Please sign in to use points');
  const sh = (await db.collection('config').doc('shop').get()).data() || {};
  const step = Number(sh.ptsStep) || 100, value = Number(sh.ptsValue) || 0.10;
  if (!Number.isInteger(pts) || pts < 0 || pts % step) throw bad('Invalid points amount');
  if (pts > ptsLimit(robux)) throw bad(`You can use up to ${ptsLimit(robux)} points on this order`);
  const cap = Number(sh.ptsCap) > 0 && Number(sh.ptsCap) <= 100 ? Number(sh.ptsCap) : 50;
  return { cents: Math.round((pts / step) * value * 100), cap: cap / 100 };
}
// Points already promised to other unpaid orders cannot be spent twice.
async function checkPointsBalance(pts, uid, sig) {
  const u = await db.collection('users').doc(uid).get();
  const open = await db.collection('orders').where('uid', '==', uid).where('status', '==', 'awaiting_payment').get();
  const held = open.docs.map((d) => d.data())
    .filter((o) => o.sig !== sig && Number(o.payment?.expiresAt || 0) > Date.now())
    .reduce((n, o) => n + Number(o.ptsUsed || 0), 0);
  if (pts > Number(u.data()?.points || 0) - held) throw bad('Not enough points (some may be held by another unpaid order)');
}
// Take the points once, when the order is paid.
async function takePoints(ref) {
  await db.runTransaction(async (t) => {
    const o = (await t.get(ref)).data();
    if (!o?.ptsUsed || o.ptsTaken || o.credited) return;
    t.update(ref, { ptsTaken: true });
    t.set(db.collection('users').doc(o.uid), { points: FV.increment(-o.ptsUsed) }, { merge: true });
  });
}
// Count a promo code use once, when the order is paid (the browser may be closed by then).
async function countPromo(ref) {
  await db.runTransaction(async (t) => {
    const o = (await t.get(ref)).data();
    if (!o?.promo || o.promoCounted) return;
    const pref = db.collection('promos').doc(o.promo), promo = await t.get(pref);
    t.update(ref, { promoCounted: true });
    if (promo.exists) t.update(pref, { used: FV.increment(1) });
  });
}
const orderSig = (p) => JSON.stringify([p.items.map((i) => [i.key, i.qty]), String(p.roblox).toLowerCase(), p.cents, ...(p.pts ? [p.pts] : [])]);

// Roblox receiving limits. The customer's own answer only WARNS (they may continue). A limit that the
// supplier has actually rejected is remembered for 30 days and BLOCKS, whatever the customer picks.
const limitKey = (name) => String(name || '').trim().toLowerCase();
async function checkRobloxLimit(body, p) {
  const num = (v) => Math.max(0, Math.floor(Number(v) || 0));
  if (!(p.robux > 0) || !limitKey(p.roblox)) return;
  const seen = await db.collection('robloxLimits').doc(limitKey(p.roblox)).get();
  const confirmed = seen.exists && Date.now() - seen.data().at < 30 * 864e5;
  const warnDaily = body?.confirmLimit === true ? 0 : num(body?.limit?.daily);
  const warnMonthly = body?.confirmLimit === true ? 0 : num(body?.limit?.monthly);
  if (!confirmed && !warnDaily && !warnMonthly) return;
  const snap = await db.collection('orders').where('fields.roblox', '==', p.roblox).get();
  let day = 0, month = 0;
  for (const d of snap.docs) {
    const o = d.data(), age = Date.now() - new Date(o.date).getTime();
    const open = o.status === 'awaiting_payment' && Number(o.payment?.expiresAt || 0) > Date.now()
      && robuxOf(o) !== p.robux; // the same unpaid order is reopened, so it is not counted twice
    if (!open && !['approved', 'processing'].includes(o.status)) continue; // held orders were not delivered
    if (age < 864e5) day += robuxOf(o);
    if (age < 30 * 864e5) month += robuxOf(o);
  }
  if (confirmed) { // standard account: 500 a day, 1,000 in 30 days
    const left = Math.max(0, Math.min(500 - day, 1000 - month));
    if (p.robux > left) throw bad(`Roblox limit (confirmed): @${p.roblox} was refused for a receiving limit. Up to ${left} Robux can be ordered now.`);
    return;
  }
  const monthLeft = warnMonthly ? Math.max(0, warnMonthly - month - num(body.limit.used)) : Infinity;
  const dayLeft = warnDaily ? Math.max(0, warnDaily - day) : Infinity;
  if (p.robux > Math.min(dayLeft, monthLeft)) throw bad(`Roblox limit: @${p.roblox} may receive only ${Math.min(dayLeft, monthLeft)} more Robux ${monthLeft < dayLeft ? 'this month' : 'today'}.`);
}

// ---------- reseller (supplier) prices: only for verified emails the admin added ----------
const resellerDoc = () => db.collection('private').doc('reseller'); // clients cannot read this (rules deny by default)
async function resellerPrices(user) {
  if (!user || user.guest || !user.email_verified || !user.email) return null; // unverified emails can be faked
  const d = (await resellerDoc().get()).data();
  if (!d?.tiers?.length || !(d.emails || []).includes(user.email.toLowerCase())) return null;
  return d.tiers.map((t) => [Number(t.a), Number(t.p)]);
}
// Same formula as the shop page: per amount, the lower of the reseller price and the normal price.
async function resellerCents(items, special) {
  const c = await pricesCfg();
  const sale = c.sale && c.sale.pct > 0 && new Date(c.sale.until) > new Date() ? Number(c.sale.pct) : 0;
  const mine = new Map(special);
  const tiers = normalizePricePairs(c.tiers, DEFAULT_TIERS).map(([a, p]) => {
    const list = Math.round(p * (1 - sale / 100) * 100) / 100;
    return [a, mine.has(a) ? Math.min(mine.get(a), list) : list];
  }).sort((x, y) => x[0] - y[0]);
  const unit = (a) => {
    const exact = tiers.find(([t]) => t === a);
    if (exact) return exact[1];
    const near = [...tiers].reverse().find(([t]) => t <= a) || tiers[0];
    return a * near[1] / near[0];
  };
  return items.reduce((sum, i) => sum + Math.round(unit(Number(i.key)) * 100) * i.qty, 0);
}

async function parseOrder(b, user) {
  const roblox = String(b.roblox || '').trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{3,20}$/.test(roblox)) throw bad('Invalid Roblox username');
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 20) throw bad('Bad items');
  const items = b.items.map((i) => {
    const key = Number(i.key), qty = Number(i.qty);
    if (!Number.isInteger(key) || key < 50 || key > 10000 || !Number.isInteger(qty) || qty < 1 || qty > 20) throw bad('Bad items');
    return { name: key + ' Robux', qty, key: String(key) };
  });
  const robux = items.reduce((s, i) => s + Number(i.key) * i.qty, 0);
  const cents = Math.round(Number(b.total) * 100);
  if (robux < 50 || robux > 10000) throw bad('Amount must be 50 to 10,000 Robux');
  const promo = String(b.promo || '').slice(0, 30);
  const special = await resellerPrices(user);
  if (special) { // the server sets the price: no promo or points on top
    return { roblox, items, robux, cents: await resellerCents(items, special), title: String('Robux ' + robux + ' (reseller)'), promo: '' };
  }
  const pts = Number(b.ptsUsed || 0);
  if (pts && promo) throw bad('Points cannot be combined with a promo code');
  let min = await minCents(robux, promo), ptsCents = 0;
  if (pts) {
    const d = await pointsDiscount(pts, robux, user);
    ptsCents = d.cents;
    if (ptsCents > Math.floor((cents + ptsCents) * d.cap)) throw bad('Too many points for this order');
    min -= ptsCents;
  }
  if (!Number.isFinite(cents) || cents <= 0 || cents < min) throw bad('Price mismatch');
  return { roblox, items, robux, cents, title: String(b.title || 'Robux ' + robux).slice(0, 80), promo, pts, ptsCents };
}
const orderDoc = (u, p, status, extra) => ({
  uid: u.uid, userEmail: u.email || '', userName: u.name || (u.email ? u.email.split('@')[0] : 'Guest'), guest: !!u.guest, type: 'robux', title: p.title, items: p.items,
  total: p.cents / 100, cents: p.cents, fields: { roblox: p.roblox, contact: '', link: '' }, promo: p.promo,
  ...(p.pts ? { ptsUsed: p.pts, ptsValue: p.ptsCents / 100 } : {}),
  payment: { ref: '', bank: '', note: '', hasImage: false }, auto: true, status, date: new Date().toISOString(), delivery: '', ...extra,
});
function makeKhqr(cents, bill) {
  const expiresAt = Date.now() + WINDOW_MS;
  const info = new IndividualInfo(E.BAKONG_ACCOUNT_ID, E.MERCHANT_NAME, E.MERCHANT_CITY, {
    currency: khqrData.currency.usd, amount: cents / 100, mobileNumber: E.BAKONG_PHONE, billNumber: bill, expirationTimestamp: expiresAt,
  });
  const r = new BakongKHQR().generateIndividual(info);
  if (!r || r.status?.code !== 0) throw new Error('KHQR generation failed');
  return { qrString: r.data.qr, md5: r.data.md5, expiresAt };
}

// ---------- ABA PayWay (sandbox by default) ----------
// New orders use this provider by default. Existing Bakong records remain readable
// because checkOrder/checkTopup select the verifier from payment.provider.
const PAYMENT_PROVIDER = String(E.PAYMENT_PROVIDER || 'baray').trim().toLowerCase();
const PAYWAY_ENV = String(E.PAYWAY_ENV || 'sandbox').trim().toLowerCase();
const PAYWAY_BASE_URL = PAYWAY_ENV === 'production'
  ? 'https://checkout.payway.com.kh'
  : 'https://checkout-sandbox.payway.com.kh';
const PAYWAY_QR_URL = PAYWAY_BASE_URL + '/api/payment-gateway/v1/payments/generate-qr';
const PAYWAY_PURCHASE_URL = PAYWAY_BASE_URL + '/api/payment-gateway/v1/payments/purchase';
const PAYWAY_CANCEL_URL = String(E.PAYWAY_CANCEL_URL || 'https://buymk.store/').trim();
const PAYWAY_CHECK_URL = PAYWAY_BASE_URL + '/api/payment-gateway/v1/payments/check-transaction-2';
const PAYWAY_CLOSE_URL = PAYWAY_BASE_URL + '/api/payment-gateway/v1/payments/close-transaction';
const PAYWAY_LIFETIME_MINUTES = Math.max(3, Math.min(120, Number(E.PAYWAY_LIFETIME_MINUTES || E.PAY_WINDOW_MINUTES || 10)));
const PAYWAY_QR_IMAGE_TEMPLATE = String(E.PAYWAY_QR_IMAGE_TEMPLATE || 'template1').slice(0, 20);
// Default callback for the user's Render backend; can still be overridden by environment.
const PAYWAY_CALLBACK_URL = String(E.PAYWAY_CALLBACK_URL || 'https://api-payment-g7lh.onrender.com/api/payway/callback').trim();
const PAYWAY_CHECK_INTERVAL_MS = Math.max(20000, Number(E.PAYWAY_CHECK_INTERVAL_MS || 30000));
const PAYWAY_WORKER_TICK_MS = Math.max(10000, Number(E.PAYWAY_WORKER_TICK_MS || 20000));

function paywayConfigStatus() {
  const missing = [];
  for (const key of ['PAYWAY_MERCHANT_ID', 'PAYWAY_API_KEY']) {
    if (!String(E[key] || '').trim()) missing.push(key);
  }
  if (PAYWAY_ENV !== 'sandbox' && PAYWAY_ENV !== 'production') missing.push('PAYWAY_ENV must be sandbox or production');
  if (PAYWAY_ENV === 'production' && E.PAYWAY_PRODUCTION_CONFIRMED !== 'YES') {
    missing.push('PAYWAY_PRODUCTION_CONFIRMED=YES (only after ABA activates production credentials)');
  }
  const callback = PAYWAY_CALLBACK_URL;
  if (callback && !/^https:\/\//i.test(callback)) missing.push('PAYWAY_CALLBACK_URL must be a public HTTPS URL');
  return { ready: missing.length === 0, missing, environment: PAYWAY_ENV, provider: PAYMENT_PROVIDER };
}
function assertPaywayReady() {
  const cfg = paywayConfigStatus();
  if (!cfg.ready) throw bad('ABA PayWay is not configured. Missing: ' + cfg.missing.join(', '), 503);
}
function paywayReqTime() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate())
    + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds());
}
function paywayHmac(value) {
  return crypto.createHmac('sha512', String(E.PAYWAY_API_KEY || '')).update(value, 'utf8').digest('base64');
}
function paywayQrHash(body) {
  // Order must match ABA's QR API documentation exactly. Empty optional fields
  // are included as empty strings in the concatenation.
  const fields = [
    body.req_time, body.merchant_id, body.tran_id, body.amount, body.items,
    body.first_name, body.last_name, body.email, body.phone, body.purchase_type,
    body.payment_option, body.callback_url, body.return_deeplink, body.currency,
    body.custom_fields, body.return_params, body.payout, String(body.lifetime),
    body.qr_image_template, body.credit_narration, body.debit_narration,
    (body.extra_response_fields || []).join(','),
  ];
  return paywayHmac(fields.join(''));
}
async function createPaywayQR({ transactionId, cents, user, collectionName }) {
  assertPaywayReady();
  const tranId = String(transactionId || '').slice(0, 20);
  if (!tranId) throw bad('Missing PayWay transaction ID');
  const callbackUrl = Buffer.from(PAYWAY_CALLBACK_URL, 'utf8').toString('base64');
  if (callbackUrl.length > 255) throw bad('PAYWAY_CALLBACK_URL is too long for PayWay');
  const fullName = String(user?.name || '').trim().split(/\s+/).filter(Boolean);
  const firstName = String(fullName.shift() || '').slice(0, 20);
  const lastName = fullName.join(' ').slice(0, 20);
  const email = String(user?.email || '').slice(0, 50);
  // ABA documents amount as a JSON number. Use the same numeric value in the HMAC input.
  const amount = Number((Number(cents) / 100).toFixed(2));
  const returnParams = JSON.stringify({ order_id: tranId, collection: collectionName });
  const body = {
    req_time: paywayReqTime(),
    merchant_id: String(E.PAYWAY_MERCHANT_ID).trim(),
    tran_id: tranId,
    first_name: firstName,
    last_name: lastName,
    email,
    phone: '',
    amount,
    currency: 'USD',
    purchase_type: 'purchase',
    payment_option: 'abapay_khqr',
    items: '',
    callback_url: callbackUrl,
    return_deeplink: '',
    custom_fields: '',
    return_params: returnParams,
    payout: '',
    lifetime: PAYWAY_LIFETIME_MINUTES,
    qr_image_template: PAYWAY_QR_IMAGE_TEMPLATE,
    credit_narration: '',
    debit_narration: '',
    extra_response_fields: [],
  };
  body.hash = paywayQrHash(body);

  let response;
  try {
    response = await fetch(PAYWAY_QR_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    console.error('[payway] QR request network failure:', String(e?.message || e).slice(0, 160));
    throw bad('ABA PayWay sandbox is temporarily unavailable. Please try again.', 503);
  }
  const raw = await response.text();
  let result = null;
  try { result = JSON.parse(raw); } catch {}
  const code = String(result?.status?.code ?? result?.status?.Code ?? '');
  if (!response.ok || !result || !['0', '00'].includes(code)) {
    const message = String(result?.status?.message || result?.message || raw || 'Unknown PayWay response')
      .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
    console.error('[payway] QR generation rejected:', { httpStatus: response.status, statusCode: code || null, message });
    throw bad('ABA PayWay could not create the QR: ' + message, 503);
  }
  const qrImage = String(result.qrImage || result.qr_image || '');
  const qrString = String(result.qrString || result.qr_string || '');
  if (!qrImage.startsWith('data:image/') && !qrString) {
    throw bad('ABA PayWay returned a successful response without a QR image or QR string.', 503);
  }
  const finalQr = qrImage.startsWith('data:image/') ? qrImage : await qrImg(qrString);
  return {
    provider: 'payway',
    tranId,
    qrImage: finalQr,
    qrString,
    abapayDeeplink: String(result.abapay_deeplink || result.deeplink || ''),
    checkoutQrUrl: String(result.checkout_qr_url || ''),
    traceId: String(result.status?.trace_id || ''),
    amount,
    currency: 'USD',
    expiresAt: Date.now() + PAYWAY_LIFETIME_MINUTES * 60 * 1000,
    createdAt: new Date().toISOString(),
  };
}

// Hosted Checkout: the server signs the Purchase API fields, then the browser
// POSTs the signed form directly to ABA so the official hosted page loads full-screen.
function paywayPurchaseHash(fields) {
  const ordered = [
    'req_time','merchant_id','tran_id','amount','items','shipping','firstname',
    'lastname','email','phone','type','payment_option','return_url','cancel_url',
    'continue_success_url','return_deeplink','currency','custom_fields','return_params',
    'payout','lifetime','additional_params','google_pay_token','skip_success_page',
    'credit_narration','debit_narration'
  ];
  return paywayHmac(ordered.map((key) => String(fields[key] ?? '')).join(''));
}
function createPaywayPurchaseForm({ transactionId, orderId = transactionId, cents, user, collectionName }) {
  assertPaywayReady();
  const tranId = String(transactionId || '').slice(0, 20);
  if (!tranId) throw bad('Missing PayWay transaction ID');
  const parts = String(user?.name || '').trim().split(/\s+/).filter(Boolean);
  const amount = (Number(cents) / 100).toFixed(2);
  const callback = Buffer.from(PAYWAY_CALLBACK_URL, 'utf8').toString('base64');
  const cancelUrl = PAYWAY_CANCEL_URL;
  const fields = {
    req_time: paywayReqTime(),
    merchant_id: String(E.PAYWAY_MERCHANT_ID).trim(),
    tran_id: tranId,
    amount,
    firstname: String(parts.shift() || 'Customer').slice(0, 100),
    lastname: parts.join(' ').slice(0, 100),
    email: String(user?.email || '').slice(0, 50),
    phone: '',
    type: 'purchase',
    payment_option: 'abapay_khqr',
    items: Buffer.from(JSON.stringify([{ name: 'Tinhmk Store order', quantity: 1, price: Number(amount) }])).toString('base64'),
    // ABA Purchase API requires shipping to be numeric; Tinhmk has no shipping fee.
    // The same '0.00' value is included in paywayPurchaseHash().
    shipping: '0.00',
    currency: 'USD',
    return_url: callback,
    cancel_url: cancelUrl,
    skip_success_page: '0',
    continue_success_url: '',
    return_deeplink: '',
    custom_fields: '',
    return_params: JSON.stringify({ order_id: String(orderId || tranId), transaction_id: tranId, collection: collectionName }),
    view_type: 'popup',
    payment_gate: '0',
    payout: '',
    additional_params: '',
    lifetime: String(PAYWAY_LIFETIME_MINUTES),
    google_pay_token: '',
    credit_narration: '',
    debit_narration: '',
  };
  fields.hash = paywayPurchaseHash(fields);
  return { action: PAYWAY_PURCHASE_URL, fields, tranId, amount: Number(amount), currency: 'USD' };
}

async function checkPaywayTransaction(tranId, expectedCents) {
  assertPaywayReady();
  const reqTime = paywayReqTime();
  const merchantId = String(E.PAYWAY_MERCHANT_ID).trim();
  const id = String(tranId || '').slice(0, 20);
  if (!id) return { available: false, message: 'Missing transaction ID' };
  const body = { req_time: reqTime, merchant_id: merchantId, tran_id: id };
  body.hash = paywayHmac(reqTime + merchantId + id);
  let response;
  try {
    response = await fetch(PAYWAY_CHECK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    return { available: false, message: String(e?.message || e).slice(0, 160) };
  }
  const raw = await response.text();
  let result = null;
  try { result = JSON.parse(raw); } catch {}
  const gatewayCode = String(result?.status?.code ?? '');
  const gatewayMessage = String(result?.status?.message || result?.message || raw || `HTTP ${response.status}`)
    .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!response.ok || !result || !['00', '0'].includes(gatewayCode)) {
    const notFound = gatewayCode === '5' || /transaction\s+not\s+found|not\s+found/i.test(gatewayMessage);
    return { available: false, notFound, gatewayCode, message: gatewayMessage };
  }
  let data = result.data;
  if (Array.isArray(data)) data = data[0];
  if (!data || typeof data !== 'object') return { available: false, message: 'PayWay check response did not contain transaction data' };

  const paymentStatus = String(data.payment_status || data.status || '').toUpperCase();
  const paymentStatusCode = data.payment_status_code == null ? null : Number(data.payment_status_code);
  // Only APPROVED is a completed purchase. Code 0 can also represent PRE-AUTH,
  // which must never release Robux or credit a wallet.
  const gatewaySaysPaid = ['PAID', 'APPROVED'].includes(paymentStatus) || (paymentStatusCode === 0 && !paymentStatus);
  const amountValue = data.total_amount ?? data.original_amount ?? data.payment_amount;
  const actualCents = amountValue == null ? null : Math.round(Number(amountValue) * 100);
  const currency = String(data.original_currency || data.payment_currency || data.currency || '').toUpperCase();
  const amountMatches = actualCents != null && actualCents === Number(expectedCents);
  const currencyMatches = currency === 'USD';
  const responseTranId = String(data.tran_id || result.status?.tran_id || '');
  const transactionMatches = !responseTranId || responseTranId === id;
  return {
    available: true,
    paid: gatewaySaysPaid && amountMatches && currencyMatches && transactionMatches,
    mismatch: gatewaySaysPaid && (!amountMatches || !currencyMatches || !transactionMatches),
    paymentStatus,
    paymentStatusCode,
    amount: actualCents == null ? null : actualCents / 100,
    currency: currency || null,
    apv: String(data.apv || ''),
    bankRef: String(data.bank_ref || ''),
    transactionDate: String(data.transaction_date || ''),
    terminal: ['FAILED', 'DECLINED', 'CANCELLED', 'CANCELED', 'EXPIRED', 'REFUNDED'].includes(paymentStatus),
  };
}
async function closePaywayTransaction(tranId) {
  assertPaywayReady();
  const reqTime = paywayReqTime();
  const merchantId = String(E.PAYWAY_MERCHANT_ID).trim();
  const id = String(tranId || '').slice(0, 20);
  if (!id) throw bad('Missing PayWay transaction ID', 400);
  const body = { req_time: reqTime, merchant_id: merchantId, tran_id: id };
  body.hash = paywayHmac(reqTime + merchantId + id);
  let response;
  try {
    response = await fetch(PAYWAY_CLOSE_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw bad('Could not safely close the previous ABA payment attempt. Please try again later.', 503);
  }
  const raw = await response.text();
  let result = null;
  try { result = JSON.parse(raw); } catch {}
  const code = String(result?.status?.code ?? '');
  const message = String(result?.status?.message || result?.message || raw || `HTTP ${response.status}`)
    .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (response.ok && result && ['0', '00'].includes(code)) return { closed: true };
  if (code === '5' || /transaction\s+not\s+found|not\s+found/i.test(message)) return { closed: true, notFound: true };
  console.warn('[payway] close transaction rejected', { code: code || null, message });
  throw bad('ABA could not confirm that the previous payment was closed. Do not open another QR yet. ' + message, 409);
}

// ---------- Baray (hosted checkout, https://baray.io/llm.txt) ----------
const BARAY_API = 'https://api.baray.io';
const BARAY_SUCCESS_URL = String(E.BARAY_SUCCESS_URL || 'https://buymk.store/').trim();
const BARAY_LIFETIME_MINUTES = Math.max(3, Math.min(15, Math.floor(Number(E.PAY_WINDOW_MINUTES) || 10)));
function barayConfigStatus() {
  const missing = ['BARAY_API_KEY', 'BARAY_SECRET_KEY', 'BARAY_IV'].filter((k) => !String(E[k] || '').trim());
  if (!missing.length && Buffer.from(E.BARAY_SECRET_KEY, 'base64').length !== 32) missing.push('BARAY_SECRET_KEY (must decode to 32 bytes)');
  if (!missing.length && Buffer.from(E.BARAY_IV, 'base64').length !== 16) missing.push('BARAY_IV (must decode to 16 bytes)');
  return { ready: missing.length === 0, missing };
}
function assertBarayReady() {
  const cfg = barayConfigStatus();
  if (cfg.ready) return;
  console.error('[baray] not configured. Missing:', cfg.missing.join(', '));
  throw bad('Payment is not configured yet. Please try again later.', 503);
}
const barayKeys = () => [Buffer.from(E.BARAY_SECRET_KEY, 'base64'), Buffer.from(E.BARAY_IV, 'base64')];
function barayEncrypt(payload) {
  const x = crypto.createCipheriv('aes-256-cbc', ...barayKeys());
  return Buffer.concat([x.update(JSON.stringify(payload), 'utf8'), x.final()]).toString('base64');
}
function barayDecrypt(text) {
  const x = crypto.createDecipheriv('aes-256-cbc', ...barayKeys());
  return Buffer.concat([x.update(String(text), 'base64'), x.final()]).toString('utf8');
}
async function createBarayPayment({ orderId, cents, back = '' }) {
  assertBarayReady();
  let r, j = null;
  try {
    r = await fetch(BARAY_API + '/pay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': String(E.BARAY_API_KEY).trim() },
      body: JSON.stringify({ data: barayEncrypt({
        amount: (cents / 100).toFixed(2), currency: 'USD', order_id: orderId,
        custom_success_url: BARAY_SUCCESS_URL.split('#')[0] + back, intent_lifetime: BARAY_LIFETIME_MINUTES,
      }) }),
      signal: AbortSignal.timeout(15000),
    });
    j = await r.json().catch(() => null);
  } catch (e) {
    console.error('[baray] create failed:', String(e?.message || e).slice(0, 160));
    throw bad('Payment service is temporarily unavailable. Please try again.', 503);
  }
  const intentId = String(j?.intent_id || j?._id || '');
  if (!r.ok || !intentId) {
    console.error('[baray] create rejected:', { status: r.status, type: j?.type, message: j?.message });
    throw bad('Could not start the payment. Please try again.', 503);
  }
  return {
    provider: 'baray', intentId, checkoutUrl: String(j.checkout_url || 'https://pay.baray.io/' + intentId),
    amount: cents / 100, currency: 'USD', expiresAt: Date.now() + BARAY_LIFETIME_MINUTES * 60e3, createdAt: new Date().toISOString(),
  };
}
// Asks Baray (which confirms with the bank). Same result shape as checkPaywayTransaction.
// The amount was fixed by this server when the intent was created.
async function checkBarayPayment(intentId) {
  if (!intentId) return { available: false, message: 'Missing intent ID' };
  try {
    const r = await fetch(BARAY_API + '/payments/check/intent', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent_id: intentId }), signal: AbortSignal.timeout(10000),
    });
    const j = await r.json().catch(() => null);
    if (r.ok && j?.status === 'success') return { available: true, paid: true, paymentStatus: 'PAID' };
    if (r.status === 422) return { available: true, paid: false, paymentStatus: 'PENDING' };
    const message = String(j?.message || 'HTTP ' + r.status).slice(0, 160);
    if (r.status === 400 && /not found|no attempts/i.test(message)) return { available: false, notFound: true, message };
    return { available: false, message };
  } catch (e) {
    return { available: false, message: String(e?.message || e).slice(0, 160) };
  }
}
// A cancelled or dead intent cannot be reused. POST /pay with the same order_id returns the
// pending intent if it is still alive ("existing"), otherwise a new one.
async function liveBarayPayment(ref, o) {
  const old = o.payment, state = await checkBarayPayment(old.intentId);
  if (state.paid) return { paid: true, ...old };          // never open a second payment for a paid order
  if (!state.available && !state.notFound) return old;    // status unknown: keep the current link
  const back = ref.parent.id === 'topups' ? '#topup' : '#track=' + ref.id + '.' + o.viewToken;
  const k = await createBarayPayment({ orderId: ref.id, cents: o.cents, back });
  if (k.intentId === old.intentId) return old;
  const payment = { ...old, ...k };
  await ref.update({ payment });
  return payment;
}
const isGateway = (p) => p === 'payway' || p === 'baray';
const checkGateway = (o) => (o.payment?.provider === 'baray'
  ? checkBarayPayment(o.payment.intentId) : checkPaywayTransaction(o.payment.tranId, o.cents));

async function qrForPayment(payment) {
  if (payment?.provider === 'payway') return payment.qrImage || (payment.qrString ? qrImg(payment.qrString) : null);
  return payment?.qrString ? qrImg(payment.qrString) : null;
}

// Verify a dynamic KHQR payment with Bakong. Never log the access token or full QR/md5.
const BAKONG_CHECK_URL = E.BAKONG_CHECK_URL || 'https://api-bakong.nbc.gov.kh/v1/check_transaction_by_md5';
const bakongLogTimes = new Map();

// ---- Bakong quota protection + outage circuit breaker ----
const bakongCache = new Map(); // md5 -> { at, paid }: one real Bakong call is shared by every poll of the same QR
const BAKONG_MIN_GAP = Math.max(3000, Number(E.BAKONG_MIN_GAP_MS) || 12000);
// A confirmed daily-limit response pauses checks for 24 hours by default. Override with BAKONG_LIMIT_RETRY_HOURS.
const BAKONG_LIMIT_RETRY_MS = Math.max(60 * 60e3, (Number(E.BAKONG_LIMIT_RETRY_HOURS) || 24) * 3600e3);
const BAKONG_TRANSIENT_BASE_MS = Math.max(10000, (Number(E.BAKONG_TRANSIENT_RETRY_SECONDS) || 60) * 1000);
const BAKONG_TRANSIENT_MAX_MS = Math.max(BAKONG_TRANSIENT_BASE_MS, (Number(E.BAKONG_TRANSIENT_MAX_MINUTES) || 15) * 60e3);
const LIMIT_HOLD_MS = Math.max(48 * 3600e3, BAKONG_LIMIT_RETRY_MS + 2 * 3600e3); // preserve possibly-paid QRs beyond a full quota cooldown
let bakongBlockedUntil = 0, bakongFailureCount = 0, bakongPauseReason = '';
// Shared worker state. The batch API can process up to 50 MD5s in one request.
let batchBrokenUntil = 0, lastBatchAt = 0, batchBusy = false, lastSingleFallbackAt = 0;
const bakongLimited = () => Date.now() < bakongBlockedUntil;
const bakongVerificationDelayed = () => bakongLimited();   // the list API being refused is not a delay: single checks keep working
function pauseBakong(reason, durationMs) {
  const until = Date.now() + Math.max(1000, durationMs);
  if (until > bakongBlockedUntil) bakongBlockedUntil = until;
  bakongPauseReason = String(reason || 'temporary_unavailable').slice(0, 80);
}
function pauseBakongForDailyLimit() {
  bakongFailureCount = 0;
  pauseBakong('daily_limit', BAKONG_LIMIT_RETRY_MS);
  if (shouldLogBakong('daily-limit')) console.error('[bakong] daily request limit reached; verification paused until', new Date(bakongBlockedUntil).toISOString());
}
function pauseBakongForTemporaryFailure(reason) {
  const exponent = Math.min(bakongFailureCount, 8);
  const wait = Math.min(BAKONG_TRANSIENT_MAX_MS, BAKONG_TRANSIENT_BASE_MS * (2 ** exponent));
  bakongFailureCount++;
  pauseBakong(reason || 'temporary_api_failure', wait);
}
const BAKONG_CHECKS_PER_DAY = Math.min(90, Math.max(1, Number(E.BAKONG_CHECKS_PER_DAY) || 80));
const BAKONG_BATCH_INTERVAL_MS = Math.max(60000, Number(E.BAKONG_BATCH_MS) || 60000);
function millisecondsUntilCambodiaMidnight() {
  const shifted = new Date(Date.now() + 7 * 3600e3);
  const nextLocalDayUtc = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate() + 1) - 7 * 3600e3;
  return Math.max(60000, nextLocalDayUtc - Date.now());
}
// Firestore makes this counter shared across restarts and multiple Render instances.
// Batch checks count as one Bakong API request, regardless of how many MD5s are in the batch.
let bakongUsed = { day: '', n: 0 };   // today's Bakong request count as last seen (for the pacing governor)
async function reserveBakongCheck() {
  const ref = db.collection('runtimeLimits').doc('bakongDaily');
  const day = todayKey();
  let allowed = false;
  try {
    await db.runTransaction(async (t) => {
      allowed = false; // Firestore may retry a transaction callback after contention.
      const snap = await t.get(ref);
      const data = snap.exists ? snap.data() : {};
      const used = data.day === day ? Math.max(0, Number(data.used || 0)) : 0;
      bakongUsed = { day, n: used };
      if (used >= BAKONG_CHECKS_PER_DAY) return;
      t.set(ref, { day, used: used + 1, updatedAt: new Date().toISOString() }, { merge: true });
      bakongUsed = { day, n: used + 1 };
      allowed = true;
    });
  } catch (e) {
    pauseBakongForTemporaryFailure('quota_counter_unavailable');
    if (shouldLogBakong('quota-counter')) console.error('[bakong] could not reserve daily request budget; check paused', String(e?.message || e).slice(0, 160));
    throw Object.assign(new Error('Bakong request budget is temporarily unavailable'), { retryable: true });
  }
  if (!allowed) {
    pauseBakong('daily_budget', millisecondsUntilCambodiaMidnight());
    if (shouldLogBakong('daily-budget')) console.warn('[bakong] daily safety budget reached; checks paused until Cambodia day resets', new Date(bakongBlockedUntil).toISOString());
    return false;
  }
  return true;
}
function bakongConfigStatus() {
  const missing = [];
  for (const key of ['BAKONG_TOKEN', 'BAKONG_ACCOUNT_ID', 'MERCHANT_NAME', 'MERCHANT_CITY']) {
    if (!String(E[key] || '').trim()) missing.push(key);
  }
  return { ready: missing.length === 0, missing };
}
function assertBakongReady() {
  const cfg = bakongConfigStatus();
  if (!cfg.ready) throw bad('Bakong payments are not configured on the server. Missing: ' + cfg.missing.join(', '), 503);
}
const blockIfLimited = () => {
  // Daily quota / temporary network pauses do not stop QR generation. Such orders are
  // retained for reconciliation. Only auth/config-like failures block taking payment.
  if (bakongLimited() && ['invalid_token', 'quota_counter_unavailable'].includes(bakongPauseReason)) {
    const retryAfter = Math.max(1, Math.ceil((bakongBlockedUntil - Date.now()) / 1000));
    const e = bad('Bakong verification is unavailable because the API token or quota counter needs attention. Please use the manual KHQR option or try again later.', 503);
    e.extra = { retryAfter, retryAt: bakongBlockedUntil };
    throw e;
  }
};
setInterval(() => { const n = Date.now(); for (const [k, v] of bakongCache) if (n - v.at > 3600e3) bakongCache.delete(k); }, 600e3).unref();

function shouldLogBakong(key, force = false) {
  const now = Date.now();
  const previous = bakongLogTimes.get(key) || 0;
  if (!force && now - previous < 15000) return false;
  bakongLogTimes.set(key, now);
  if (bakongLogTimes.size > 500) {
    for (const [k, at] of bakongLogTimes) if (now - at > 10 * 60 * 1000) bakongLogTimes.delete(k);
  }
  return true;
}

async function bakongPaid(md5, meta = {}) {
  const kind = String(meta.kind || 'payment');
  const id = String(meta.id || '').slice(0, 80);
  const md5Prefix = typeof md5 === 'string' ? md5.slice(0, 8) : 'missing';
  const logKey = `${kind}:${md5Prefix}`;
  const token = String(E.BAKONG_TOKEN || '').trim().replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    if (shouldLogBakong('missing-token')) console.error('[bakong] missing BAKONG_TOKEN; payment verification is paused');
    pauseBakong('missing_token', 15 * 60e3);
    const e = bad('Bakong verification is not configured. Existing payments are being held safely.', 503);
    e.retryable = true;
    throw e;
  }
  if (!md5 || typeof md5 !== 'string') throw new Error('Missing KHQR MD5 for Bakong check');

  // Older QRs are checked less often to conserve Bakong's daily quota.
  const oldQr = meta.expiresAt && Date.now() > meta.expiresAt - WINDOW_MS + 120000;
  const gap = oldQr ? Math.max(BAKONG_MIN_GAP, 30000) : BAKONG_MIN_GAP;
  const cached = bakongCache.get(md5);
  if (cached && (cached.paid || Date.now() - cached.at < gap)) return cached.paid;
  if (bakongLimited()) return false;

  // Per-user and per-network budgets prevent a single customer from exhausting the shared token quota.
  if (meta.uid && limited('bk:' + meta.uid, Number(E.BAKONG_CHECKS_PER_USER_HOUR || 40), 3600e3)) {
    if (shouldLogBakong('budget:' + meta.uid)) console.warn('[bakong] per-user check budget used', { uid: String(meta.uid).slice(0, 8) });
    throw Object.assign(new Error('check budget used'), { budget: true });
  }
  if (meta.ipHash && limited('bkip:' + meta.ipHash, Number(E.BAKONG_CHECKS_PER_IP_HOUR || 80), 3600e3)) {
    throw Object.assign(new Error('check budget used'), { budget: true });
  }
  const hasDailySlot = await reserveBakongCheck();
  if (!hasDailySlot) {
    bakongCache.set(md5, { at: Date.now(), paid: false });
    return false;
  }

  let r;
  try {
    r = await fetch(BAKONG_CHECK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ md5 }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    pauseBakongForTemporaryFailure('network_failure');
    if (shouldLogBakong(logKey)) console.error('[bakong] request failed', { kind, id, md5Prefix, retryAt: bakongBlockedUntil, message: String(e?.message || e).slice(0, 180) });
    bakongCache.set(md5, { at: Date.now(), paid: false });
    return false;
  }

  const raw = await r.text();
  let j = null;
  try { j = JSON.parse(raw); } catch {}
  const responseCode = Number(j?.responseCode);
  const errorCode = j?.errorCode == null ? null : Number(j.errorCode);
  const responseMessage = String(j?.responseMessage || '');

  if (errorCode === 17 || r.status === 429 || /request limit|daily limit/i.test(responseMessage)) {
    pauseBakongForDailyLimit();
    bakongCache.set(md5, { at: Date.now(), paid: false });
    return false;
  }
  if (!r.ok || !j) {
    pauseBakongForTemporaryFailure(r.status === 401 || r.status === 403 ? 'invalid_token' : `http_${r.status || 0}`);
    if (shouldLogBakong(logKey)) console.warn('[bakong] temporary API error', {
      kind, id, md5Prefix, httpStatus: r.status,
      responseMessage: responseMessage.slice(0, 120), retryAt: bakongBlockedUntil,
    });
    bakongCache.set(md5, { at: Date.now(), paid: false });
    return false;
  }

  const data = j?.data && typeof j.data === 'object' ? j.data : null;
  const amount = data?.amount == null ? null : Number(data.amount);
  const amountCents = Number.isFinite(amount) ? Math.round(amount * 100) : null;
  const amountMatches = meta.expectedCents == null ? amountCents != null : amountCents != null && amountCents === Number(meta.expectedCents);
  const currency = data?.currency == null ? null : String(data.currency).toUpperCase();
  const currencyMatches = currency == null ? null : currency === 'USD';
  const notFoundYet = responseCode === 1 && errorCode === 1;

  // A valid Bakong response (including "not found yet") means the API is reachable again.
  bakongFailureCount = 0;
  bakongBlockedUntil = 0;
  bakongPauseReason = '';
  const receiverMatches = data?.toAccountId && E.BAKONG_ACCOUNT_ID
    ? String(data.toAccountId).trim().toLowerCase() === String(E.BAKONG_ACCOUNT_ID).trim().toLowerCase() : null;
  const paid = r.ok && responseCode === 0 && !!data && amountMatches === true && currencyMatches !== false && receiverMatches !== false;

  const details = {
    kind, id, md5Prefix, httpStatus: r.status,
    responseCode: Number.isFinite(responseCode) ? responseCode : null, errorCode,
    responseMessage: responseMessage.slice(0, 160), hasData: !!data,
    amount: amountCents == null ? null : amountCents / 100,
    expectedAmount: meta.expectedCents == null ? null : Number(meta.expectedCents) / 100,
    amountMatches, currency, currencyMatches,
    receiverMatches,
  };
  if (paid) console.log('[bakong] PAID', details);
  else if (!notFoundYet && responseCode !== 0) {
    pauseBakongForTemporaryFailure('unexpected_api_response');
    if (shouldLogBakong(logKey)) console.warn('[bakong] unexpected API response', { ...details, retryAt: bakongBlockedUntil });
  } else if (responseCode === 0 && (!data || amountMatches === false || currencyMatches === false)) {
    if (shouldLogBakong(logKey)) console.warn('[bakong] transaction response did not match expected payment', details);
  } else if (shouldLogBakong(logKey)) console.log('[bakong] WAITING', details);
  bakongCache.set(md5, { at: Date.now(), paid, valid: true });   // a real Bakong answer (not a failure)
  return paid;
}

// Reuse this user's still-valid unpaid doc (same request). Other unpaid QRs are replaced ('cancelled'),
// so changing the cart simply gives a fresh QR.
// Bakong is never asked about a QR once its payment time is over: QR expiry + FINAL_CHECK (default 3 min).
// Exceptions are orders flagged needsCheck or verifyQueued because verification has not yet completed.
const FINAL_CHECK_MS = Number(E.FINAL_CHECK_SECONDS || 180) * 1000;
const stateOfDoc = (o) => (o.status === 'approved' ? { state: 'done' } : o.credited ? { state: 'refunded' }
  : (o.status === 'pending' && o.payment?.paid) ? { state: 'review' } : o.status === 'processing' ? { state: 'processing' } : { state: 'expired' });
// Write only if the order is STILL awaiting_payment right now (never overwrite processing / approved / cancelled).
async function updateIfAwaiting(ref, patch) {
  return db.runTransaction(async (t) => {
    const x = await t.get(ref);
    if (!x.exists || x.data().status !== 'awaiting_payment') return false;
    t.update(ref, patch);
    return true;
  });
}
async function reuseOrExpire(col, uid, match) {
  const snap = await db.collection(col).where('uid', '==', uid).where('status', '==', 'awaiting_payment').get();
  let reuse = null;
  for (const d of snap.docs) {
    const x = d.data();
    if (!reuse && match(x) && x.payment?.expiresAt > Date.now()) reuse = d;
    else if (!(x.needsCheck || x.verifyQueued) || Date.now() > (x.payment?.expiresAt || 0) + LIMIT_HOLD_MS) {
      // QR made less than 45 s ago cannot realistically be paid yet: replace it without spending a Bakong check.
      const young = Date.now() - new Date(x.date).getTime() < 45000;
      if (!young && bgBudgetUsed()) continue;                          // budget used: keep it, the sweeper handles it later
      const r = young ? { state: 'waiting' } : await (col === 'topups' ? checkTopup(d.ref, x) : checkOrder(d.ref, x)).catch(() => ({ state: 'waiting' }));
      if (!['waiting', 'expired'].includes(r.state)) continue;        // paid / being confirmed: leave it alone
      await updateIfAwaiting(d.ref, { status: x.payment?.expiresAt > Date.now() ? 'cancelled' : 'expired', cancelReason: 'replaced', endedAt: new Date().toISOString() });
    }
  }
  return reuse;
}

// ---------- Telegram alerts to the owner (notify only: never resends Robux) ----------
const TG_TOKEN = String(E.TELEGRAM_BOT_TOKEN || '').trim(), TG_CHAT = String(E.TELEGRAM_ADMIN_CHAT_ID || '').trim();
async function tellAdmin(text) {
  if (!TG_TOKEN || !TG_CHAT) return false;
  try {
    const r = await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT, text: text.slice(0, 3500) }), signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) console.warn('[telegram] send failed: HTTP', r.status);
    return r.ok;
  } catch (e) { console.warn('[telegram] send failed:', e?.name || 'error'); return false; } // never log the URL: it holds the token
}
// One startup message only: each restart updates it instead of adding another.
async function tellStartup() {
  if (!TG_TOKEN || !TG_CHAT) return;
  const call = (method, body) => fetch('https://api.telegram.org/bot' + TG_TOKEN + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: TG_CHAT, ...body }), signal: AbortSignal.timeout(8000),
  });
  const when = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Phnom_Penh', dateStyle: 'short', timeStyle: 'short' });
  const text = '✅ Tinhmk server started. Order alerts are on.\n🕒 Last start: ' + when;
  try {
    const ref = db.collection('meta').doc('startupAlert');
    const old = (await ref.get()).data();
    if (old?.chat === TG_CHAT && (await call('editMessageText', { message_id: old.id, text })).ok) return;
    const r = await call('sendMessage', { text, disable_notification: true });
    if (!r.ok) return console.warn('[telegram] startup message failed: HTTP', r.status);
    await ref.set({ chat: TG_CHAT, id: (await r.json()).result.message_id });
  } catch (e) { console.warn('[telegram] startup message failed:', e?.name || 'error'); }
}
const alertText = (title, id, o, why) => `${title}\nOrder: ${id}\nRoblox: @${o.fields?.roblox || '?'}\nRobux: ${robuxOf(o)}\nPaid: $${(Number(o.cents || 0) / 100).toFixed(2)}${o.guest ? ' (guest)' : ''}\nReason: ${String(why || '-').slice(0, 300)}`;
const processingSeen = new Map(); // order id -> first time seen as processing
let alertBusy = false;
async function alertStuckOrders() {
  if (alertBusy || !TG_TOKEN || !TG_CHAT) return;
  alertBusy = true;
  try {
    const snap = await db.collection('orders').where('auto', '==', true).where('status', 'in', ['pending', 'processing']).limit(200).get();
    const live = new Set();
    let sent = 0;
    for (const d of snap.docs) {
      const o = d.data();
      let kind = o.stockWait || o.manualHold ? 'stock' : 'review';
      if (o.status === 'processing') {
        live.add(d.id);
        if (!processingSeen.has(d.id)) processingSeen.set(d.id, Date.now());
        if (Date.now() - processingSeen.get(d.id) < 5 * 60e3) continue;
        kind = 'stuck';
      }
      if (o.adminAlerted === kind || sent >= 10) continue;
      const title = { stock: '⏳ Paid, waiting for stock', review: '⚠️ Paid, needs your review', stuck: '🚨 Stuck on processing. Check the supplier BEFORE resending' }[kind];
      if (await tellAdmin(alertText(title, d.id, o, o.supplierError))) { await d.ref.update({ adminAlerted: kind }); sent++; }
    }
    for (const id of processingSeen.keys()) if (!live.has(id)) processingSeen.delete(id);
  } finally { alertBusy = false; }
}
setInterval(() => alertStuckOrders().catch((e) => console.error('[alerts]', String(e?.message || e).slice(0, 160))), 60 * 1000).unref();

// ---------- delivery / balance ----------
async function creditBack(ref, o, why) {
  let refunded = false;
  await db.runTransaction(async (t) => {
    refunded = false;
    const s = await t.get(ref);
    if (s.data().credited) return;
    refunded = true;
    const x = s.data();
    const bref = db.collection('balances').doc(o.uid), b = await t.get(bref);
    t.set(bref, { cents: (b.exists ? b.data().cents || 0 : 0) + o.cents, updatedAt: new Date().toISOString() }, { merge: true });
    t.set(db.collection('balanceTx').doc(), { uid: o.uid, cents: o.cents, kind: 'refund', orderId: ref.id, at: new Date().toISOString() });
    if (x.ptsTaken) t.set(db.collection('users').doc(o.uid), { points: FV.increment(x.ptsUsed) }, { merge: true });
    t.update(ref, {
      status: 'rejected', credited: true, supplierError: String(why).slice(0, 300),
      delivery: o.guest
        ? `💰 We couldn't send your Robux. Your $${(o.cents / 100).toFixed(2)} is recorded as a refund. Because you paid as a guest, please message us on Telegram with this order ID and we will refund you or send the Robux again. 💖`
        : `💰 Money back: $${(o.cents / 100).toFixed(2)} has been added to your Tinhmk balance because we couldn't deliver your Robux. Use it on your next order, or chat with us to withdraw it. 💖`,
    });
  });
  if (refunded) await tellAdmin(alertText('↩️ Refunded: delivery failed', ref.id, o, why));
}
// Same rewards the admin "Approve" button gives on manual orders: 1 free spin + bonus PTS (from config/shop).
// Idempotent: safe to call many times (spinGranted / ptsAwarded flags on the order).
async function rewardOrder(ref) {
  const ss = await db.collection('config').doc('shop').get(), sh = ss.exists ? ss.data() : {};
  const min = Number(sh.ptsBonusMin) || 500;
  const big = sh.ptsBonusBig === undefined || sh.ptsBonusBig === '' ? 100 : Number(sh.ptsBonusBig);
  const lo = sh.ptsBonusSmall === undefined || sh.ptsBonusSmall === '' ? 50 : Number(sh.ptsBonusSmall);
  return db.runTransaction(async (t) => {
    const x = (await t.get(ref)).data();
    if (!x || x.status !== 'approved' || !x.uid || ['free', 'spin'].includes(x.type)) return null;
    const upd = {}, inc = {};
    if (!x.spinGranted) { upd.spinGranted = true; inc.spins = FV.increment(1); }
    if (!x.ptsAwarded && x.type === 'robux') {
      const pts = Math.max(0, Math.floor(robuxOf(x) >= min ? big : lo)) || 0;
      if (pts) { upd.ptsAwarded = pts; inc.points = FV.increment(pts); }
    }
    if (!Object.keys(upd).length) return null;
    t.update(ref, upd);
    t.set(db.collection('users').doc(x.uid), inc, { merge: true });
    return { spin: !!upd.spinGranted, pts: upd.ptsAwarded || 0 };
  });
}
const STOCK_RE = new RegExp(E.STOCK_ERROR_REGEX || 'out of stock|insufficient|not enough|no stock|unavailable|stock', 'i');
const STOCK_WAIT_MS = (Number(E.STOCK_WAIT_HOURS) || 0) * 3600e3; // 0 = wait until stock is back (no auto refund)
async function holdForStock(ref, o, why) {
  await ref.update({
    status: 'pending', stockWait: true, stockSince: o.stockSince || new Date().toISOString(),
    flags: FV.arrayUnion('waiting-stock'), supplierError: String(why).slice(0, 300),
    delivery: '⏳ Payment received. Robux stock is temporarily out, so your order is waiting. Please do not pay again. Your Robux will be sent as soon as possible. 💖',
  });
  return 'review';
}
async function review(ref, msg) {
  await ref.update({ status: 'pending', flags: FV.arrayUnion('paid-needs-review'), supplierError: String(msg).slice(0, 400) });
  return 'review';
}
// Orders sent by the server must appear in the admin's profit totals too (the doc id stops duplicates).
async function recordAutoSale(ref, o) {
  const existing = await db.collection('accounting').where('orderId', '==', ref.id).limit(1).get();
  if (!existing.empty) return;
  const costs = (await db.collection('config').doc('costs').get()).data()?.map || {};
  const cost = (o.items || []).reduce((s, i) => s + (Number(costs[i.key || i.name]) || 0) * Number(i.qty || 0), 0);
  await db.collection('accounting').doc(ref.id).set({
    kind: 'sale', type: o.type, date: new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10), ts: Date.now(),
    revenue: Number(o.total) || Number(o.cents || 0) / 100, cost: Math.round(cost * 100) / 100,
    desc: o.title || `${robuxOf(o)} Robux`, orderId: ref.id, undone: false,
  });
}

async function deliver(ref, o) {
  const username = o.fields.roblox, amount = robuxOf(o);
  await countPromo(ref).catch((e) => console.error('[promo] not counted', ref.id, String(e?.message || e).slice(0, 160)));
  await takePoints(ref).catch((e) => console.error('[points] not taken', ref.id, String(e?.message || e).slice(0, 160)));
  // Never send real Robux for a PayWay sandbox (fake money) payment.
  if (o.payment?.provider === 'payway' && PAYWAY_ENV !== 'production') return review(ref, 'PayWay sandbox payment: not sent');
  // Only a live Baray key means real money arrived. Never send real Robux for a test payment.
  if (o.payment?.provider === 'baray' && !String(E.BARAY_API_KEY || '').trim().startsWith('pk_prod_')) return review(ref, 'Baray test key: not sent');
  if (!E.SUPPLIER_API_KEY) return review(ref, 'SUPPLIER_API_KEY is missing: not sent');
  const inStock = await supplierStock().catch(() => null); // null = unknown, then just try
  if (inStock !== null && inStock < amount) return holdForStock(ref, o, `supplier stock ${inStock} is below ${amount}`);
  let r;
  try {
    r = await fetch(SUPPLIER_URL, {
      method: 'POST', redirect: 'manual', headers: { Authorization: 'Bearer ' + E.SUPPLIER_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, amount, external_id: ref.id }), signal: AbortSignal.timeout(20000),
    });
  } catch (e) { return review(ref, 'network: ' + e.message); } // unknown outcome: never auto-refund
  const body = await r.json().catch(() => ({}));
  if (r.ok) {
    await ref.update({
      status: 'approved', supplier: body,
      delivery: `✅ Successful! ${amount.toLocaleString()} Robux will arrive at @${username} within 5–10 minutes. Thank you for shopping with Tinhmk Store! 🎀`,
    });
    await rewardOrder(ref).catch((e) => console.error('[reward] failed', ref.id, String(e?.message || e).slice(0, 160)));
    await recordAutoSale(ref, o).catch((e) => console.error('[accounting] failed', ref.id, String(e?.message || e).slice(0, 160)));
    stockCache.at = 0; // stock just changed: read it again before the next send
    return 'done';
  }
  // The supplier says it plainly (it uses HTTP 409): nothing was sent, so wait for stock and try again.
  if (String(body?.error?.code || body?.code || '').toLowerCase() === 'out_of_stock') {
    return holdForStock(ref, o, `supplier ${r.status} out_of_stock`);
  }
  if (r.status >= 400 && r.status < 500 && ![401, 403, 408, 409, 429].includes(r.status)) {
    if (/(receiv|transfer)[^"]{0,40}limit|limit[^"]{0,40}(receiv|transfer)|cannot receive/i.test(JSON.stringify(body))) {
      await db.collection('robloxLimits').doc(limitKey(username)).set({ at: Date.now(), order: ref.id }).catch((e) => console.error('[limit] save failed', e.message));
    }
    if (/out of stock|no stock|insufficient stock|stock limit/i.test(JSON.stringify(body))) return holdForStock(ref, o, `supplier ${r.status} ${JSON.stringify(body)}`);
    if (/limit/i.test(JSON.stringify(body))) return review(ref, `supplier limit ${r.status} ${JSON.stringify(body)}`);
    if (STOCK_RE.test(JSON.stringify(body))) return holdForStock(ref, o, `supplier ${r.status} ${JSON.stringify(body)}`);
    await creditBack(ref, o, `supplier ${r.status} ${JSON.stringify(body)}`); return 'refunded';
  }
  if (r.status === 429 && o.stockSince) return holdForStock(ref, o, 'supplier is busy, will try again');
  return review(ref, `supplier ${r.status} ${JSON.stringify(body)}`);
}

// Find the same still-open PayWay order before applying the new-QR flood guard.
// Reopening it is handled by /api/pay/resume/:id, which closes the previous gateway
// transaction and creates a fresh unique PayWay tran_id for the same Tinhmk order.
async function findReusablePaywayOrder(uid, sig) {
  const snap = await db.collection('orders').where('uid', '==', uid).where('status', '==', 'awaiting_payment').get();
  return snap.docs.find((d) => {
    const x = d.data();
    return x.sig === sig && x.payment?.provider === 'payway' && Number(x.payment?.expiresAt || 0) > Date.now();
  }) || null;
}

// ---------- pay with the selected gateway ----------
const creatingOrders = new Set();
app.post('/api/pay/create', auth, wrap(async (req, res) => {
  const p = await parseOrder(req.body, req.user), uid = req.user.uid;
  await checkRobloxLimit(req.body, p);
  if (req.guest && p.robux > GUEST_MAX_ROBUX) throw bad(`Guests can buy up to ${GUEST_MAX_ROBUX.toLocaleString()} Robux per order. Please sign in for more.`);
  const sig = orderSig(p);
  // Two taps or two tabs at once must not create two payments for the same order.
  const lock = p.pts ? uid + 'pts' : uid + sig; // one points order at a time
  if (creatingOrders.has(lock)) throw bad('Your payment is already opening. Please wait a moment.', 429);
  creatingOrders.add(lock);
  res.once('close', () => creatingOrders.delete(lock));
  if (p.pts) await checkPointsBalance(p.pts, uid, sig);
  if (PAYMENT_PROVIDER === 'payway') {
    const existingPaywayOrder = await findReusablePaywayOrder(uid, sig);
    if (existingPaywayOrder) {
      const pay = existingPaywayOrder.data().payment;
      return res.json({ orderId: existingPaywayOrder.id, provider: 'payway', resume: true,
        qr: await qrForPayment(pay), amount: p.cents / 100, expiresAt: pay.expiresAt });
    }
  } else if (PAYMENT_PROVIDER !== 'baray') {
    const reuse = await reuseOrExpire('orders', uid, (x) => x.sig === sig && (x.payment?.provider || 'bakong') === PAYMENT_PROVIDER);
    if (reuse) return res.json({ orderId: reuse.id, qr: await qrForPayment(reuse.data().payment), expiresAt: reuse.data().payment.expiresAt, limited: !!reuse.data().payment?.needsCheck, provider: reuse.data().payment?.provider || 'bakong' });
  }
  if (PAYMENT_PROVIDER === 'baray') {
    const open = await db.collection('orders').where('uid', '==', uid).where('status', '==', 'awaiting_payment').get();
    const same = open.docs.find((d) => { const x = d.data(); return x.sig === sig && x.payment?.provider === 'baray' && x.payment.expiresAt > Date.now() + 10000; });
    if (same) {
      const pay = await liveBarayPayment(same.ref, same.data());
      if (pay.paid) { await checkOrder(same.ref, same.data(), true); return res.json({ orderId: same.id, paid: true, state: 'processing' }); }
      return res.json({ orderId: same.id, provider: 'baray', checkoutUrl: pay.checkoutUrl, expiresAt: pay.expiresAt });
    }
  }
  const stock = await supplierStock();   // only blocks when the supplier's stock is KNOWN and too low
  if (stock != null && p.robux > stock) throw bad('Sorry, Robux stock is too low for this amount right now. Please choose a smaller amount or try again later 💖', 409);
  guardNew(req, 'order');
  const ref = db.collection('orders').doc();
  if (PAYMENT_PROVIDER === 'baray') {
    const viewToken = crypto.randomBytes(12).toString('hex');
    const k = await createBarayPayment({ orderId: ref.id, cents: p.cents, back: '#track=' + ref.id + '.' + viewToken });
    await ref.set(orderDoc(req.user, p, 'awaiting_payment', {
      sig, viewToken, ipHash: ipHash(req),
      payment: { ref: '', bank: '', note: '', hasImage: false, ...k },
    }));
    return res.json({ orderId: ref.id, provider: 'baray', checkoutUrl: k.checkoutUrl, expiresAt: k.expiresAt });
  }
  if (PAYMENT_PROVIDER === 'payway') {
    const k = await createPaywayQR({ transactionId: ref.id, cents: p.cents, user: req.user, collectionName: 'orders' });
    const qr = await qrForPayment(k);
    if (k.qrString) delete k.qrImage;   // the image can be rebuilt from the string; keep the order document small
    await ref.set(orderDoc(req.user, p, 'awaiting_payment', {
      sig, viewToken: crypto.randomBytes(12).toString('hex'), ipHash: ipHash(req),
      payment: { ref: '', bank: '', note: '', hasImage: false, ...k },
    }));
    await db.collection('paywayTransactions').doc(ref.id).set({ orderId: ref.id, collection: 'orders', active: true, createdAt: new Date().toISOString() });
    return res.json({ orderId: ref.id, provider: 'payway', qr, amount: p.cents / 100, expiresAt: k.expiresAt });
  }
  assertBakongReady();
  blockIfLimited();
  const k = makeKhqr(p.cents, ref.id.slice(0, 20));
  await ref.set(orderDoc(req.user, p, 'awaiting_payment', { sig, viewToken: crypto.randomBytes(12).toString('hex'), ipHash: ipHash(req), needsCheck: bakongVerificationDelayed(), verifyQueued: E.BAKONG_BATCH !== '0', payment: { ref: '', bank: '', note: '', hasImage: false, ...k } }));
  res.json({ orderId: ref.id, qr: await qrImg(k.qrString), expiresAt: k.expiresAt, limited: bakongVerificationDelayed(), provider: 'bakong' });
}));

// Resume an unpaid order. Bakong reuses its same QR; PayWay hosted checkout requires
// a unique tran_id per Purchase request, so safely close the previous unpaid gateway
// transaction and create a fresh payment attempt attached to the SAME Tinhmk order.
app.post('/api/pay/resume/:id', auth, wrap(async (req, res) => {
  pollLimit(req);
  const ref = db.collection('orders').doc(String(req.params.id));
  const snap = await ref.get();
  if (!snap.exists || snap.data().uid !== req.user.uid || snap.data().type !== 'robux') throw bad('Order not found', 404);
  const o = snap.data();
  if (o.status !== 'awaiting_payment' || !(o.payment?.expiresAt > Date.now())) throw bad('This payment session has expired. Please create a new order.', 410);

  if (o.payment?.provider === 'baray') {
    const pay = await liveBarayPayment(ref, o);
    if (pay.paid) { await checkOrder(ref, o, true); return res.json({ orderId: ref.id, paid: true, state: 'processing' }); }
    return res.json({ orderId: ref.id, provider: 'baray', checkoutUrl: pay.checkoutUrl, expiresAt: pay.expiresAt });
  }

  if (o.payment?.provider === 'payway') {
    const saved = await qrForPayment(o.payment);
    if (saved) return res.json({ orderId: ref.id, provider: 'payway', qr: saved, amount: o.cents / 100, expiresAt: o.payment.expiresAt });
    // Older hosted-checkout orders have no saved QR.
    const oldTranId = String(o.payment?.tranId || '').slice(0, 20);
    if (!oldTranId) throw bad('This PayWay order is missing its transaction reference.', 409);

    const previous = await checkPaywayTransaction(oldTranId, o.cents);
    if (previous.available && previous.paid) {
      const checked = await checkOrder(ref, o, true);
      return res.json({ orderId: ref.id, provider: 'payway', state: checked.state || 'processing', paid: true });
    }
    if (!previous.notFound && !previous.available) {
      throw bad('ABA could not verify the previous payment attempt. Please do not create another QR yet. ' + (previous.message || ''), 409);
    }
    if (previous.available && !previous.terminal) {
      await closePaywayTransaction(oldTranId);
    }

    const newTranId = crypto.randomBytes(10).toString('hex').toUpperCase();
    const checkout = createPaywayPurchaseForm({ transactionId: newTranId, orderId: ref.id, cents: o.cents, user: req.user, collectionName: 'orders' });
    const expiresAt = Date.now() + PAYWAY_LIFETIME_MINUTES * 60 * 1000;
    const now = new Date().toISOString();
    const updated = await db.runTransaction(async (t) => {
      const latest = await t.get(ref);
      if (!latest.exists) throw bad('Order not found', 404);
      const current = latest.data();
      if (current.uid !== req.user.uid || current.status !== 'awaiting_payment' || current.payment?.tranId !== oldTranId) {
        throw bad('This order changed while reopening payment. Refresh your orders and try again.', 409);
      }
      t.update(ref, {
        'payment.tranId': newTranId,
        'payment.expiresAt': expiresAt,
        'payment.createdAt': now,
        'payment.attempt': Number(current.payment?.attempt || 1) + 1,
        'payment.hostedCheckout': true,
        'payment.gatewayStatus': 'PENDING',
        'payment.lastCheckedAt': FV.delete(),
      });
      return true;
    });
    if (!updated) throw bad('Could not reopen this payment.', 409);
    await db.collection('paywayTransactions').doc(oldTranId).set({ orderId: ref.id, collection: 'orders', active: false, closedAt: now }, { merge: true });
    await db.collection('paywayTransactions').doc(newTranId).set({ orderId: ref.id, collection: 'orders', active: true, createdAt: now });
    return res.json({ orderId: ref.id, provider: 'payway', expiresAt, checkout: { action: checkout.action, fields: checkout.fields }, resumed: true });
  }

  res.json({ orderId: snap.id, qr: await qrForPayment(o.payment), expiresAt: o.payment.expiresAt,
    limited: !!o.needsCheck, provider: o.payment?.provider || 'bakong' });
}));

// Customer cancels an unpaid order to change the cart. Verify with the original gateway first.
app.post('/api/pay/cancel/:id', auth, wrap(async (req, res) => {
  pollLimit(req);
  const ref = db.collection('orders').doc(String(req.params.id)), s = await ref.get(), o = s.data();
  if (!s.exists || o.uid !== req.user.uid || o.type !== 'robux') throw bad('Order not found', 404);
  if (o.status !== 'awaiting_payment') return res.json({ ok: false, state: (await checkOrder(ref, o)).state });
  const r = await checkOrder(ref, o);
  if (r.state === 'limited') throw bad('We are still confirming payments right now. Please wait a few minutes before cancelling.', 409);
  if (r.state !== 'waiting' && r.state !== 'expired') return res.json({ ok: false, state: r.state }); // it was paid
  await db.runTransaction(async (t) => {
    const x = await t.get(ref);
    if (x.data().status === 'awaiting_payment') t.update(ref, { status: 'cancelled', cancelReason: 'customer', endedAt: new Date().toISOString() });
  });
  if (o.payment?.provider === 'payway' && o.payment?.tranId) await closePaywayTransaction(o.payment.tranId).catch((e) => console.warn('[payway] close after cancel failed', String(e?.message || e).slice(0, 120)));
  // Best effort: stop the Baray checkout link. A late payment is still picked up by the webhook.
  if (o.payment?.provider === 'baray' && o.payment?.intentId) {
    await fetch(BARAY_API + '/payments/cancel/' + encodeURIComponent(o.payment.intentId), { redirect: 'manual', signal: AbortSignal.timeout(8000) })
      .catch((e) => console.warn('[baray] cancel failed', String(e?.message || e).slice(0, 120)));
  }
  res.json({ ok: true });
}));

async function checkOrder(ref, stale, verifyWithBakong = true) {
  const snap = await ref.get();                                     // always judge the LATEST saved order, never a copy from earlier
  if (!snap.exists) return { state: 'expired' };
  const o = snap.data();
  if (isGateway(o.payment?.provider)) return checkPaywayOrder(ref, verifyWithBakong);
  if (o.status !== 'awaiting_payment' || !o.payment?.md5) return stateOfDoc(o);   // approved / processing / cancelled / expired ...: no Bakong request
  // A real Bakong answer received AFTER the QR closed is required before an order may be expired.
  const lookedAfterExpiry = () => { const c = bakongCache.get(o.payment.md5); return !!(c && c.valid && c.at >= o.payment.expiresAt); };
  const late = Date.now() > o.payment.expiresAt + FINAL_CHECK_MS && !o.needsCheck && !o.verifyQueued && lookedAfterExpiry();
  let paid = false, held = false;
  if (!late && verifyWithBakong) {
    try { paid = await bakongPaid(o.payment.md5, { kind: 'robux_order', id: ref.id, expectedCents: o.cents, uid: o.uid, ipHash: o.ipHash, expiresAt: o.payment.expiresAt }); }
    catch (e) { if (e.budget || e.retryable) held = true; else console.error('[payment] Bakong check failed', { id: ref.id, message: String(e?.message || e).slice(0, 180) }); }
  }
  if (!verifyWithBakong) {
    if (bakongVerificationDelayed() || o.needsCheck) return { state: 'limited', retryAt: bakongBlockedUntil || batchBrokenUntil || Date.now() + 60000 };
    return { state: 'waiting' };
  }
  if (paid) {
    const claimed = await db.runTransaction(async (t) => {          // re-read AFTER the Bakong request, then claim once
      const x = await t.get(ref);
      if (!x.exists || x.data().status !== 'awaiting_payment') return false;
      t.update(ref, { status: 'processing', 'payment.paid': true, 'payment.paidAt': new Date().toISOString() });
      return true;
    });
    if (claimed) { markPaid(o.uid, 'order'); if (o.guest && o.ipHash) markPaid(o.ipHash, 'gorder'); return { state: await deliver(ref, (await ref.get()).data()) }; }
    return stateOfDoc((await ref.get()).data() || {});
  }
  if (o.needsCheck && !bakongLimited() && !held) {
    await updateIfAwaiting(ref, { needsCheck: false, verificationRecoveredAt: new Date().toISOString() });
  }
  if ((bakongLimited() || held) && Date.now() < o.payment.expiresAt + LIMIT_HOLD_MS) {
    await updateIfAwaiting(ref, { needsCheck: true, limitedAt: new Date().toISOString() });
    return { state: 'limited', retryAt: held && !bakongLimited() ? Date.now() + 15 * 60000 : bakongBlockedUntil };
  }
  if (Date.now() > o.payment.expiresAt + 60000) {
    if (!lookedAfterExpiry() && Date.now() < o.payment.expiresAt + LIMIT_HOLD_MS) {
      // Bakong was never asked (or failed) after the QR closed: the customer may have paid. Hold it, do NOT expire.
      await updateIfAwaiting(ref, { needsCheck: true, limitedAt: new Date().toISOString(), 'payment.heldUnverified': true });
      return { state: 'limited', retryAt: bakongBlockedUntil || Date.now() + 60000 };
    }
    if (await updateIfAwaiting(ref, { status: 'expired', endedAt: new Date().toISOString(), needsCheck: false, verifyQueued: false })) return { state: 'expired' };
    return stateOfDoc((await ref.get()).data() || {});             // it changed meanwhile (paid / cancelled): report the real state
  }
  return { state: 'waiting' };
}

// The explicit customer 'I have paid, check now' action performs one rate-limited MD5 check.
// Automatic page updates read Firestore; the background worker performs batch checks.
app.get('/api/pay/status/:id', auth, wrap(async (req, res) => {
  pollLimit(req);
  const ref = db.collection('orders').doc(String(req.params.id)), s = await ref.get();
  if (!s.exists || s.data().uid !== req.user.uid || s.data().type !== 'robux') throw bad('Order not found', 404);
  res.json(await checkOrder(ref, s.data(), manualVerifyOk(ref.id)));
}));

// ---------- pay from balance ----------
app.post('/api/pay/balance', auth, member, wrap(async (req, res) => {
  const p = await parseOrder(req.body, req.user);
  await checkRobloxLimit(req.body, p);
  guardNew(req, 'order');
  // A double tap (or two tabs) must not charge twice and send the Robux twice.
  const lock = 'bal:' + req.user.uid;
  if (creatingOrders.has(lock)) throw bad('Your order is already processing. Please wait a moment.', 429);
  creatingOrders.add(lock);
  res.once('close', () => creatingOrders.delete(lock));
  if (p.pts) await checkPointsBalance(p.pts, req.user.uid, orderSig(p));
  const bref = db.collection('balances').doc(req.user.uid), ref = db.collection('orders').doc();
  await db.runTransaction(async (t) => {
    const b = await t.get(bref), have = b.exists ? b.data().cents || 0 : 0;
    if (have < p.cents) throw bad('Not enough balance');
    t.set(bref, { cents: have - p.cents, updatedAt: new Date().toISOString() }, { merge: true });
    t.set(db.collection('balanceTx').doc(), { uid: req.user.uid, cents: -p.cents, kind: 'spend', orderId: ref.id, at: new Date().toISOString() });
    t.set(ref, orderDoc(req.user, p, 'processing', { paidWith: 'balance', viewToken: crypto.randomBytes(12).toString('hex') }));
  });
  markPaid(req.user.uid, 'order');
  res.json({ orderId: ref.id, state: await deliver(ref, (await ref.get()).data()) });
}));

// ---------- top up balance ----------
app.post('/api/topup/create', auth, member, wrap(async (req, res) => {
  const cents = Math.round(Number(req.body.usd) * 100);
  if (!Number.isFinite(cents) || cents < 100 || cents > 10000) throw bad('Top-up must be $1 to $100');
  // Keep top-up QR reuse scoped to the currently selected gateway as well.
  const reuse = await reuseOrExpire('topups', req.user.uid, (x) => x.cents === cents && (x.payment?.provider || 'bakong') === PAYMENT_PROVIDER);
  if (reuse) {
    if (reuse.data().payment?.provider === 'baray') {
      const pay = await liveBarayPayment(reuse.ref || db.collection('topups').doc(reuse.id), reuse.data());
      if (!pay.paid) return res.json({ id: reuse.id, provider: 'baray', checkoutUrl: pay.checkoutUrl, expiresAt: pay.expiresAt });
    }
    return res.json({ id: reuse.id, checkoutUrl: reuse.data().payment?.checkoutUrl, qr: await qrForPayment(reuse.data().payment), expiresAt: reuse.data().payment.expiresAt, limited: !!reuse.data().needsCheck, provider: reuse.data().payment?.provider || 'bakong' });
  }
  guardNew(req, 'topup');
  const ref = db.collection('topups').doc();
  if (PAYMENT_PROVIDER === 'baray') {
    const k = await createBarayPayment({ orderId: ref.id, cents, back: '#topup' });
    await ref.set({ uid: req.user.uid, cents, status: 'awaiting_payment', date: new Date().toISOString(), payment: k });
    return res.json({ id: ref.id, checkoutUrl: k.checkoutUrl, expiresAt: k.expiresAt, provider: 'baray' });
  }
  if (PAYMENT_PROVIDER === 'payway') {
    const k = await createPaywayQR({ transactionId: ref.id, cents, user: req.user, collectionName: 'topups' });
    await ref.set({ uid: req.user.uid, cents, status: 'awaiting_payment', date: new Date().toISOString(), payment: k });
    console.log('[topup] ABA PayWay QR created', { id: ref.id, amount: cents / 100, expiresAt: k.expiresAt });
    return res.json({ id: ref.id, qr: k.qrImage, expiresAt: k.expiresAt, provider: 'payway', limited: false });
  }
  assertBakongReady();
  blockIfLimited();
  const k = makeKhqr(cents, ref.id.slice(0, 20));
  await ref.set({ uid: req.user.uid, cents, status: 'awaiting_payment', date: new Date().toISOString(), needsCheck: bakongVerificationDelayed(), verifyQueued: E.BAKONG_BATCH !== '0', payment: k });
  console.log('[topup] Bakong QR created', { id: ref.id, amount: cents / 100, expiresAt: k.expiresAt, md5Prefix: String(k.md5 || '').slice(0, 8) });
  res.json({ id: ref.id, qr: await qrImg(k.qrString), expiresAt: k.expiresAt, limited: bakongVerificationDelayed(), provider: 'bakong' });
}));

async function checkPaywayOrder(ref, verifyNow = true) {
  const snap = await ref.get();
  if (!snap.exists) return { state: 'expired' };
  const o = snap.data();
  if (!['awaiting_payment', 'expired', 'cancelled'].includes(o.status)) return stateOfDoc(o);
  if (!verifyNow) return o.status === 'awaiting_payment' ? { state: 'waiting' } : stateOfDoc(o);
  const tranId = String(o.payment?.tranId || o.payment?.intentId || '');
  if (!tranId) return { state: 'limited', retryAt: Date.now() + 60000 };
  let check;
  try { check = await checkGateway(o); }
  catch (e) { check = { available: false, message: String(e?.message || e).slice(0, 160) }; }
  if (!check.available && check.notFound) {
    // ABA has no such transaction (popup never opened): nothing was paid. Never hold or revive it.
    if (o.status !== 'awaiting_payment') return { state: 'expired' };
    if (Date.now() <= Number(o.payment?.expiresAt || 0) + 60000) return { state: 'waiting' };
    if (await updateIfAwaiting(ref, { status: 'expired', endedAt: new Date().toISOString(), needsCheck: false, verifyQueued: false })) return { state: 'expired' };
    return { state: 'processing' };
  }
  if (!check.available) {
    // A late callback can arrive after the QR expired. Re-queue the record if
    // PayWay is temporarily unreachable so the worker does not miss that payment.
    if (['expired', 'cancelled'].includes(o.status)) {
      await db.runTransaction(async (t) => {
        const latest = await t.get(ref);
        if (latest.exists && ['expired', 'cancelled'].includes(latest.data().status)) {
          t.update(ref, { status: 'awaiting_payment', needsCheck: true, verifyQueued: true, 'payment.verificationDeferredAt': new Date().toISOString() });
        }
      });
    }
    console.warn('[payway] order verification deferred', { id: ref.id, message: check.message || 'API unavailable' });
    return { state: 'limited', retryAt: Date.now() + 60000 };
  }
  if (check.mismatch) {
    await db.runTransaction(async (t) => {
      const latest = await t.get(ref);
      if (latest.exists && ['awaiting_payment', 'expired', 'cancelled'].includes(latest.data().status)) {
        t.update(ref, { 'payment.verificationMismatch': true, 'payment.lastCheckedAt': new Date().toISOString(), 'payment.gatewayStatus': check.paymentStatus, flags: FV.arrayUnion('payway-amount-or-currency-mismatch') });
      }
    });
    console.error('[payway] paid status did not match order amount/currency; held for manual review', { id: ref.id, expectedCents: o.cents, receivedAmount: check.amount, currency: check.currency });
    return { state: 'limited', retryAt: Date.now() + 60000 };
  }
  if (check.paid) {
    const claimed = await db.runTransaction(async (t) => {
      const latest = await t.get(ref);
      if (!latest.exists || !['awaiting_payment', 'expired', 'cancelled'].includes(latest.data().status) || latest.data().credited) return false;
      t.update(ref, {
        status: 'processing', 'payment.paid': true, 'payment.paidAt': new Date().toISOString(),
        'payment.gatewayStatus': check.paymentStatus || 'PAID', 'payment.apv': check.apv || '',
        'payment.bankRef': check.bankRef || '', 'payment.transactionDate': check.transactionDate || '',
        'payment.lastCheckedAt': new Date().toISOString(), needsCheck: false, verifyQueued: false, endedAt: FV.delete(),
      });
      return true;
    });
    if (claimed) {
      markPaid(o.uid, 'order');
      if (o.guest && o.ipHash) markPaid(o.ipHash, 'gorder');
      return { state: await deliver(ref, (await ref.get()).data()) };
    }
    return stateOfDoc((await ref.get()).data() || {});
  }
  const now = Date.now();
  if (o.status === 'awaiting_payment' && (check.terminal || (o.payment?.expiresAt && now > o.payment.expiresAt + 60000))) {
    const finalStatus = await db.runTransaction(async (t) => {
      const latest = await t.get(ref);
      if (!latest.exists) return 'missing';
      const status = latest.data().status;
      if (!['awaiting_payment', 'expired', 'cancelled'].includes(status)) return status;
      t.update(ref, { status: 'expired', endedAt: new Date().toISOString(), 'payment.lastCheckedAt': new Date().toISOString(), 'payment.gatewayStatus': check.paymentStatus || 'UNPAID' });
      return 'expired';
    });
    return { state: finalStatus === 'expired' ? 'expired' : stateOfDoc((await ref.get()).data() || {}).state };
  }
  await ref.update({ 'payment.lastCheckedAt': new Date().toISOString(), 'payment.gatewayStatus': check.paymentStatus || 'PENDING' }).catch(() => {});
  return { state: o.status === 'awaiting_payment' ? 'waiting' : 'expired' };
}

async function checkPaywayTopup(ref, verifyNow = true) {
  const snap = await ref.get();
  if (!snap.exists) return { state: 'expired' };
  const o = snap.data();
  if (o.status === 'paid') return { state: 'done', cents: o.cents };
  if (!['awaiting_payment', 'expired', 'cancelled'].includes(o.status)) return { state: o.status === 'pending' ? 'review' : 'expired' };
  if (!verifyNow) return { state: o.status === 'awaiting_payment' ? 'waiting' : 'expired' };
  const tranId = String(o.payment?.tranId || o.payment?.intentId || '');
  if (!tranId) return { state: 'limited', retryAt: Date.now() + 60000 };
  let check;
  try { check = await checkGateway(o); }
  catch (e) { check = { available: false, message: String(e?.message || e).slice(0, 160) }; }
  if (!check.available && check.notFound) {
    // ABA has no such transaction (popup never opened): nothing was paid. Never hold or revive it.
    if (o.status !== 'awaiting_payment') return { state: 'expired' };
    if (Date.now() <= Number(o.payment?.expiresAt || 0) + 60000) return { state: 'waiting' };
    if (await updateIfAwaiting(ref, { status: 'expired', endedAt: new Date().toISOString(), needsCheck: false, verifyQueued: false })) return { state: 'expired' };
    return { state: 'processing' };
  }
  if (!check.available) {
    if (['expired', 'cancelled'].includes(o.status)) {
      await db.runTransaction(async (t) => {
        const latest = await t.get(ref);
        if (latest.exists && ['expired', 'cancelled'].includes(latest.data().status)) {
          t.update(ref, { status: 'awaiting_payment', needsCheck: true, verifyQueued: true, 'payment.verificationDeferredAt': new Date().toISOString() });
        }
      });
    }
    console.warn('[payway] top-up verification deferred', { id: ref.id, message: check.message || 'API unavailable' });
    return { state: 'limited', retryAt: Date.now() + 60000 };
  }
  if (check.mismatch) {
    await db.runTransaction(async (t) => {
      const latest = await t.get(ref);
      if (latest.exists && ['awaiting_payment', 'expired', 'cancelled'].includes(latest.data().status)) {
        t.update(ref, { 'payment.verificationMismatch': true, 'payment.lastCheckedAt': new Date().toISOString(), 'payment.gatewayStatus': check.paymentStatus, flags: FV.arrayUnion('payway-amount-or-currency-mismatch') });
      }
    });
    console.error('[payway] top-up paid status did not match amount/currency; held for manual review', { id: ref.id, expectedCents: o.cents, receivedAmount: check.amount, currency: check.currency });
    return { state: 'limited', retryAt: Date.now() + 60000 };
  }
  if (check.paid) {
    const result = await db.runTransaction(async (t) => {
      const latest = await t.get(ref);
      if (!latest.exists) return { credited: false, status: 'missing' };
      const current = latest.data();
      if (current.status === 'paid') return { credited: true, alreadyPaid: true };
      if (!['awaiting_payment', 'expired', 'cancelled'].includes(current.status)) return { credited: false, status: current.status };
      const bref = db.collection('balances').doc(current.uid);
      const balanceSnap = await t.get(bref);
      const before = balanceSnap.exists ? Number(balanceSnap.data().cents || 0) : 0;
      const now = new Date().toISOString();
      t.set(bref, { cents: before + Number(current.cents), updatedAt: now }, { merge: true });
      t.set(db.collection('balanceTx').doc(), { uid: current.uid, cents: current.cents, kind: 'topup', topupId: ref.id, at: now });
      t.update(ref, { status: 'paid', paidAt: now, 'payment.gatewayStatus': check.paymentStatus || 'PAID', 'payment.apv': check.apv || '', 'payment.bankRef': check.bankRef || '', 'payment.lastCheckedAt': now, endedAt: FV.delete() });
      return { credited: true, before, after: before + Number(current.cents) };
    });
    if (result.credited) {
      if (!result.alreadyPaid) markPaid(o.uid, 'topup');
      console.log('[topup] ABA PayWay balance credited', { id: ref.id, amount: o.cents / 100, alreadyPaid: !!result.alreadyPaid });
      return { state: 'done', cents: o.cents };
    }
    return { state: result.status === 'paid' ? 'done' : 'expired', cents: o.cents };
  }
  const now = Date.now();
  if (o.status === 'awaiting_payment' && (check.terminal || (o.payment?.expiresAt && now > o.payment.expiresAt + 60000))) {
    const finalStatus = await db.runTransaction(async (t) => {
      const latest = await t.get(ref);
      if (!latest.exists) return 'missing';
      const status = latest.data().status;
      if (!['awaiting_payment', 'expired', 'cancelled'].includes(status)) return status;
      t.update(ref, { status: 'expired', endedAt: new Date().toISOString(), 'payment.lastCheckedAt': new Date().toISOString(), 'payment.gatewayStatus': check.paymentStatus || 'UNPAID' });
      return 'expired';
    });
    return { state: finalStatus === 'expired' ? 'expired' : finalStatus === 'paid' ? 'done' : 'expired', cents: o.cents };
  }
  await ref.update({ 'payment.lastCheckedAt': new Date().toISOString(), 'payment.gatewayStatus': check.paymentStatus || 'PENDING' }).catch(() => {});
  return { state: o.status === 'awaiting_payment' ? 'waiting' : 'expired' };
}

// ABA sends a notification after payment. This callback is only a wake-up signal:
// never deliver or credit from its body; always verify tran_id with Check Transaction first.
app.post('/api/payway/callback', wrap(async (req, res) => {
  const tranId = String(req.body?.tran_id || '').trim().slice(0, 20);
  if (!tranId) return res.status(400).send('Missing tran_id');
  if (limited('payway-callback:' + clientIp(req), 120, 60000)) return res.status(429).send('Too many callbacks');
  try {
    const mappingSnap = await db.collection('paywayTransactions').doc(tranId).get();
    const mapping = mappingSnap.exists ? mappingSnap.data() : null;
    if (mapping && mapping.active === false) return res.status(200).send('Closed transaction');
    if (mapping) {
      const orderId = mapping.orderId || tranId;
      if (mapping.collection === 'topups') {
        const topupRef = db.collection('topups').doc(orderId), topupSnap = await topupRef.get();
        if (topupSnap.exists && topupSnap.data().payment?.provider === 'payway' && topupSnap.data().payment?.tranId === tranId) {
          await checkTopup(topupRef, topupSnap.data(), true);
        }
      } else {
        const orderRef = db.collection('orders').doc(orderId), orderSnap = await orderRef.get();
        if (orderSnap.exists && orderSnap.data().payment?.provider === 'payway' && orderSnap.data().payment?.tranId === tranId) {
          await checkOrder(orderRef, orderSnap.data(), true);
        }
      }
    } else {
      // Backward-compatible lookup for older order/top-up records created before the mapping collection.
      const orderRef = db.collection('orders').doc(tranId), topupRef = db.collection('topups').doc(tranId);
      const [orderSnap, topupSnap] = await Promise.all([orderRef.get(), topupRef.get()]);
      if (orderSnap.exists && orderSnap.data().payment?.provider === 'payway') await checkOrder(orderRef, orderSnap.data(), true);
      else if (topupSnap.exists && topupSnap.data().payment?.provider === 'payway') await checkTopup(topupRef, topupSnap.data(), true);
    }
  } catch (e) {
    console.error('[payway] callback verification failed:', String(e?.message || e).slice(0, 160));
  }
  // Acknowledge the notification; periodic reconciliation and the customer status
  // endpoint will retry verification if PayWay's check API is temporarily unavailable.
  return res.status(200).send('OK');
}));

app.post('/api/order/pay/:id', wrap(async (req, res) => {
  pollLimit(req);
  const ref = db.collection('orders').doc(String(req.params.id).slice(0, 40)), snap = await ref.get();
  const o = snap.exists ? snap.data() : null;
  if (!o || !o.viewToken || req.body?.k !== o.viewToken) throw bad('Order not found', 404);
  if (o.status !== 'awaiting_payment' || o.payment?.provider !== 'baray' || !(o.payment.expiresAt > Date.now())) throw bad('This payment has expired. Please create a new order.', 410);
  const pay = await liveBarayPayment(ref, o);
  if (pay.paid) await checkOrder(ref, o, true);
  res.json({ paid: !!pay.paid, checkoutUrl: pay.paid ? '' : pay.checkoutUrl });
}));

// Extra gateway collections mounted by feature modules (e.g. mlorders from mlbb.js): [collection, check(ref, data, verify)].
const extraGatewayChecks = [];
// Baray webhook. Only encrypted_order_id is used, and the payment is re-checked with Baray before anything is released.
// Order states are claimed in transactions, so duplicate or replayed deliveries cannot deliver or credit twice.
app.post('/api/baray/webhook', wrap(async (req, res) => {
  if (limited('baray-webhook:' + clientIp(req), 120, 60000)) return res.status(503).send('Busy');
  if (!barayConfigStatus().ready) return res.status(503).send('Not configured');
  let id = '';
  try { id = barayDecrypt(req.body?.encrypted_order_id); } catch {}
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return res.status(400).send('Bad payload');
  for (const [col, check] of [['orders', checkOrder], ['topups', checkTopup], ...extraGatewayChecks]) {
    const ref = db.collection(col).doc(id), snap = await ref.get();
    if (!snap.exists || snap.data().payment?.provider !== 'baray') continue;
    let data = snap.data();
    const bank = String(req.body?.bank || '');
    if (/^[A-Z]{2,12}$/.test(bank) && !data.payment.paidBank) { await ref.update({ 'payment.paidBank': bank }); data = (await ref.get()).data(); }
    const result = await check(ref, data, true);
    // Not confirmed yet: a 5xx makes Baray retry the delivery.
    if (['limited', 'waiting'].includes(result.state)) return res.status(503).send('Retry');
    return res.status(200).send('OK');
  }
  return res.status(200).send('Unknown order');
}));

async function checkTopup(ref, stale, verifyWithBakong = true) {
  const snap = await ref.get();                                     // latest saved top-up, never a stale copy
  if (!snap.exists) return { state: 'expired' };
  const o = snap.data();
  if (isGateway(o.payment?.provider)) return checkPaywayTopup(ref, verifyWithBakong);
  if (o.status === 'paid') return { state: 'done', cents: o.cents };
  if (o.status !== 'awaiting_payment') return { state: 'expired' };   // cancelled / expired: no Bakong request
  if (!o.payment?.md5) throw new Error('Top-up record is missing its KHQR MD5');
  const late = Date.now() > o.payment.expiresAt + FINAL_CHECK_MS && !o.needsCheck && !o.verifyQueued;

  let paid = false, held = false;
  if (!late && verifyWithBakong) {
    try { paid = await bakongPaid(o.payment.md5, { kind: 'topup', id: ref.id, expectedCents: o.cents, uid: o.uid, expiresAt: o.payment.expiresAt }); }
    catch (e) { if (e.budget || e.retryable) held = true; else console.error('[topup] Bakong check failed', { id: ref.id, message: String(e?.message || e).slice(0, 180) }); }
  }
  if (!verifyWithBakong) {
    if (bakongVerificationDelayed() || o.needsCheck) return { state: 'limited', retryAt: bakongBlockedUntil || batchBrokenUntil || Date.now() + 60000 };
    return { state: 'waiting' };
  }

  if (paid) {
    const result = await db.runTransaction(async (t) => {
      const x = await t.get(ref);
      if (!x.exists) return { credited: false, status: 'missing' };
      const current = x.data();
      if (current.status === 'paid') return { credited: true, alreadyPaid: true };
      if (current.status !== 'awaiting_payment') return { credited: false, status: current.status };
      const bref = db.collection('balances').doc(current.uid);
      const b = await t.get(bref);
      const before = b.exists ? Number(b.data().cents || 0) : 0;
      const now = new Date().toISOString();
      t.set(bref, { cents: before + Number(current.cents), updatedAt: now }, { merge: true });
      t.set(db.collection('balanceTx').doc(), { uid: current.uid, cents: current.cents, kind: 'topup', topupId: ref.id, at: now });
      t.update(ref, { status: 'paid', paidAt: now });
      return { credited: true, before, after: before + Number(current.cents) };
    });
    if (result.credited) {
      if (!result.alreadyPaid) markPaid(o.uid, 'topup');
      console.log('[topup] balance credited', { id: ref.id, amount: o.cents / 100, alreadyPaid: !!result.alreadyPaid });
      return { state: 'done', cents: o.cents };
    }
    console.error('[topup] paid at Bakong but record was not awaiting_payment', { id: ref.id, status: result.status });
    return { state: result.status === 'paid' ? 'done' : 'expired', cents: o.cents };
  }

  if (o.needsCheck && !bakongLimited() && !held) {
    await updateIfAwaiting(ref, { needsCheck: false, verificationRecoveredAt: new Date().toISOString() });
  }
  if ((bakongLimited() || held) && Date.now() < o.payment.expiresAt + LIMIT_HOLD_MS) {
    await updateIfAwaiting(ref, { needsCheck: true, limitedAt: new Date().toISOString() });
    return { state: 'limited', retryAt: held && !bakongLimited() ? Date.now() + 15 * 60000 : bakongBlockedUntil };
  }
  if (Date.now() > o.payment.expiresAt + 60000) {
    const finalStatus = await db.runTransaction(async (t) => {
      const latest = await t.get(ref);
      if (!latest.exists) return 'missing';
      const status = latest.data().status;
      if (status !== 'awaiting_payment') return status;
      t.update(ref, { status: 'expired', endedAt: new Date().toISOString() });
      return 'expired';
    });
    if (finalStatus === 'paid') return { state: 'done', cents: o.cents };
    return { state: 'expired' };
  }
  return { state: 'waiting' };
}

// Top-up status is also read-only for clients; verification is done by the shared worker.
app.get('/api/topup/status/:id', auth, member, wrap(async (req, res) => {
  pollLimit(req);
  const ref = db.collection('topups').doc(String(req.params.id)), s = await ref.get();
  if (!s.exists || s.data().uid !== req.user.uid) throw bad('Not found', 404);
  res.json(await checkTopup(ref, s.data(), manualVerifyOk(ref.id)));
}));

// ---------- background jobs ----------
// 1) Re-check payments that were waiting while Bakong's daily limit was reached.
async function sweepLimited() {
  // batchCheck owns reconciliation when enabled; this legacy single-check sweep is only for opt-out mode.
  if (E.BAKONG_BATCH !== '0' || bakongLimited()) return;
  for (const col of ['topups', 'orders']) {
    const snap = await db.collection(col).where('needsCheck', '==', true).where('status', '==', 'awaiting_payment').limit(10).get();
    for (const d of snap.docs) {
      if (bakongLimited()) return;
      try { await (col === 'topups' ? checkTopup(d.ref, d.data()) : checkOrder(d.ref, d.data())); }
      catch (e) { console.error('[sweep] check failed', { col, id: d.id, message: String(e?.message || e).slice(0, 180) }); }
    }
  }
}
setInterval(() => sweepLimited().catch((e) => console.error('[sweep]', String(e?.message || e).slice(0, 180))), 5 * 60 * 1000).unref();

// 2) Unpaid QRs become 'expired' ~10 minutes after creation (every minute). No Bakong call is used here.
async function expireStale() {
  let n = 0;
  for (const col of ['orders', 'topups']) {
    const snap = await db.collection(col).where('status', '==', 'awaiting_payment').limit(300).get();
    for (const d of snap.docs) {
      const x = d.data(), exp = x.payment?.expiresAt;
      if (!exp || Date.now() < exp + 60000) continue;
      if ((x.needsCheck || x.verifyQueued) && Date.now() < exp + LIMIT_HOLD_MS) continue; // may already be paid; let the shared checker reconcile it
      if (++n > 20 || bgBudgetUsed()) return;
      await (col === 'topups' ? checkTopup(d.ref, x) : checkOrder(d.ref, x)) // checks Bakong once, then expires if unpaid
        .catch((e) => console.error('[expire]', d.id, String(e?.message || e).slice(0, 120)));
    }
  }
}
setInterval(() => expireStale().catch((e) => console.error('[expire]', String(e?.message || e).slice(0, 180))), 60 * 1000).unref();

function requireAdmin(req) {                      // verified owner, Google login, signed in within the last 12 hours
  if (!req.user.email_verified || !ADMINS.includes(String(req.user.email).toLowerCase())) throw bad('Not allowed', 403);
  if (req.user.firebase?.sign_in_provider !== 'google.com' || Date.now() / 1000 - Number(req.user.auth_time || 0) > 43200) throw bad('Please sign in again on the admin page', 403);
}
const auditAdmin = (req, type, orderId) => db.collection('adminActions').add({ type, orderId, by: req.user.email, at: new Date().toISOString() }).catch(() => {});
// One-time fix: give the spin chance / bonus PTS to Bakong orders that were already approved before this update.
const ADMINS = (E.ADMIN_EMAILS || 'songremie@gmail.com,remiesong@gmail.com').split(',').map((x) => x.trim().toLowerCase());
app.post('/api/admin/backfill-rewards', auth, wrap(async (req, res) => {
  requireAdmin(req);
  const snap = await db.collection('orders').where('auto', '==', true).where('status', '==', 'approved').limit(500).get();
  let spins = 0, pts = 0, orders = 0;
  for (const d of snap.docs) {
    const x = d.data();
    if (x.spinGranted && x.ptsAwarded) continue;
    const r = await rewardOrder(d.ref);
    if (r) { orders++; spins += r.spin ? 1 : 0; pts += r.pts; }
  }
  res.json({ checked: snap.size, fixedOrders: orders, spinsGiven: spins, ptsGiven: pts });
}));

// Recovery for a customer who PAID but whose order shows expired / cancelled / unpaid.
// 1) Re-check: asks the order's original payment provider to verify it, reopening only for reconciliation.
app.post('/api/admin/order/:id/recheck', auth, wrap(async (req, res) => {
  requireAdmin(req);
  if (limited('adm:recheck:' + req.user.uid, 20, 3600e3)) throw bad('Too many re-checks. Please wait a while.', 429);
  const ref = db.collection('orders').doc(String(req.params.id)), s = await ref.get();
  if (!s.exists) throw bad('Order not found', 404);
  const o = s.data();
  if (!o.auto || o.type !== 'robux' || !(o.payment?.md5 || (o.payment?.provider === 'payway' && o.payment?.tranId) || (o.payment?.provider === 'baray' && o.payment?.intentId))) throw bad('This order does not have a supported automatic payment reference.');
  if (['expired', 'cancelled'].includes(o.status)) {
    await db.runTransaction(async (t) => {
      const x = await t.get(ref);
      if (['expired', 'cancelled'].includes(x.data().status)) t.update(ref, { status: 'awaiting_payment', needsCheck: true, verifyQueued: true, endedAt: FV.delete(), 'payment.reopenedBy': req.user.email, 'payment.reopenedAt': new Date().toISOString() });
    });
  }
  await auditAdmin(req, 'recheck', ref.id);
  const r = await checkOrder(ref, null, true);
  res.json({ state: r.state, note: r.state === 'limited' ? 'The payment gateway is busy or unavailable; the order is kept open for verification.' : r.state === 'expired' ? 'The gateway has no confirmed payment for this order.' : '' });
}));
// 2) Confirm paid: only after the owner independently verifies the matching payment in the bank/merchant app. Sends the Robux.
app.post('/api/admin/order/:id/confirm-paid', auth, wrap(async (req, res) => {
  requireAdmin(req);
  if (limited('adm:confirm:' + req.user.uid, 30, 3600e3)) throw bad('Too many confirmations. Please wait a while.', 429);
  const ref = db.collection('orders').doc(String(req.params.id));
  const claimed = await db.runTransaction(async (t) => {
    const x = await t.get(ref);
    if (!x.exists) throw bad('Order not found', 404);
    const o = x.data();
    if (!o.auto || o.type !== 'robux') throw bad('Only automatic Robux orders can be confirmed here.');
    if (!['awaiting_payment', 'expired', 'cancelled'].includes(o.status) || o.credited) return false;
    t.update(ref, { status: 'processing', 'payment.paid': true, 'payment.paidAt': new Date().toISOString(), 'payment.manualConfirmedBy': req.user.email,
      flags: FV.arrayUnion('admin-confirmed-paid'), needsCheck: false, verifyQueued: false, endedAt: FV.delete() });
    return true;
  });
  if (!claimed) return res.json({ state: stateOfDoc((await ref.get()).data() || {}).state, note: 'This order is already paid, delivered or refunded. Nothing was changed.' });
  await auditAdmin(req, 'confirm-paid', ref.id);
  const fresh = (await ref.get()).data();
  markPaid(fresh.uid, 'order');
  res.json({ state: await deliver(ref, fresh) });
}));

// Paid orders waiting for stock: retry every 2 min; after STOCK_WAIT_HOURS refund to the customer's balance.
let stockBusy = false, lowStockTold = false;
const LOW_STOCK_ALERT = Number(E.LOW_STOCK_ALERT) || 1000;
async function retryStock() {
  if (stockBusy) return;
  stockBusy = true;
  try {
  const level = await supplierStock().catch(() => null);
  if (level !== null && level < LOW_STOCK_ALERT && !lowStockTold) lowStockTold = await tellAdmin(`📉 Supplier stock is low: ${level} Robux`);
  if (level !== null && level >= LOW_STOCK_ALERT) lowStockTold = false;
  const snap = await db.collection('orders').where('stockWait', '==', true).limit(200).get();
  for (const d of snap.docs) {
    const x = d.data();
    if (x.status !== 'pending') { await d.ref.update({ stockWait: false }); continue; }
    if (STOCK_WAIT_MS && Date.now() - new Date(x.stockSince || x.date).getTime() > STOCK_WAIT_MS) {
      await d.ref.update({ stockWait: false });
      await creditBack(d.ref, x, 'stock did not return in time'); continue;
    }
    const inStock = await supplierStock().catch(() => null);
    if (inStock !== null && inStock < robuxOf(x)) {
      if (x.stockSeen !== inStock) await d.ref.update({ stockSeen: inStock }); // shown on the admin card
      continue;
    }
    const claimed = await db.runTransaction(async (t) => {
      const c = (await t.get(d.ref)).data();
      if (!c || c.status !== 'pending' || !c.stockWait) return false;
      t.update(d.ref, { status: 'processing', stockWait: false });
      return true;
    });
    if (claimed) {
      const state = await deliver(d.ref, (await d.ref.get()).data()).catch((e) => console.error('[stock retry]', d.id, String(e?.message || e).slice(0, 160)));
      if (state === 'done') await tellAdmin(`✅ Stock is back: sent ${robuxOf(x)} Robux to @${x.fields?.roblox || '?'}\nOrder: ${d.id}`);
    }
  }
  } finally { stockBusy = false; }
}
setInterval(() => retryStock().catch((e) => console.error('[stock retry]', String(e?.message || e).slice(0, 180))), 60 * 1000).unref();

// ---------- manual sending while waiting for stock ----------
app.get('/api/reseller/me', auth, wrap(async (req, res) => {
  const t = await resellerPrices(req.user);
  res.json({ tiers: t ? t.map(([a, p]) => ({ a, p })) : null });
}));
app.get('/api/admin/reseller', auth, wrap(async (req, res) => {
  requireAdmin(req);
  const d = (await resellerDoc().get()).data() || {};
  res.json({ emails: d.emails || [], tiers: d.tiers || [] });
}));
app.post('/api/admin/reseller', auth, wrap(async (req, res) => {
  requireAdmin(req);
  const emails = [...new Set((Array.isArray(req.body?.emails) ? req.body.emails : []).map((e) => String(e).trim().toLowerCase())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))].slice(0, 500);
  const tiers = (Array.isArray(req.body?.tiers) ? req.body.tiers : []).map((t) => ({ a: Math.floor(Number(t.a)), p: Math.round(Number(t.p) * 100) / 100 }))
    .filter((t) => t.a >= 50 && t.a <= 10000 && t.p > 0).slice(0, 40);
  await resellerDoc().set({ emails, tiers, at: Date.now(), by: req.user.email });
  await auditAdmin(req, 'reseller-save', 'reseller');
  res.json({ emails, tiers });
}));

app.get('/api/stock-status', wrap(async (req, res) => {
  pollLimit(req);
  const n = await supplierStock().catch(() => null); // only yes/no is public, never the number
  res.json({ ready: n === null ? null : n >= (Number(E.STOCK_READY_MIN) || 500) });
}));

// Customer asks for help with an order: the owner gets the real details from the server, not a screenshot.
app.post('/api/order/support/:id', wrap(async (req, res) => {
  const ref = db.collection('orders').doc(String(req.params.id).slice(0, 40)), snap = await ref.get();
  const o = snap.exists ? snap.data() : null;
  if (!o || !o.viewToken || req.body?.k !== o.viewToken) throw bad('Order not found', 404);
  if (limited('support:' + ref.id, 3, 3600000) || limited('support-ip:' + clientIp(req), 10, 3600000)) return res.json({ ok: true });
  await tellAdmin(alertText('💬 Customer is contacting support', ref.id, o, `status ${o.status}${o.payment?.paidAt ? ', paid ' + o.payment.paidAt : ''}`));
  res.json({ ok: true });
}));

// ---------- nightly summary at 21:00 Cambodia time ----------
async function dailySummary() {
  const now = new Date(Date.now() + 7 * 3600e3), day = now.toISOString().slice(0, 10);
  if (!TG_TOKEN || !TG_CHAT || now.getUTCHours() < 21) return;
  const mark = db.collection('private').doc('summary');
  const mine = await db.runTransaction(async (t) => {
    if ((await t.get(mark)).data()?.day === day) return false;
    t.set(mark, { day });
    return true;
  });
  if (!mine) return;
  const sales = (await db.collection('accounting').where('date', '==', day).get()).docs.map((d) => d.data()).filter((x) => x.kind === 'sale' && !x.undone);
  const sum = (k) => sales.reduce((n, x) => n + (Number(x[k]) || 0), 0);
  const open = (await db.collection('orders').where('status', 'in', ['pending', 'processing']).limit(200).get()).size;
  const stock = await supplierStock().catch(() => null);
  await tellAdmin(`📊 Tinhmk summary ${day}\nSales: ${sales.length}\nRevenue: $${sum('revenue').toFixed(2)}\nProfit: $${(sum('revenue') - sum('cost')).toFixed(2)}\nOrders still waiting: ${open}\nSupplier stock: ${stock === null ? 'unknown' : stock + ' Robux'}`);
}
setInterval(() => dailySummary().catch((e) => console.error('[summary]', String(e?.message || e).slice(0, 160))), 5 * 60 * 1000).unref();

app.post('/api/admin/stock-check', auth, wrap(async (req, res) => {
  requireAdmin(req);
  if (limited('adm:stock:' + req.user.uid, 10, 60000)) throw bad('Please wait a moment.', 429);
  stockCache.at = 0;
  await retryStock();
  res.json({ stock: await supplierStock().catch(() => null) });
}));

app.get('/api/admin/stock-orders', auth, wrap(async (req, res) => {
  requireAdmin(req);
  const col = db.collection('orders');
  const snaps = await Promise.all([col.where('stockWait', '==', true).limit(200).get(), col.where('manualHold', '==', true).limit(200).get()]);
  const orders = snaps.flatMap((q) => q.docs).map((d) => {
    const o = d.data();
    return { id: d.id, roblox: String(o.fields?.roblox || ''), robux: robuxOf(o), usd: Number(o.cents || 0) / 100, since: o.stockSince || o.date, held: !!o.manualHold, by: o.manualBy || '' };
  }).sort((a, b) => String(a.since).localeCompare(String(b.since)));
  res.json({ orders });
}));
// hold = "I will send it" (stops auto send). sent = done by hand. auto = not sent, resume auto. refund = money back.
app.post('/api/admin/order/:id/manual', auth, wrap(async (req, res) => {
  requireAdmin(req);
  const action = String(req.body?.action || '');
  if (!['hold', 'sent', 'auto', 'refund'].includes(action)) throw bad('Unknown action');
  const ref = db.collection('orders').doc(String(req.params.id));
  await db.runTransaction(async (t) => {
    const o = (await t.get(ref)).data();
    const ok = o && o.status === 'pending' && !o.credited && (action === 'hold' ? o.stockWait : o.manualHold);
    if (!ok) throw bad('This order changed (maybe already sent automatically). Refresh before doing anything.', 409);
    if (action === 'hold') t.update(ref, { stockWait: false, manualHold: true, manualBy: req.user.email });
    if (action === 'auto') t.update(ref, { stockWait: true, manualHold: false });
    if (action === 'refund') t.update(ref, { status: 'processing', manualHold: false });
    if (action === 'sent') t.update(ref, {
      status: 'approved', manualHold: false, flags: FV.arrayUnion('sent-manually'),
      delivery: `✅ Successful! ${robuxOf(o).toLocaleString()} Robux was sent to @${o.fields?.roblox || ''}. Thank you for shopping with Tinhmk Store! 🎀`,
    });
  });
  await auditAdmin(req, 'manual-' + action, ref.id);
  if (action === 'sent') await rewardOrder(ref).catch((e) => console.error('[reward] failed', ref.id, String(e?.message || e).slice(0, 160)));
  if (action === 'refund') await creditBack(ref, (await ref.get()).data(), 'refunded by admin while waiting for stock');
  res.json({ ok: true });
}));

// After the owner reviewed a paid order (and checked the supplier), send it through the supplier.
app.post('/api/admin/order/:id/send', auth, wrap(async (req, res) => {
  requireAdmin(req);
  if (limited('adm:send:' + req.user.uid, 30, 3600e3)) throw bad('Too many sends. Please wait a while.', 429);
  const ref = db.collection('orders').doc(String(req.params.id));
  await db.runTransaction(async (t) => {          // claim once, so two taps can never send twice
    const o = (await t.get(ref)).data();
    const paid = o && (o.payment?.paid || o.paidWith === 'balance');
    if (!paid || !o.auto || o.type !== 'robux' || o.status !== 'pending' || o.credited || o.stockWait || o.manualHold || !(o.flags || []).includes('paid-needs-review'))
      throw bad('This order cannot be sent now. It may already be sent or waiting for stock.', 409);
    t.update(ref, { status: 'processing', flags: FV.arrayRemove('paid-needs-review') });
  });
  await auditAdmin(req, 'send-after-review', ref.id);
  const state = await deliver(ref, (await ref.get()).data());
  const o = (await ref.get()).data();
  res.json({ state, status: o.status, waiting: !!o.stockWait, reason: o.status === 'approved' ? '' : String(o.supplierError || '') });
}));

// ---------- ONE shared checker for waiting QRs: hybrid schedule ----------
//   0 pending orders       -> no Bakong request
//   1 pending order        -> 1 request for that single MD5
//   2-50 pending orders    -> 1 batch request (MD5 list)
//   51-100 pending orders  -> 2 batch requests (50 MD5 each)
//   paid / expired / cancelled orders are never checked again
// New orders are checked promptly, older ones less often, and a daily-budget governor slows
// everything down as the quota is used (the Firestore counter in reserveBakongCheck is the hard stop).
const BAKONG_BATCH_URL = E.BAKONG_BATCH_URL || 'https://api-bakong.nbc.gov.kh/v1/check_transaction_by_md5_list';
const BAKONG_BATCH_RETRY_MS = Math.max(10 * 60e3, (Number(E.BAKONG_BATCH_RETRY_HOURS) || 6) * 3600e3);
const BAKONG_WORKER_TICK_MS = Math.max(5000, Number(E.BAKONG_WORKER_TICK_MS) || 10000);          // how often the worker looks for work
const BAKONG_NEW_CHECK_MS = Math.max(10, Number(E.BAKONG_NEW_CHECK_SECONDS) || 30) * 1000;       // gap between checks of a NEW order
const BAKONG_SINGLES_PER_TICK = Math.max(1, Math.min(5, Number(E.BAKONG_SINGLE_PER_TICK) || 1)); // single checks per tick when the list API is down
function checkEveryMs(ageMs) {                      // how long to wait between two looks at the same order
  if (ageMs < 2 * 60e3) return BAKONG_NEW_CHECK_MS;                                  // first 2 min: prompt
  if (ageMs < 6 * 60e3) return Math.max(BAKONG_NEW_CHECK_MS * 3, 90e3);               // 2-6 min: slower
  if (ageMs < WINDOW_MS + FINAL_CHECK_MS) return Math.max(BAKONG_NEW_CHECK_MS * 6, 180e3); // until the payment window ends
  return 10 * 60e3;                                                                   // held after expiry (rare)
}
function paceFactor() {                              // backoff as the daily quota is used up
  const used = bakongUsed.day === todayKey() ? bakongUsed.n : 0, r = used / BAKONG_CHECKS_PER_DAY;
  return r < 0.5 ? 1 : r < 0.75 ? 2 : r < 0.9 ? 4 : 8;
}
function chooseBakongMode(pending, due, batchBroken) {
  if (!pending || !due) return 'none';              // nothing pending / nothing due: do not call Bakong
  if (pending === 1) return 'single';               // exactly one pending order: check that one MD5
  return batchBroken ? 'singles' : 'batch';         // 2+ pending: one shared request per 50 MD5s
}
const lastChecked = new Map();                       // order id -> time of its last Bakong look
const markChecked = (arr) => { if (lastChecked.size > 1000) lastChecked.clear(); const n = Date.now(); for (const i of arr) lastChecked.set(i.ref.id, n); };
// "I have paid, check now" button: allowed, but not more than once per 20 s per order.
function manualVerifyOk(id) { if (Date.now() - (lastChecked.get(id) || 0) < 20000) return false; lastChecked.set(id, Date.now()); return true; }

// PayWay has no MD5 batch API in this integration. Callbacks do the fast path;
// this low-frequency worker recovers missed callbacks and temporary callback outages.
let paywayWorkerBusy = false;
async function sweepPaywayPending() {
  if (paywayWorkerBusy) return;
  paywayWorkerBusy = true;
  try {
    let processed = 0;
    for (const col of ['orders', 'topups']) {
      const snap = await db.collection(col)
        .where('payment.provider', 'in', ['baray', 'payway'])
        .where('status', '==', 'awaiting_payment')
        .limit(50).get();
      for (const d of snap.docs) {
        const x = d.data();
        if (x.status !== 'awaiting_payment') continue;
        if (Date.now() - (lastChecked.get(d.id) || 0) < PAYWAY_CHECK_INTERVAL_MS) continue;
        lastChecked.set(d.id, Date.now());
        try { await (col === 'topups' ? checkTopup(d.ref, x, true) : checkOrder(d.ref, x, true)); }
        catch (e) { console.error('[payway] background check failed', { id: d.id, message: String(e?.message || e).slice(0, 120) }); }
        if (++processed >= 8) return;
      }
    }
  } finally { paywayWorkerBusy = false; }
}
setInterval(() => sweepPaywayPending().catch((e) => console.error('[payway worker]', String(e?.message || e).slice(0, 140))), PAYWAY_WORKER_TICK_MS).unref();
function pickSingles(items, n) {                     // newest orders first
  return items.slice().sort((a, b) => b.x.payment.expiresAt - a.x.payment.expiresAt).slice(0, n);
}
const batchDown = () => E.BAKONG_BATCH === '0' || Date.now() < batchBrokenUntil;
async function flagBakongItemsForLater(items) {
  for (const it of items) {
    await updateIfAwaiting(it.ref, { needsCheck: true, limitedAt: new Date().toISOString() }).catch((e) => {
      console.error('[batch] could not preserve pending payment', { id: it.ref.id, message: String(e?.message || e).slice(0, 120) });
    });
  }
}
async function batchCheck() {
  if (batchBusy || E.BAKONG_BATCH === '0' || bakongLimited()) return;
  batchBusy = true;
  try {
    const items = [];
    const token = String(E.BAKONG_TOKEN || '').trim().replace(/^Bearer\s+/i, '').trim();
    const now = Date.now();
    for (const col of ['orders', 'topups']) {
      const snap = await db.collection(col).where('status', '==', 'awaiting_payment').limit(100).get();
      for (const d of snap.docs) {
        const x = d.data();
        const withinHold = x.payment?.expiresAt && now < x.payment.expiresAt + LIMIT_HOLD_MS;
        const stillActive = x.payment?.expiresAt && now < x.payment.expiresAt + 60000;
        // verifyQueued keeps new 10-minute QRs in the queue until they have been reconciled once.
        if (x.payment?.md5 && withinHold && (!token || stillActive || x.needsCheck || x.verifyQueued)) items.push({ col, ref: d.ref, x });
      }
    }
    if (!items.length) return;                                              // 0 pending orders: no Bakong request
    const latest = await db.getAll(...items.map((i) => i.ref));             // re-read right before asking Bakong
    for (let k = items.length - 1; k >= 0; k--) {
      const d = latest[k].data();
      if (!d || d.status !== 'awaiting_payment') items.splice(k, 1);         // paid / expired / cancelled: stop checking it
      else items[k].x = d;
    }
    if (!items.length) return;
    if (!token) {
      pauseBakong('missing_token', 15 * 60e3);
      await flagBakongItemsForLater(items);
      if (shouldLogBakong('batch-missing-token')) console.error('[batch] missing BAKONG_TOKEN; pending payments held for later verification');
      return;
    }

    // Which orders are due for a look right now (new ones often, old ones rarely, slower as the quota is used)?
    const t0 = Date.now(), pace = paceFactor();
    const due = items.filter((it) => t0 - (lastChecked.get(it.ref.id) || 0) >= checkEveryMs(t0 - (it.x.payment.expiresAt - WINDOW_MS)) * pace);
    const mode = chooseBakongMode(items.length, due.length, Date.now() < batchBrokenUntil);
    if (mode === 'none') return;

    let settle = [];
    if (mode === 'single') {
      settle = due; markChecked(due);        // checkOrder/checkTopup below make the single-MD5 request
    } else if (mode === 'singles') {         // list API unavailable: a few single checks per tick, newest orders first
      settle = pickSingles(due, BAKONG_SINGLES_PER_TICK); markChecked(settle);
    } else {                                  // 'batch': ALL pending orders share the request(s), 50 MD5s each
      const byMd5 = new Map(items.map((i) => [String(i.x.payment.md5).toLowerCase(), i]));
      let found = [];
      for (let k = 0; k < items.length; k += 50) {
        const chunk = items.slice(k, k + 50);
        let hasDailySlot;
        try { hasDailySlot = await reserveBakongCheck(); }
        catch (e) {
          await flagBakongItemsForLater(items);
          if (shouldLogBakong('batch-budget-store')) console.warn('[batch] unable to reserve daily check budget; pending payments held');
          return;
        }
        if (!hasDailySlot) {
          await flagBakongItemsForLater(items);
          return;
        }
        let r;
        try {
          r = await fetch(BAKONG_BATCH_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            // NBC's MD5-list endpoint expects a JSON array (maximum 50 entries).
            body: JSON.stringify(chunk.map((i) => i.x.payment.md5)),
            signal: AbortSignal.timeout(10000),
          });
        } catch (e) {
          pauseBakongForTemporaryFailure('batch_network_failure');
          await flagBakongItemsForLater(items);
          if (shouldLogBakong('batch-network')) console.warn('[batch] request failed; pending payments held', String(e?.message || e).slice(0, 140));
          return;
        }
        const raw = await r.text();
        let j = null;
        try { j = JSON.parse(raw); } catch {}
        const fromGateway = !j && /^\s*</.test(raw);   // an HTML page (not JSON) means a gateway/firewall answered, not the Bakong API itself
        const responseMessage = (fromGateway ? 'GATEWAY HTML PAGE: ' : '') + String(j?.responseMessage || j?.message || raw || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
        if ((j && (Number(j.errorCode) === 17 || /request limit|daily limit/i.test(responseMessage))) || r.status === 429) {
          pauseBakongForDailyLimit();
          await flagBakongItemsForLater(items);
          return;
        }
        if (!r.ok && [400, 401, 403, 404, 405].includes(r.status)) {
          // The LIST endpoint is not available for this token/address. Not an outage: single checks keep working.
          batchBrokenUntil = Date.now() + BAKONG_BATCH_RETRY_MS;
          if (found.length === 0) found = null;
          console.warn('[batch] MD5-list request rejected; switching to single checks', {
            httpStatus: r.status, errorCode: j?.errorCode == null ? null : Number(j.errorCode),
            responseCode: j?.responseCode == null ? null : Number(j.responseCode), responseMessage, retryAt: batchBrokenUntil,
          });
          break;
        }
        if (!r.ok && r.status >= 500) {
          pauseBakongForTemporaryFailure(`batch_http_${r.status}`);
          await flagBakongItemsForLater(items);
          if (shouldLogBakong('batch-http')) console.warn('[batch] API temporarily unavailable; pending payments held', { status: r.status, retryAt: bakongBlockedUntil, responseMessage });
          return;
        }
        const arr = j && Number(j.responseCode) === 0 && Array.isArray(j.data) ? j.data : null;
        if (!r.ok || arr === null) {
          batchBrokenUntil = Date.now() + 10 * 60e3;
          if (found.length === 0) found = null;
          console.warn('[batch] unexpected MD5-list response; switching to single checks for now', {
            httpStatus: r.status, responseCode: j?.responseCode ?? null, errorCode: j?.errorCode ?? null, responseMessage, retryAt: batchBrokenUntil,
          });
          break;
        }

        bakongFailureCount = 0;
        bakongBlockedUntil = 0;
        bakongPauseReason = '';
        markChecked(chunk);
        for (const result of arr) {
          const md5 = String(result.md5 || '').toLowerCase();
          const it = byMd5.get(md5);
          if (!it) continue;
          const status = String(result.status || '').toUpperCase();
          if (!['SUCCESS', 'NOT_FOUND', 'STATIC_QR', 'FAILED'].includes(status)) continue;

          // NBC nests transaction fields under result.data (not at the result root).
          const tx = result.data && typeof result.data === 'object' ? result.data : null;
          const cents = tx?.amount == null ? null : Math.round(Number(tx.amount) * 100);
          const currency = String(tx?.currency || '').toUpperCase();
          const receiverMatches = tx?.toAccountId && E.BAKONG_ACCOUNT_ID
            ? String(tx.toAccountId).trim().toLowerCase() === String(E.BAKONG_ACCOUNT_ID).trim().toLowerCase()
            : false;
          const paid = status === 'SUCCESS' && !!tx
            && cents === Number(it.x.cents)
            && currency === 'USD'
            && receiverMatches === true;
          bakongCache.set(it.x.payment.md5, { at: Date.now(), paid, valid: ['SUCCESS', 'NOT_FOUND'].includes(status) });
          if (status === 'SUCCESS' && !paid && shouldLogBakong('batch-mismatch:' + md5.slice(0, 8))) {
            console.warn('[batch] SUCCESS result did not match expected amount/currency/receiver; held for review', {
              id: it.ref.id, md5Prefix: md5.slice(0, 8), amount: tx?.amount ?? null,
              currency: currency || null, receiverMatches,
            });
          }
          // checkOrder/checkTopup consume the cached result (no extra Bakong request).
          found.push(it);
        }
      }
      if (found === null) { settle = pickSingles(due, BAKONG_SINGLES_PER_TICK); markChecked(settle); }   // list API refused: fall back right away
      else settle = found;
    }

    for (const it of settle) {
      try {
        await (it.col === 'topups' ? checkTopup(it.ref, it.x) : checkOrder(it.ref, it.x));
        // Reconciled: clear the queue flags if the record is still unpaid (paid/expired/cancelled stay untouched).
        if (it.x.verifyQueued || it.x.needsCheck) {
          await updateIfAwaiting(it.ref, { verifyQueued: false, needsCheck: false, verificationRecoveredAt: new Date().toISOString() });
        }
      } catch (e) {
        console.error('[batch]', it.ref.id, String(e?.message || e).slice(0, 120));
      }
    }
  } finally { batchBusy = false; }
}
setInterval(() => batchCheck().catch((e) => console.error('[batch]', String(e?.message || e).slice(0, 160))), BAKONG_WORKER_TICK_MS).unref();

// ---------- public order status (share link) ----------
function trackState(o) {
  if (o.status === 'approved') return 'done';
  if (o.credited) return 'refunded';
  if (o.status === 'rejected') return 'rejected';
  if (o.status === 'processing') return 'sending';
  if (o.status === 'pending') return o.stockWait || o.manualHold ? 'stock' : 'checking';
  if (o.status === 'awaiting_payment') return o.payment?.expiresAt > Date.now() ? 'waiting' : 'expired';
  return o.status === 'cancelled' ? 'cancelled' : 'expired';
}
app.get('/api/order/track/:id', wrap(async (req, res) => {
  const wait = limitedWait('track:' + clientIp(req), 60, 60000); if (wait) throw bad('Too many requests', 429, { retryAfter: wait });
  const k = String(req.query.k || ''), s = await db.collection('orders').doc(String(req.params.id)).get(), o = s.data();
  if (!s.exists || !o.viewToken || k.length !== o.viewToken.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(o.viewToken))) throw bad('Order not found', 404);
  res.json({ id: s.id, state: trackState(o), robux: robuxOf(o), usd: Number(o.total) || 0, roblox: String(o.fields?.roblox || ''), date: o.date,
    paidAt: o.payment?.paidAt || '', bank: o.payment?.paidBank || '', payRef: o.payment?.intentId || o.payment?.tranId || '',
    expiresAt: o.payment?.expiresAt || 0, refundUsd: o.credited ? Number(o.cents) / 100 : 0, guest: !!o.guest,
    checkoutUrl: trackState(o) === 'waiting' ? o.payment?.checkoutUrl || '' : '' });
}));

// ---------- public reviews (from the 👍 / 😐 / 👎 feedback) ----------
let revCache = { at: 0, data: null };
app.get('/api/reviews', wrap(async (req, res) => {
  const wait = limitedWait('rev:' + clientIp(req), 60, 60000); if (wait) throw bad('Too many requests', 429, { retryAfter: wait });
  if (Date.now() - revCache.at > 300000) {
    const snap = await db.collection('feedback').orderBy('at', 'desc').limit(300).get();
    const all = snap.docs.map((d) => d.data()), good = all.filter((x) => x.choice === 'good'), recent = good.slice(0, 8);
    const ords = recent.length ? await db.getAll(...recent.map((x) => db.collection('orders').doc(String(x.orderId)))) : [];
    revCache = { at: Date.now(), data: { total: all.length, good: good.length, percent: all.length ? Math.round((good.length / all.length) * 100) : 0,
      recent: recent.map((x, i) => ({ name: maskName(String(x.email || '').split('@')[0]) || 'Customer', robux: robuxOf(ords[i]?.data() || {}), at: x.at })) } };
  }
  res.json(revCache.data);
}));

// ---------- move a guest's orders / spins / points / refunds into the account they just signed in to ----------
app.post('/api/account/merge-guest', auth, member, wrap(async (req, res) => {
  if (limited('merge:' + req.user.uid, 5, 3600e3)) throw bad('Too many attempts', 429);
  const g = await admin.auth().verifyIdToken(String(req.body.guestToken || '')).catch(() => null);
  if (!g || g.firebase?.sign_in_provider !== 'anonymous') throw bad('Guest session is not valid');
  const gu = g.uid, mu = req.user.uid;
  if (gu === mu) return res.json({ merged: 0, spins: 0, points: 0, cents: 0 });
  const gref = db.collection('users').doc(gu), mref = db.collection('users').doc(mu);
  const gb = db.collection('balances').doc(gu), mb = db.collection('balances').doc(mu);
  let spins = 0, points = 0, cents = 0;
  await db.runTransaction(async (t) => {
    const [gs, gbs, mbs] = await Promise.all([t.get(gref), t.get(gb), t.get(mb)]);
    const gd = gs.exists ? gs.data() : {};
    if (gd.mergedTo && gd.mergedTo !== mu) throw bad('This guest session was already linked to another account', 409);
    if (gd.mergedTo === mu) return;                                   // already done: orders below are still re-checked
    spins = Number(gd.spins || 0); points = Number(gd.points || 0); cents = gbs.exists ? Number(gbs.data().cents || 0) : 0;
    const inc = {};
    if (spins > 0) inc.spins = FV.increment(spins);
    if (points > 0) inc.points = FV.increment(points);
    if (Object.keys(inc).length) t.set(mref, inc, { merge: true });
    if (cents > 0) {
      const now = new Date().toISOString();
      t.set(mb, { cents: (mbs.exists ? Number(mbs.data().cents || 0) : 0) + cents, updatedAt: now }, { merge: true });
      t.set(gb, { cents: 0, updatedAt: now }, { merge: true });
      t.set(db.collection('balanceTx').doc(), { uid: mu, cents, kind: 'merge', from: gu, at: now });
    }
    t.set(gref, { mergedTo: mu, spins: 0, points: 0 }, { merge: true });
  });
  const snap = await db.collection('orders').where('uid', '==', gu).limit(200).get();
  if (snap.size) {
    const batch = db.batch();
    snap.docs.forEach((d) => batch.update(d.ref, { uid: mu, userEmail: req.user.email, userName: req.user.name || req.user.email.split('@')[0], guest: false, mergedFromGuest: true }));
    await batch.commit();
  }
  const games = await db.collection('mlorders').where('uid', '==', gu).limit(200).get();
  if (games.size) {
    const batch = db.batch();
    games.docs.forEach((d) => batch.update(d.ref, { uid: mu, email: req.user.email, guest: false, mergedFromGuest: true }));
    await batch.commit();
  }
  res.json({ merged: snap.size + games.size, spins, points, cents });
}));

// ---------- email codes: forgot password / add recovery email ----------
// Limits are per RECIPIENT email (stored in Firestore, so they survive restarts and cannot be dodged by changing device):
//   max 5 codes per hour, at least 60 s between codes, each code valid 10 minutes, 5 wrong tries then the code is dead.
const CODE_MAX_PER_HOUR = 5, CODE_GAP_MS = 60e3, CODE_TTL_MS = 10 * 60e3, CODE_MAX_TRIES = 5;
const normEmail = (x) => String(x || '').trim().toLowerCase();
const validEmail = (e) => e.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && !e.endsWith('@tinhmk-user.com');
const codeKey = (kind, email) => crypto.createHash('sha256').update(kind + ':' + email).digest('hex').slice(0, 32);
const RESET_SECRET_MIN_LENGTH = 32;
const emailLogTimes = new Map();
function shouldLogEmail(key) {
  const now = Date.now(), previous = emailLogTimes.get(key) || 0;
  if (now - previous < 60000) return false;
  emailLogTimes.set(key, now);
  if (emailLogTimes.size > 200) for (const [k, at] of emailLogTimes) if (now - at > 3600e3) emailLogTimes.delete(k);
  return true;
}
function emailConfigStatus() {
  const hasSecret = String(E.RESET_SECRET || '').length >= RESET_SECRET_MIN_LENGTH;
  const hasFrom = !!String(E.MAIL_FROM || '').trim();
  const resendReady = !!String(E.RESEND_API_KEY || '').trim() && hasFrom;
  let nodemailerReady = true;
  try { require.resolve('nodemailer'); } catch { nodemailerReady = false; }
  const smtpConfigured = !!String(E.SMTP_HOST || '').trim() && !!String(E.SMTP_USER || '').trim()
    && !!String(E.SMTP_PASS || '').trim() && hasFrom;
  const smtpReady = smtpConfigured && nodemailerReady;
  const providers = [];
  if (resendReady) providers.push('resend');
  if (smtpReady) providers.push('smtp');
  const missing = [];
  if (!hasSecret) missing.push('RESET_SECRET (minimum 32 characters)');
  if (!hasFrom) missing.push('MAIL_FROM');
  if (!resendReady && !smtpReady) {
    if (!String(E.RESEND_API_KEY || '').trim() && !String(E.SMTP_HOST || '').trim()) missing.push('RESEND_API_KEY or SMTP_HOST');
    if (String(E.SMTP_HOST || '').trim() && (!String(E.SMTP_USER || '').trim() || !String(E.SMTP_PASS || '').trim())) missing.push('SMTP_USER and SMTP_PASS');
    if (smtpConfigured && !nodemailerReady) missing.push('nodemailer package (npm install nodemailer)');
  }
  return { ready: hasSecret && hasFrom && providers.length > 0, hasSecret, hasFrom, providers, missing };
}
function assertEmailReady() {
  const status = emailConfigStatus();
  if (!status.hasSecret) throw bad('Email codes are not configured: set RESET_SECRET to a random value of at least 32 characters.', 503);
  if (!status.hasFrom) throw bad('Email delivery is not configured: set MAIL_FROM to a verified sender address.', 503);
  if (!status.providers.length) throw bad('Email delivery is not configured: set RESEND_API_KEY, or configure SMTP_HOST, SMTP_USER and SMTP_PASS.', 503);
}
const codeSecret = () => {
  if (String(E.RESET_SECRET || '').length < RESET_SECRET_MIN_LENGTH) {
    if (shouldLogEmail('email-secret-missing')) console.error('[email] RESET_SECRET is missing or shorter than 32 characters; set it in Render Environment');
    throw bad('Email codes are not configured: set RESET_SECRET to a random value of at least 32 characters.', 503);
  }
  return E.RESET_SECRET;
};
const codeHash = (kind, email, code) => crypto.createHmac('sha256', codeSecret()).update(kind + ':' + email + ':' + code).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function appCheckGate(req) {
  if (E.ENFORCE_APP_CHECK !== '1') return;
  try { await admin.appCheck().verifyToken(String(req.headers['x-firebase-appcheck'] || '')); }
  catch { throw bad('App check failed. Please refresh the page.', 401); }
}
async function sendMail(to, subject, text, html) {
  assertEmailReady();
  const cfg = emailConfigStatus();
  const failures = [];
  for (const provider of cfg.providers) {
    try {
      if (provider === 'resend') {
        const r = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + E.RESEND_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: E.MAIL_FROM, to: [to], subject, text, html }),
          signal: AbortSignal.timeout(15000),
        });
        const body = await r.text();
        if (!r.ok) throw new Error(`Resend HTTP ${r.status}: ${body.slice(0, 180)}`);
        console.log('[email] verification email sent via Resend');
        return 'resend';
      }
      if (provider === 'smtp') {
        let nodemailer;
        try { nodemailer = require('nodemailer'); }
        catch { throw new Error('SMTP is configured but nodemailer is not installed. Run: npm install nodemailer'); }
        const port = Number(E.SMTP_PORT || 587);
        const tr = nodemailer.createTransport({
          host: E.SMTP_HOST,
          port,
          secure: E.SMTP_SECURE === '1' || port === 465,
          auth: { user: E.SMTP_USER, pass: E.SMTP_PASS },
          connectionTimeout: 10000,
          greetingTimeout: 10000,
          socketTimeout: 15000,
        });
        await tr.sendMail({ from: E.MAIL_FROM, to, subject, text, html });
        tr.close();
        console.log('[email] verification email sent via SMTP');
        return 'smtp';
      }
    } catch (e) {
      const message = String(e?.message || e).slice(0, 220);
      failures.push({ provider, message });
      console.error(`[email] ${provider} delivery failed:`, message);
    }
  }
  console.error('[email] all configured email providers failed', failures.map((x) => x.provider));
  const error = bad('We could not send the email right now. Please check the email provider configuration and try again.', 503);
  error.extra = { retryAfter: 60 };
  throw error;
}
function codeMail(code, purpose) {
  const en = purpose === 'add' ? 'verify your email' : 'reset your password';
  const km = purpose === 'add' ? 'ផ្ទៀងផ្ទាត់អ៊ីមែលរបស់អ្នក' : 'កំណត់លេខសម្ងាត់ឡើងវិញ';
  return {
    subject: 'Tinhmk Store verification code',
    text: `Your Tinhmk Store code to ${en}: ${code}\nIt expires in 10 minutes. If you did not ask for it, ignore this email.\n\nលេខកូដរបស់អ្នកដើម្បី${km}៖ ${code}\nវាផុតកំណត់ក្នុងរយៈពេល 10 នាទី។ បើអ្នកមិនបានស្នើសុំ សូមមិនអើពើអ៊ីមែលនេះ។`,
    html: `<div style="font-family:Arial,sans-serif;max-width:420px;margin:auto;padding:20px;border:2px solid #f9a8d4;border-radius:16px"><h2 style="color:#db2777;margin:0 0 8px">Tinhmk Store</h2><p>Your code to ${en}:</p><p style="font-size:34px;letter-spacing:8px;font-weight:800;color:#be185d;margin:8px 0">${code}</p><p style="color:#6b7280;font-size:13px">It expires in <b>10 minutes</b>. If you did not ask for it, ignore this email.</p><hr style="border:none;border-top:1px solid #fce7f3"><p>លេខកូដរបស់អ្នកដើម្បី${km}៖</p><p style="color:#6b7280;font-size:13px">វាផុតកំណត់ក្នុងរយៈពេល <b>10 នាទី</b>។ បើអ្នកមិនបានស្នើសុំ សូមមិនអើពើអ៊ីមែលនេះ។</p></div>`,
  };
}
// Counts EVERY request for this email (even for unknown addresses, so answers never reveal who has an account).
async function takeCodeSlot(kind, email, data) {
  const ref = db.collection('resetCodes').doc(codeKey(kind, email));
  await db.runTransaction(async (t) => {
    const s = await t.get(ref), d = s.exists ? s.data() : {}, now = Date.now();
    const sends = (d.sends || []).filter((x) => now - x < 3600e3);
    if (sends.length >= CODE_MAX_PER_HOUR) { const w = Math.ceil((sends[0] + 3600e3 - now) / 1000); throw Object.assign(bad(`Too many codes for this email. Please try again in ${Math.ceil(w / 60)} minute(s).`, 429), { extra: { retryAfter: w } }); }
    const last = sends[sends.length - 1] || 0;
    if (now - last < CODE_GAP_MS) { const w = Math.ceil((CODE_GAP_MS - (now - last)) / 1000); throw Object.assign(bad(`Please wait ${w}s before asking for another code.`, 429), { extra: { retryAfter: w } }); }
    sends.push(now);
    t.set(ref, { sends, ...(data ? { codeHash: data.hash, expiresAt: now + CODE_TTL_MS, tries: 0, uid: data.uid || null } : {}) }, { merge: true });
  });
}
async function releaseCodeSlot(kind, email) {
  const ref = db.collection('resetCodes').doc(codeKey(kind, email));
  await db.runTransaction(async (t) => {
    const s = await t.get(ref); if (!s.exists) return;
    const sends = (s.data().sends || []).slice(0, -1);
    t.update(ref, { sends, codeHash: FV.delete(), expiresAt: 0, tries: 0 });
  }).catch(() => {});
}
async function sendMailOrRelease(kind, email, m) {
  try { await sendMail(email, m.subject, m.text, m.html); }
  catch (e) { await releaseCodeSlot(kind, email); if (!e.status) console.error('[email] send failed:', String(e?.message || e).slice(0, 200)); throw e.status ? e : bad('We could not send the email right now. Please try again in a moment.', 503); }
}
async function checkCode(kind, email, code) {
  const ref = db.collection('resetCodes').doc(codeKey(kind, email));
  const r = await db.runTransaction(async (t) => {
    const s = await t.get(ref), d = s.exists ? s.data() : null;
    if (!d || !d.codeHash || Date.now() > d.expiresAt || (d.tries || 0) >= CODE_MAX_TRIES) return { r: 'invalid' };
    const a = Buffer.from(codeHash(kind, email, code)), b = Buffer.from(d.codeHash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { t.update(ref, { tries: (d.tries || 0) + 1 }); return { r: 'wrong' }; }
    t.update(ref, { codeHash: FV.delete(), expiresAt: 0, tries: 0 });   // single use
    return { r: 'ok', uid: d.uid || null };
  });
  if (r.r === 'wrong') throw bad('That code is not correct.', 400);
  if (r.r !== 'ok') throw bad('This code is invalid or has expired. Please ask for a new one.', 400);
  return r;
}
function ipGate(req, kind) {
  if (limited(`rs:gap:${clientIp(req)}`, 1, 3000)) throw bad('Please slow down.', 429);
  if (limited(`rs:ip:${kind}:${clientIp(req)}`, Number(E.RESET_PER_IP_HOUR || 10), 3600e3)) throw bad('Too many requests from your network. Please try again later.', 429);
  if (limited('rs:all', Number(E.RESET_GLOBAL_PER_HOUR || 200), 3600e3)) throw bad('Email service is busy. Please try again later.', 429);
}
async function getAuthUserByEmailOrNull(email) {
  try { return await admin.auth().getUserByEmail(email); }
  catch (e) {
    if (e?.code === 'auth/user-not-found') return null;
    console.error('[auth] email lookup failed:', String(e?.code || e?.message || e).slice(0, 160));
    throw bad('Account service is temporarily unavailable. Please try again shortly.', 503);
  }
}

// Forgot password, step 1: email a 6-digit code (only to addresses that really have an account).
app.post('/api/reset/send', wrap(async (req, res) => {
  await appCheckGate(req); assertEmailReady(); codeSecret();
  const email = normEmail(req.body.email);
  if (!validEmail(email)) throw bad('Please enter your real email address.');
  ipGate(req, 'reset');
  const user = await getAuthUserByEmailOrNull(email);
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  const live = !!user && !user.disabled;
  await takeCodeSlot('reset', email, live ? { hash: codeHash('reset', email, code), uid: user.uid } : null);
  if (live) await sendMailOrRelease('reset', email, codeMail(code, 'reset'));
  else await sleep(250 + crypto.randomInt(0, 250));                    // same speed whether or not the account exists
  res.json({ ok: true, wait: 60, expiresIn: 600 });
}));
// Forgot password, step 2: code + new password.
app.post('/api/reset/confirm', wrap(async (req, res) => {
  await appCheckGate(req);
  ipGate(req, 'confirm');
  const email = normEmail(req.body.email), code = String(req.body.code || '').trim(), pw = String(req.body.password || '');
  if (!validEmail(email)) throw bad('Please enter your real email address.');
  if (!/^\d{6}$/.test(code)) throw bad('Please enter the 6-digit code.');
  if (pw.length < 6 || pw.length > 128) throw bad('Password must be 6 to 128 characters.');
  const { uid } = await checkCode('reset', email, code);
  let user;
  try { user = await admin.auth().getUser(uid); }
  catch (e) {
    if (e?.code === 'auth/user-not-found') user = null;
    else {
      console.error('[auth] reset confirmation lookup failed:', String(e?.code || e?.message || e).slice(0, 160));
      throw bad('Account service is temporarily unavailable. Please try again shortly.', 503);
    }
  }
  if (!user || user.disabled || normEmail(user.email) !== email) throw bad('This code is invalid or has expired. Please ask for a new one.');
  await admin.auth().updateUser(uid, { password: pw });
  await admin.auth().revokeRefreshTokens(uid);                          // sign out every other device
  res.json({ ok: true });
}));
// Name-only accounts: add + verify a real email by code (needs login).
app.post('/api/account/email/send', auth, member, wrap(async (req, res) => {
  await appCheckGate(req); assertEmailReady(); codeSecret();
  if (!String(req.user.email || '').endsWith('@tinhmk-user.com')) throw bad('This account already has an email.');
  const email = normEmail(req.body.email);
  if (!validEmail(email)) throw bad('Please enter a real email address.');
  ipGate(req, 'add');
  const existingEmailUser = await getAuthUserByEmailOrNull(email);
  const taken = !!existingEmailUser;
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  await takeCodeSlot('add', email, taken ? null : { hash: codeHash('add', email, code), uid: req.user.uid });
  if (!taken) await sendMailOrRelease('add', email, codeMail(code, 'add'));
  res.json({ ok: true, wait: 60, expiresIn: 600 });
}));
app.post('/api/account/email/confirm', auth, member, wrap(async (req, res) => {
  await appCheckGate(req); ipGate(req, 'addc');
  const email = normEmail(req.body.email), code = String(req.body.code || '').trim();
  if (!validEmail(email) || !/^\d{6}$/.test(code)) throw bad('Please enter the 6-digit code.');
  const { uid } = await checkCode('add', email, code);
  if (uid !== req.user.uid) throw bad('This code is invalid or has expired. Please ask for a new one.');
  await admin.auth().updateUser(uid, { email, emailVerified: true });
  await db.collection('users').doc(uid).set({ email }, { merge: true });
  await admin.auth().revokeRefreshTokens(uid);
  res.json({ ok: true });
}));

// ---------- points & spins (server-only: browsers can no longer raise points/spins) ----------
app.post('/api/points/daily', auth, member, wrap(async (req, res) => {
  if (limited('daily:' + req.user.uid, 1, 3000)) throw bad('Slow down', 429);
  const ref = db.collection('users').doc(req.user.uid);
  await db.runTransaction(async (t) => {
    const s = await t.get(ref);
    if (s.exists && s.data().lastDaily === todayKey()) throw bad('Already claimed today');
    t.set(ref, { points: FV.increment(DAILY_PTS), lastDaily: todayKey() }, { merge: true });
  });
  res.json({ points: DAILY_PTS });
}));

app.post('/api/points/referral', auth, member, wrap(async (req, res) => {
  const uid = req.user.uid, inviter = String(req.body.inviter || '');
  if (!inviter || inviter === uid || inviter.length > 128 || inviter.includes('/')) throw bad('Invalid invite');
  if (limited('ref:' + clientIp(req), 5, 24 * 3600e3)) throw bad('Too many sign-ups from this network today', 429);
  const created = new Date((await admin.auth().getUser(uid)).metadata.creationTime).getTime();
  if (Date.now() - created > 10 * 60 * 1000) throw bad('Invite bonus is only for brand-new accounts');
  const fref = db.collection('users').doc(uid), iref = db.collection('users').doc(inviter), rref = db.collection('referrals').doc(uid);
  await db.runTransaction(async (t) => {
    const [f, i, r] = await Promise.all([t.get(fref), t.get(iref), t.get(rref)]);
    if (!i.exists) throw bad('Invalid invite');
    if (r.exists || (f.exists && f.data().referredBy)) throw bad('Invite bonus already used');
    const credit = (i.data().invited || []).length < REF_MAX;
    t.set(fref, { points: FV.increment(REF_PTS), referredBy: inviter }, { merge: true });
    t.set(rref, { inviter, friend: uid, friendName: req.user.name || req.user.email.split('@')[0], at: new Date().toISOString(), credited: true });
    if (credit) t.set(iref, { points: FV.increment(REF_PTS), invited: FV.arrayUnion(uid) }, { merge: true });
  });
  res.json({ points: REF_PTS });
}));

app.post('/api/spin', auth, member, wrap(async (req, res) => {
  const uid = req.user.uid;
  if (limited('spin:' + uid, 1, 1500)) throw bad('Slow down a little', 429);
  const cs = await db.collection('config').doc('spin').get(), cfg = cs.exists ? cs.data() : {};
  if (cfg.enabled === false) throw bad('Spin is turned off');
  const segs = (Array.isArray(cfg.prizes) ? cfg.prizes : []).filter((p) => Number(p.chance) > 0).map((p) => ({ ...p, win: true, w: Number(p.chance) }));
  const sum = segs.reduce((s, x) => s + x.w, 0), th = Math.max(0, Math.round((100 - sum) * 100) / 100);
  if (th > 0 || !segs.length) segs.push({ id: 'thanks', label: 'Thank you!', win: false, w: th > 0 ? th : 100 });
  let r = (crypto.randomInt(0, 1e9) / 1e9) * segs.reduce((s, x) => s + x.w, 0), idx = segs.length - 1;
  for (let i = 0; i < segs.length; i++) { r -= segs[i].w; if (r < 0) { idx = i; break; } }
  const seg = segs[idx];
  const label = seg.label || (seg.kind === 'points' ? seg.value + ' PTS' : seg.kind === 'rb' ? seg.value + ' Robux Code' : seg.kind === 'gc' ? seg.value + ' Robux Gift Card' : 'Gift');
  const uref = db.collection('users').doc(uid), oref = db.collection('orders').doc();
  await db.runTransaction(async (t) => {
    const s = await t.get(uref);
    if (Number(s.exists && s.data().spins || 0) < 1) throw bad('No spin chances left');
    t.update(uref, { spins: FV.increment(-1) });
    if (!seg.win) return;
    if (seg.kind === 'points') { t.set(uref, { points: FV.increment(Number(seg.value) || 0) }, { merge: true }); return; }
    t.set(oref, {
      uid, userEmail: req.user.email, userName: req.user.name || req.user.email.split('@')[0], type: 'spin', title: '🎡 Spin prize: ' + label,
      items: [{ name: label, qty: 1, key: String(seg.value || '') }], prize: { kind: seg.kind, value: String(seg.value || ''), label },
      total: 0, fields: { roblox: '', contact: '', link: '' }, payment: { ref: '', bank: '', note: '', hasImage: false },
      status: 'pending', date: new Date().toISOString(), delivery: '',
    });
  });
  res.json({ id: seg.id || null, index: idx, win: !!seg.win, kind: seg.kind || null, value: seg.value || null, label });
}));

// ---------- Roblox username lookup (server-side; avoids browser CORS/proxy mirrors) ----------
const robloxLookupCache = new Map();
const ROBLOX_LOOKUP_TTL_MS = 10 * 60 * 1000;
async function getRobloxJson(url, options = {}, timeoutMs = 10000) {
  const response = await fetch(url, {
    ...options,
    headers: { Accept: 'application/json', ...(options.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) return { ok: false, status: response.status, data: null };
  return { ok: true, status: response.status, data: await response.json().catch(() => null) };
}
// One quiet retry for network blips / 5xx from Roblox; 4xx (including 429) are real answers.
// 6s per try keeps the whole username check inside the browser's 16s timeout.
async function getRobloxJsonRetry(url, options = {}, tries = 2) {
  let lastErr, last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await getRobloxJson(url, options, 6000);
      if (r.ok || (r.status >= 400 && r.status < 500)) return r;
      last = r;
    } catch (e) { lastErr = e; }
    if (i < tries - 1) await new Promise((res) => setTimeout(res, 350));
  }
  if (lastErr) throw lastErr;
  return last;
}
app.post('/api/roblox/lookup', wrap(async (req, res) => {
  const username = String(req.body?.username || '').trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) throw bad('Enter a valid Roblox username.', 400);
  const key = username.toLowerCase();
  const cached = robloxLookupCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return res.json(cached.value);
  // Keyed by the real visitor IP (mobile networks share one IP through CGNAT, so 30/min is friendlier).
  const wait = limitedWait('roblox-lookup:' + clientIp(req), 30, 60000);
  if (wait) throw bad('Too many Roblox username checks. Please wait a minute and try again.', 429, { retryAfter: wait });

  let lookup;
  try {
    lookup = await getRobloxJsonRetry('https://users.roblox.com/v1/usernames/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usernames: [username], excludeBannedUsers: false }),
    });
  } catch (e) {
    console.warn('[roblox] username lookup failed:', String(e?.message || e).slice(0, 140));
    throw bad('Roblox username lookup is temporarily unavailable. Please try again shortly.', 503);
  }
  if (!lookup.ok) {
    if (lookup.status === 429) throw bad('Roblox is temporarily rate-limiting username checks. Please wait and try again.', 429);
    console.warn('[roblox] username API returned HTTP', lookup.status);
    throw bad('Roblox username lookup is temporarily unavailable.', 503);
  }
  const user = Array.isArray(lookup.data?.data)
    ? lookup.data.data.find((x) => String(x?.name || '').toLowerCase() === key) || null
    : null;
  if (!user) {
    const value = { state: 'missing', q: key };
    robloxLookupCache.set(key, { value, expiresAt: Date.now() + 3 * 60 * 1000 });
    return res.json(value);
  }

  // Display name/avatar are nice-to-have: short timeout so they can never delay the username result for long.
  const [detailsResult, avatarResult] = await Promise.all([
    getRobloxJson('https://users.roblox.com/v1/users/' + encodeURIComponent(user.id), {}, 3500).catch(() => ({ ok: false, data: null })),
    getRobloxJson('https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=' + encodeURIComponent(user.id) + '&size=150x150&format=Png&isCircular=false', {}, 3500).catch(() => ({ ok: false, data: null })),
  ]);
  const details = detailsResult.data || {};
  const avatarRows = Array.isArray(avatarResult.data?.data) ? avatarResult.data.data : [];
  const value = {
    state: 'ok', q: key, id: user.id, name: user.name,
    displayName: user.displayName || details.displayName || user.name,
    created: details.created || '', banned: !!details.isBanned,
    avatar: avatarRows[0]?.imageUrl || '',
  };
  robloxLookupCache.set(key, { value, expiresAt: Date.now() + ROBLOX_LOOKUP_TTL_MS });
  if (robloxLookupCache.size > 2000) {
    for (const [k, v] of robloxLookupCache) if (v.expiresAt <= Date.now()) robloxLookupCache.delete(k);
    while (robloxLookupCache.size > 2000) robloxLookupCache.delete(robloxLookupCache.keys().next().value);
  }
  res.set('Cache-Control', 'private, max-age=60').json(value);
}));

// ---------- real supplier stock (needs SUPPLIER_STOCK_URL from the supplier's API page) ----------
let stockCache = { at: 0, robux: null };
async function supplierStock() {
  if (!E.SUPPLIER_STOCK_URL) return null;
  if (Date.now() - stockCache.at > 30000) {
    try {
      const r = await fetch(E.SUPPLIER_STOCK_URL, { headers: { Authorization: 'Bearer ' + E.SUPPLIER_API_KEY }, signal: AbortSignal.timeout(8000) });
      const j = await r.json();
      const pick = (o) => [o?.robux_stock, o?.stock, o?.robux, o?.available, o?.balance].find((v) => v != null && !isNaN(Number(v)));
      const v = Number(pick(j) ?? pick(j.data));
      stockCache = { at: Date.now(), robux: r.ok && Number.isFinite(v)
        ? (E.SUPPLIER_STOCK_UNIT === 'usd' ? Math.floor(v / Number(E.SUPPLIER_USD_PER_ROBUX || 0.009)) : Math.floor(v)) : null };
    } catch { stockCache = { at: Date.now(), robux: null }; }
  }
  return stockCache.robux;
}
app.get('/api/stock', wrap(async (req, res) => {
  const wait = limitedWait('stock:' + clientIp(req), 60, 60000);
  if (wait) return res.status(429).json({ robux: null, retryAfter: wait });
  const robux = await supplierStock();
  res.json({ robux, at: stockCache.robux == null ? 0 : stockCache.at });
}));

app.get('/health', (_, res) => res.send('ok'));
app.get('/health/services', (_, res) => {
  const email = emailConfigStatus();
  const bakong = bakongConfigStatus();
  const payway = paywayConfigStatus();
  res.set('Cache-Control', 'no-store');
  res.json({
    server: 'ok',
    paymentProvider: PAYMENT_PROVIDER,
    baray: barayConfigStatus(),
    supplier: { live: true, keySet: !!E.SUPPLIER_API_KEY },
    payway: { configured: payway.ready, environment: payway.environment, missing: payway.missing },
    email: { ready: email.ready, providers: email.providers, missing: email.missing },
    bakong: {
      configured: bakong.ready,
      missing: bakong.missing,
      paused: bakongLimited(),
      pauseReason: bakongLimited() ? bakongPauseReason : null,
      retryAt: bakongLimited() ? bakongBlockedUntil : null,
      verificationDelayed: bakongVerificationDelayed(),
      batchEnabled: E.BAKONG_BATCH !== '0',
      batchRetryAt: Date.now() < batchBrokenUntil ? batchBrokenUntil : null,
    },
  });
});
const mlbb = require('./mlbb')({
  app, db, auth, member, wrap, bad, tellAdmin, limited, limitedWait, clientIp,
  baray: { ready: () => barayConfigStatus().ready, create: createBarayPayment, check: checkBarayPayment },
  guard: guardNew, markPaid, ipHash,
});
if (mlbb && typeof mlbb.checkOrder === 'function') extraGatewayChecks.push(['mlorders', mlbb.checkOrder]);
const emailStatusAtStart = emailConfigStatus();
const bakongStatusAtStart = bakongConfigStatus();
const paywayStatusAtStart = paywayConfigStatus();
app.listen(E.PORT || 3000, () => {
  console.log('[startup] Email codes ready:', emailStatusAtStart.ready,
    '| providers:', emailStatusAtStart.providers.join(',') || 'none',
    '| missing:', emailStatusAtStart.missing.join(',') || 'none');
  console.log('[startup] Active payment provider:', PAYMENT_PROVIDER);
  console.log('[startup] Baray missing:', barayConfigStatus().missing.join(',') || 'none');
  console.log('[startup] PayWay configured:', paywayStatusAtStart.ready,
    '| environment:', paywayStatusAtStart.environment,
    '| missing:', paywayStatusAtStart.missing.join(',') || 'none');
  console.log('[startup] Bakong configured:', bakongStatusAtStart.ready,
    '| missing:', bakongStatusAtStart.missing.join(',') || 'none',
    '| App Check enforced:', E.ENFORCE_APP_CHECK === '1');
  console.log('[startup] Bakong worker tick:', Math.round(BAKONG_WORKER_TICK_MS / 1000) + 's', '| new-order check every:', Math.round(BAKONG_NEW_CHECK_MS / 1000) + 's', '| daily budget:', BAKONG_CHECKS_PER_DAY, '| 0 pending=no call, 1=single, 2-50=1 batch, 51-100=2 batches');
  console.log('[startup] Auto Robux server up');
  tellStartup();
});
