// Tinhmk auto Robux: Bakong KHQR -> buysellrobux delivery, with balance, anti-spam and live stock.
require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const QRCode = require('qrcode');
const { BakongKHQR, khqrData, IndividualInfo } = require('bakong-khqr');

const E = process.env;
admin.initializeApp({ projectId: E.FIREBASE_PROJECT_ID || 'buymk-data' });
const db = admin.firestore();
const FV = admin.firestore.FieldValue;
const app = express();
app.set('trust proxy', E.TRUST_PROXY === '1' ? 1 : false);
app.use(express.json({ limit: '20kb' }));
app.use(cors({ origin: (E.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean) }));

const WINDOW_MS = (Number(E.PAY_WINDOW_MINUTES) || 10) * 60 * 1000;
const MIN_RATE = Number(E.MIN_USD_PER_ROBUX || 0.0085); // fallback only when config/prices is missing
const SUPPLIER_URL = 'https://buysellrobux.com/api/v1/robux/orders';
const REF_PTS = 25, REF_MAX = 5, DAILY_PTS = 10;
const DEFAULT_TIERS = [[50, .55], [100, .95], [200, 1.89], [300, 2.69], [400, 3.59], [500, 4.49], [600, 5.39], [700, 6.29], [800, 7.19], [1000, 8.99]];
const bgBudgetUsed = () => limited('bg:global', Number(E.BAKONG_BG_CHECKS_PER_HOUR || 30), 3600e3);
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ error: e.message, ...(e.extra || {}) });
  console.error(e); res.status(500).json({ error: 'Server error' });
});
const qrImg = (s) => QRCode.toDataURL(s, { width: 520, margin: 1 });
const robuxOf = (o) => (o.items || []).reduce((s, i) => s + Number(i.key) * Number(i.qty), 0);
const ipHash = (req) => crypto.createHash('sha256').update(String(req.ip) + (E.IP_SALT || '')).digest('hex').slice(0, 16);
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
function limited(key, max, ms) {
  const now = Date.now(), a = (hits.get(key) || []).filter((t) => now - t < ms);
  if (a.length >= max) { hits.set(key, a); return true; }
  a.push(now); hits.set(key, a); return false;
}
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
  const uid = req.user.uid;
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
  slowDown(`qr:ip:${req.ip}`, (n) => (n < 30 ? 0 : n < 60 ? 10000 : 30000));
  if (paidRecent(`${scope}:${uid}`).length >= PAID_PER_HOUR) throw bad('You reached the hourly limit of completed payments. Please try again later.', 429);
  hits.get(`qr:${uid}`).push(Date.now());
  const ipa = hits.get(`qr:ip:${req.ip}`) || []; ipa.push(Date.now()); hits.set(`qr:ip:${req.ip}`, ipa);
}
const pollLimit = (req) => { if (limited(`poll:${req.ip}`, 150, 60000)) throw bad('Too many requests', 429); };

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
// Lowest price a customer can legitimately pay (best tier rate - active sale - promo OR max points discount).
async function minCents(robux, promo) {
  const c = await pricesCfg();
  const tiers = (Array.isArray(c.tiers) && c.tiers.length ? c.tiers : DEFAULT_TIERS).map(([a, p]) => [Number(a), Number(p)]);
  const sale = c.sale && c.sale.pct > 0 && new Date(c.sale.until) > new Date() ? Number(c.sale.pct) : 0;
  let rate = Math.min(...tiers.map(([a, p]) => p / a)) * (1 - sale / 100);
  if (!Number.isFinite(rate) || rate <= 0) rate = MIN_RATE;
  let disc = Number(E.PTS_MAX_DISCOUNT || 0.3); // points discount cap (match your site's points cap)
  if (promo) {
    const s = await db.collection('promos').doc(promo).get(), x = s.exists && s.data();
    if (!x || Date.now() > Date.parse(x.end + 'T23:59:59+07:00') || x.used >= x.limit) throw bad('Promo code is invalid or used up');
    disc = Number(x.pct) / 100;
  }
  return Math.floor(robux * rate * (1 - disc) * 100) - 1;
}

async function parseOrder(b) {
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
  if (!Number.isFinite(cents) || cents <= 0 || cents < await minCents(robux, promo)) throw bad('Price mismatch');
  return { roblox, items, robux, cents, title: String(b.title || 'Robux ' + robux).slice(0, 80), promo };
}
const orderDoc = (u, p, status, extra) => ({
  uid: u.uid, userEmail: u.email || '', userName: u.name || (u.email ? u.email.split('@')[0] : 'Guest'), guest: !!u.guest, type: 'robux', title: p.title, items: p.items,
  total: p.cents / 100, cents: p.cents, fields: { roblox: p.roblox, contact: '', link: '' }, promo: p.promo,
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
  bakongCache.set(md5, { at: Date.now(), paid });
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

// ---------- delivery / balance ----------
async function creditBack(ref, o, why) {
  await db.runTransaction(async (t) => {
    const s = await t.get(ref);
    if (s.data().credited) return;
    const bref = db.collection('balances').doc(o.uid), b = await t.get(bref);
    t.set(bref, { cents: (b.exists ? b.data().cents || 0 : 0) + o.cents, updatedAt: new Date().toISOString() }, { merge: true });
    t.set(db.collection('balanceTx').doc(), { uid: o.uid, cents: o.cents, kind: 'refund', orderId: ref.id, at: new Date().toISOString() });
    t.update(ref, {
      status: 'rejected', credited: true, supplierError: String(why).slice(0, 300),
      delivery: o.guest
        ? `💰 We couldn't send your Robux. Your $${(o.cents / 100).toFixed(2)} is recorded as a refund. Because you paid as a guest, please message us on Telegram with this order ID and we will refund you or send the Robux again. 💖`
        : `💰 Money back: $${(o.cents / 100).toFixed(2)} has been added to your Tinhmk balance because we couldn't deliver your Robux. Use it on your next order, or chat with us to withdraw it. 💖`,
    });
  });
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
const STOCK_WAIT_MS = (Number(E.STOCK_WAIT_HOURS) || 24) * 3600e3;
async function holdForStock(ref, o, why) {
  await ref.update({
    status: 'pending', stockWait: true, stockSince: o.stockSince || new Date().toISOString(),
    flags: FV.arrayUnion('waiting-stock'), supplierError: String(why).slice(0, 300),
    delivery: '⏳ Your payment is received, but Robux stock is temporarily out. We will send your Robux automatically as soon as it is back (up to ' + Math.round(STOCK_WAIT_MS / 3600e3) + ' hours). If not, your money is added to your balance. 💖',
  });
  return 'review';
}
async function review(ref, msg) {
  await ref.update({ status: 'pending', flags: FV.arrayUnion('paid-needs-review'), supplierError: String(msg).slice(0, 400) });
  return 'review';
}
async function deliver(ref, o) {
  const username = o.fields.roblox, amount = robuxOf(o);
  let r;
  try {
    r = await fetch(SUPPLIER_URL, {
      method: 'POST', headers: { Authorization: 'Bearer ' + E.SUPPLIER_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, amount, external_id: ref.id }), signal: AbortSignal.timeout(20000),
    });
  } catch (e) { return review(ref, 'network: ' + e.message); } // unknown outcome: never auto-refund
  const body = await r.json().catch(() => ({}));
  if (r.ok) {
    await ref.update({
      status: 'approved', supplier: body,
      delivery: `✅ Payment received! ${amount.toLocaleString()} Robux will arrive at @${username} within 5–10 minutes. Thank you for shopping with Tinhmk Store! 🎀`,
    });
    await rewardOrder(ref).catch((e) => console.error('[reward] failed', ref.id, String(e?.message || e).slice(0, 160)));
    return 'done';
  }
  if (r.status >= 400 && r.status < 500 && ![408, 409, 429].includes(r.status)) {
    if (STOCK_RE.test(JSON.stringify(body))) return holdForStock(ref, o, `supplier ${r.status} ${JSON.stringify(body)}`);
    await creditBack(ref, o, `supplier ${r.status} ${JSON.stringify(body)}`); return 'refunded';
  }
  return review(ref, `supplier ${r.status} ${JSON.stringify(body)}`);
}

// ---------- pay with Bakong QR ----------
app.post('/api/pay/create', auth, wrap(async (req, res) => {
  const p = await parseOrder(req.body), uid = req.user.uid;
  if (req.guest && p.robux > GUEST_MAX_ROBUX) throw bad(`Guests can buy up to ${GUEST_MAX_ROBUX.toLocaleString()} Robux per order. Please sign in for more.`);
  const sig = JSON.stringify([p.items.map((i) => [i.key, i.qty]), p.roblox, p.cents]);
  const reuse = await reuseOrExpire('orders', uid, (x) => x.sig === sig);
  if (reuse) return res.json({ orderId: reuse.id, qr: await qrImg(reuse.data().payment.qrString), expiresAt: reuse.data().payment.expiresAt, limited: bakongVerificationDelayed() });
  assertBakongReady();
  blockIfLimited();
  const stock = await supplierStock();   // only blocks when the supplier's stock is KNOWN and too low
  if (stock != null && p.robux > stock) throw bad('Sorry, Robux stock is too low for this amount right now. Please choose a smaller amount or try again later 💖', 409);
  guardNew(req, 'order');
  const ref = db.collection('orders').doc(), k = makeKhqr(p.cents, ref.id.slice(0, 20));
  await ref.set(orderDoc(req.user, p, 'awaiting_payment', { sig, viewToken: crypto.randomBytes(12).toString('hex'), ipHash: ipHash(req), needsCheck: bakongVerificationDelayed(), verifyQueued: E.BAKONG_BATCH !== '0', payment: { ref: '', bank: '', note: '', hasImage: false, ...k } }));
  res.json({ orderId: ref.id, qr: await qrImg(k.qrString), expiresAt: k.expiresAt, limited: bakongVerificationDelayed() });
}));

// Customer opened an unpaid order (<10 min) from their profile: show the SAME QR again (free, no new QR).
app.post('/api/pay/resume/:id', auth, wrap(async (req, res) => {
  pollLimit(req);
  const s = await db.collection('orders').doc(String(req.params.id)).get(), o = s.data();
  if (!s.exists || o.uid !== req.user.uid || o.type !== 'robux') throw bad('Order not found', 404);
  if (o.status !== 'awaiting_payment' || !(o.payment?.expiresAt > Date.now())) throw bad('This QR has expired', 410);
  res.json({ orderId: s.id, qr: await qrImg(o.payment.qrString), expiresAt: o.payment.expiresAt, limited: bakongVerificationDelayed() });
}));

// Customer cancels an unpaid order to change the cart. Checks Bakong first so a just-paid order is never cancelled.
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
  res.json({ ok: true });
}));

async function checkOrder(ref, stale, verifyWithBakong = true) {
  const snap = await ref.get();                                     // always judge the LATEST saved order, never a copy from earlier
  if (!snap.exists) return { state: 'expired' };
  const o = snap.data();
  if (o.status !== 'awaiting_payment' || !o.payment?.md5) return stateOfDoc(o);   // approved / processing / cancelled / expired ...: no Bakong request
  const late = Date.now() > o.payment.expiresAt + FINAL_CHECK_MS && !o.needsCheck && !o.verifyQueued;  // queued batch checks may still need a final verification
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
    if (await updateIfAwaiting(ref, { status: 'expired', endedAt: new Date().toISOString() })) return { state: 'expired' };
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
  const p = await parseOrder(req.body);
  guardNew(req, 'order');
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
  const reuse = await reuseOrExpire('topups', req.user.uid, (x) => x.cents === cents);
  if (reuse) {
    return res.json({ id: reuse.id, qr: await qrImg(reuse.data().payment.qrString), expiresAt: reuse.data().payment.expiresAt, limited: bakongVerificationDelayed() });
  }
  assertBakongReady();
  blockIfLimited();
  guardNew(req, 'topup');
  const ref = db.collection('topups').doc(), k = makeKhqr(cents, ref.id.slice(0, 20));
  await ref.set({ uid: req.user.uid, cents, status: 'awaiting_payment', date: new Date().toISOString(), needsCheck: bakongVerificationDelayed(), verifyQueued: E.BAKONG_BATCH !== '0', payment: k });
  console.log('[topup] QR created', { id: ref.id, amount: cents / 100, expiresAt: k.expiresAt, md5Prefix: String(k.md5 || '').slice(0, 8) });
  res.json({ id: ref.id, qr: await qrImg(k.qrString), expiresAt: k.expiresAt, limited: bakongVerificationDelayed() });
}));

async function checkTopup(ref, stale, verifyWithBakong = true) {
  const snap = await ref.get();                                     // latest saved top-up, never a stale copy
  if (!snap.exists) return { state: 'expired' };
  const o = snap.data();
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

// One-time fix: give the spin chance / bonus PTS to Bakong orders that were already approved before this update.
const ADMINS = (E.ADMIN_EMAILS || 'songremie@gmail.com,remiesong@gmail.com').split(',').map((x) => x.trim().toLowerCase());
app.post('/api/admin/backfill-rewards', auth, wrap(async (req, res) => {
  if (!req.user.email_verified || !ADMINS.includes(String(req.user.email).toLowerCase())) throw bad('Not allowed', 403);
  if (req.user.firebase?.sign_in_provider !== 'google.com' || Date.now() / 1000 - Number(req.user.auth_time || 0) > 43200) throw bad('Please sign in again on the admin page', 403);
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

// Paid orders waiting for stock: retry every 2 min; after STOCK_WAIT_HOURS refund to the customer's balance.
async function retryStock() {
  const snap = await db.collection('orders').where('stockWait', '==', true).limit(20).get();
  for (const d of snap.docs) {
    const x = d.data();
    if (x.status !== 'pending') { await d.ref.update({ stockWait: false }); continue; }
    if (Date.now() - new Date(x.stockSince || x.date).getTime() > STOCK_WAIT_MS) {
      await d.ref.update({ stockWait: false });
      await creditBack(d.ref, x, 'stock did not return in time'); continue;
    }
    const claimed = await db.runTransaction(async (t) => {
      const c = (await t.get(d.ref)).data();
      if (!c || c.status !== 'pending' || !c.stockWait) return false;
      t.update(d.ref, { status: 'processing', stockWait: false });
      return true;
    });
    if (claimed) await deliver(d.ref, (await d.ref.get()).data()).catch((e) => console.error('[stock retry]', d.id, String(e?.message || e).slice(0, 160)));
  }
}
setInterval(() => retryStock().catch((e) => console.error('[stock retry]', String(e?.message || e).slice(0, 180))), 2 * 60 * 1000).unref();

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
          bakongCache.set(it.x.payment.md5, { at: Date.now(), paid });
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
  if (o.status === 'pending') return o.stockWait ? 'stock' : 'checking';
  if (o.status === 'awaiting_payment') return o.payment?.expiresAt > Date.now() ? 'waiting' : 'expired';
  return o.status === 'cancelled' ? 'cancelled' : 'expired';
}
app.get('/api/order/track/:id', wrap(async (req, res) => {
  if (limited('track:' + req.ip, 60, 60000)) throw bad('Too many requests', 429);
  const k = String(req.query.k || ''), s = await db.collection('orders').doc(String(req.params.id)).get(), o = s.data();
  if (!s.exists || !o.viewToken || k.length !== o.viewToken.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(o.viewToken))) throw bad('Order not found', 404);
  res.json({ id: s.id, state: trackState(o), robux: robuxOf(o), usd: Number(o.total) || 0, roblox: maskName(o.fields?.roblox), date: o.date,
    expiresAt: o.payment?.expiresAt || 0, refundUsd: o.credited ? Number(o.cents) / 100 : 0, guest: !!o.guest });
}));

// ---------- public reviews (from the 👍 / 😐 / 👎 feedback) ----------
let revCache = { at: 0, data: null };
app.get('/api/reviews', wrap(async (req, res) => {
  if (limited('rev:' + req.ip, 60, 60000)) throw bad('Too many requests', 429);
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
  res.json({ merged: snap.size, spins, points, cents });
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
  if (limited(`rs:gap:${req.ip}`, 1, 3000)) throw bad('Please slow down.', 429);
  if (limited(`rs:ip:${kind}:${req.ip}`, Number(E.RESET_PER_IP_HOUR || 10), 3600e3)) throw bad('Too many requests from your network. Please try again later.', 429);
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
  if (!inviter || inviter === uid || inviter.length > 128) throw bad('Invalid invite');
  if (limited('ref:' + req.ip, 5, 24 * 3600e3)) throw bad('Too many sign-ups from this network today', 429);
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
  if (limited('stock:' + req.ip, 60, 60000)) return res.status(429).json({ robux: null });
  const robux = await supplierStock();
  res.json({ robux, at: stockCache.robux == null ? 0 : stockCache.at });
}));

app.get('/health', (_, res) => res.send('ok'));
app.get('/health/services', (_, res) => {
  const email = emailConfigStatus();
  const bakong = bakongConfigStatus();
  res.set('Cache-Control', 'no-store');
  res.json({
    server: 'ok',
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
const emailStatusAtStart = emailConfigStatus();
const bakongStatusAtStart = bakongConfigStatus();
app.listen(E.PORT || 3000, () => {
  console.log('[startup] Email codes ready:', emailStatusAtStart.ready,
    '| providers:', emailStatusAtStart.providers.join(',') || 'none',
    '| missing:', emailStatusAtStart.missing.join(',') || 'none');
  console.log('[startup] Bakong configured:', bakongStatusAtStart.ready,
    '| missing:', bakongStatusAtStart.missing.join(',') || 'none',
    '| App Check enforced:', E.ENFORCE_APP_CHECK === '1');
  console.log('[startup] Bakong worker tick:', Math.round(BAKONG_WORKER_TICK_MS / 1000) + 's', '| new-order check every:', Math.round(BAKONG_NEW_CHECK_MS / 1000) + 's', '| daily budget:', BAKONG_CHECKS_PER_DAY, '| 0 pending=no call, 1=single, 2-50=1 batch, 51-100=2 batches');
  console.log('[startup] Auto Robux server up');
});
