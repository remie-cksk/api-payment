// Tinhmk auto Robux: Bakong KHQR -> buysellrobux delivery, with balance, anti-spam and live stock.
require('dotenv').config();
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
const MIN_RATE = Number(E.MIN_USD_PER_ROBUX || 0.0085);
const SUPPLIER_URL = 'https://buysellrobux.com/api/v1/robux/orders';
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e.status) return res.status(e.status).json({ error: e.message });
  console.error(e); res.status(500).json({ error: 'Server error' });
});
const qrImg = (s) => QRCode.toDataURL(s, { width: 520, margin: 1 });
const robuxOf = (o) => (o.items || []).reduce((s, i) => s + Number(i.key) * Number(i.qty), 0);

// ---------- anti-spam ----------
const hits = new Map();
function limited(key, max, ms) {
  const now = Date.now(), a = (hits.get(key) || []).filter((t) => now - t < ms);
  if (a.length >= max) { hits.set(key, a); return true; }
  a.push(now); hits.set(key, a); return false;
}
setInterval(() => { const n = Date.now(); for (const [k, a] of hits) if (!a.some((t) => n - t < 3600e3)) hits.delete(k); }, 600e3).unref();
// Called only when a NEW QR / payment would be made (re-showing an active QR is free).
function blocked(req, scope) {
  const uid = req.user.uid;
  if (limited(`gap:${scope}:${uid}`, 1, 8000)) throw bad('Please wait a few seconds before trying again.', 429);
  if (limited(`ip:${scope}:${req.ip}`, Number(E.LIMIT_IP_PER_HOUR || 15), 3600e3)
    || limited(`uid:${scope}:${uid}`, Number(E.LIMIT_USER_PER_HOUR || 6), 3600e3)) throw bad('Too many attempts. Please try again later.', 429);
}
const pollLimit = (req) => { if (limited(`poll:${req.ip}`, 150, 60000)) throw bad('Too many requests', 429); };

async function auth(req, res, next) {
  try {
    const t = (req.headers.authorization || '').replace(/^Bearer /, '');
    req.user = await admin.auth().verifyIdToken(t);
    if (!req.user.email) throw new Error('no email');
    next();
  } catch { res.status(401).json({ error: 'Please sign in again' }); }
}

// ---------- helpers ----------
function parseOrder(b) {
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
  if (!Number.isFinite(cents) || cents <= 0 || cents < Math.floor(robux * MIN_RATE * 100)) throw bad('Price mismatch');
  return { roblox, items, robux, cents, title: String(b.title || 'Robux ' + robux).slice(0, 80), promo: String(b.promo || '').slice(0, 30) };
}
const orderDoc = (u, p, status, extra) => ({
  uid: u.uid, userEmail: u.email, userName: u.name || u.email.split('@')[0], type: 'robux', title: p.title, items: p.items,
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

// ---- Protect Bakong's daily request limit (about 100 checks/day per token) ----
const bakongCache = new Map(); // md5 -> { at, paid }: one real Bakong call is shared by every poll of the same QR
const BAKONG_MIN_GAP = Number(E.BAKONG_MIN_GAP_MS || 12000); // min ms between real Bakong calls for the same QR
const BAKONG_RETRY_MS = (Number(E.BAKONG_RETRY_MINUTES) || 15) * 60 * 1000; // after "limit exceeded", try again this often
const LIMIT_HOLD_MS = 24 * 3600e3; // while Bakong is limited, keep a possibly-paid QR checkable for this long
let bakongBlockedUntil = 0;
const bakongLimited = () => Date.now() < bakongBlockedUntil;
// Optional: set BLOCK_NEW_QR_WHEN_LIMITED=1 on Render to stop selling new QRs while Bakong cannot confirm payments.
const blockIfLimited = () => {
  if (E.BLOCK_NEW_QR_WHEN_LIMITED === '1' && bakongLimited()) {
    throw bad("Payments are paused for now because Bakong's daily check limit was reached. Please try again later \uD83D\uDC96", 503);
  }
};
setInterval(() => { const n = Date.now(); for (const [k, v] of bakongCache) if (n - v.at > 3600e3) bakongCache.delete(k); }, 600e3).unref();

function shouldLogBakong(key, force = false) {
  const now = Date.now();
  const previous = bakongLogTimes.get(key) || 0;
  if (!force && now - previous < 15000) return false;
  bakongLogTimes.set(key, now);
  // Keep this diagnostic map bounded on long-running instances.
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
  const configuredToken = String(E.BAKONG_TOKEN || '').trim();
  // Accept either a raw token or a value pasted with the "Bearer " prefix.
  const token = configuredToken.replace(/^Bearer\s+/i, '').trim();
  if (!token) {
    if (shouldLogBakong(logKey)) console.error('[bakong] missing BAKONG_TOKEN', { kind, id, md5Prefix });
    return false;
  }
  if (!md5 || typeof md5 !== 'string') throw new Error('Missing KHQR MD5 for Bakong check');

  // Throttle: reuse a recent answer for this QR instead of calling Bakong again.
  const cached = bakongCache.get(md5);
  if (cached && (cached.paid || Date.now() - cached.at < BAKONG_MIN_GAP)) return cached.paid;
  // Bakong said "daily limit exceeded": do not call it again until the retry time.
  if (bakongLimited()) {
    if (shouldLogBakong('limited')) console.warn('[bakong] daily limit reached - checks paused until', new Date(bakongBlockedUntil).toISOString());
    return false;
  }
  bakongCache.set(md5, { at: Date.now(), paid: false });

  let r;
  try {
    r = await fetch(BAKONG_CHECK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ md5 }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    if (shouldLogBakong(logKey)) console.error('[bakong] request failed', { kind, id, md5Prefix, message: String(e?.message || e).slice(0, 180) });
    throw e;
  }

  const raw = await r.text();
  let j = null;
  try { j = JSON.parse(raw); } catch {}
  const data = j?.data && typeof j.data === 'object' ? j.data : null;
  const amount = data?.amount == null ? null : Number(data.amount);
  const amountCents = Number.isFinite(amount) ? Math.round(amount * 100) : null;
  const amountMatches = meta.expectedCents == null || amountCents == null
    ? null : amountCents === Number(meta.expectedCents);
  const currency = data?.currency == null ? null : String(data.currency).toUpperCase();
  const currencyMatches = currency == null ? null : currency === 'USD';
  const responseCode = Number(j?.responseCode);
  const errorCode = j?.errorCode == null ? null : Number(j.errorCode);
  const notFoundYet = responseCode === 1 && errorCode === 1;
  if (errorCode === 17 || /request limit/i.test(String(j?.responseMessage || ''))) bakongBlockedUntil = Date.now() + BAKONG_RETRY_MS;
  const paid = r.ok && responseCode === 0 && !!data && amountMatches !== false && currencyMatches !== false;

  const details = {
    kind, id, md5Prefix,
    httpStatus: r.status,
    responseCode: Number.isFinite(responseCode) ? responseCode : null,
    errorCode,
    responseMessage: String(j?.responseMessage || (j ? '' : raw.slice(0, 120))).slice(0, 160),
    hasData: !!data,
    amount: amountCents == null ? null : amountCents / 100,
    expectedAmount: meta.expectedCents == null ? null : Number(meta.expectedCents) / 100,
    amountMatches,
    currency,
    currencyMatches,
    receiverMatches: data?.toAccountId && E.BAKONG_ACCOUNT_ID
      ? String(data.toAccountId).trim().toLowerCase() === String(E.BAKONG_ACCOUNT_ID).trim().toLowerCase()
      : null,
  };

  if (paid) {
    console.log('[bakong] PAID', details);
  } else if (!r.ok || !j || (!notFoundYet && responseCode !== 0) || (responseCode === 0 && (!data || amountMatches === false || currencyMatches === false))) {
    if (shouldLogBakong(logKey)) console.warn('[bakong] API error/rejection', details);
  } else if (shouldLogBakong(logKey)) {
    console.log('[bakong] WAITING', details);
  }
  bakongCache.set(md5, { at: Date.now(), paid });
  return paid;
}

// Reuse this user's still-valid unpaid doc (same request), expire the others.
async function reuseOrExpire(col, uid, match) {
  const snap = await db.collection(col).where('uid', '==', uid).where('status', '==', 'awaiting_payment').get();
  let reuse = null;
  for (const d of snap.docs) {
    const x = d.data();
    if (!reuse && match(x) && x.payment?.expiresAt > Date.now()) reuse = d;
    else if (!x.needsCheck || Date.now() > (x.payment?.expiresAt || 0) + LIMIT_HOLD_MS) await d.ref.update({ status: 'expired' });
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
      delivery: `⚠️ We couldn't send your Robux, so $${(o.cents / 100).toFixed(2)} was added to your balance. You can use it on your next order, or chat with us to withdraw it. 💖`,
    });
  });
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
    return 'done';
  }
  // Clear rejection by the supplier (not a timeout/server fault): money goes to the customer's balance.
  if (r.status >= 400 && r.status < 500 && ![408, 409, 429].includes(r.status)) {
    await creditBack(ref, o, `supplier ${r.status} ${JSON.stringify(body)}`); return 'refunded';
  }
  return review(ref, `supplier ${r.status} ${JSON.stringify(body)}`);
}

// ---------- pay with Bakong QR ----------
app.post('/api/pay/create', auth, wrap(async (req, res) => {
  const p = parseOrder(req.body), uid = req.user.uid;
  const sig = JSON.stringify([p.items.map((i) => [i.key, i.qty]), p.roblox, p.cents]);
  const reuse = await reuseOrExpire('orders', uid, (x) => x.sig === sig);
  if (reuse) return res.json({ orderId: reuse.id, qr: await qrImg(reuse.data().payment.qrString), expiresAt: reuse.data().payment.expiresAt, limited: bakongLimited() });
  blockIfLimited();
  blocked(req, 'create');
  const ref = db.collection('orders').doc(), k = makeKhqr(p.cents, ref.id.slice(0, 20));
  await ref.set(orderDoc(req.user, p, 'awaiting_payment', { sig, payment: { ref: '', bank: '', note: '', hasImage: false, ...k } }));
  res.json({ orderId: ref.id, qr: await qrImg(k.qrString), expiresAt: k.expiresAt, limited: bakongLimited() });
}));

async function checkOrder(ref, o) {
  if (o.status === 'approved') return { state: 'done' };
  if (o.credited) return { state: 'refunded' };
  if (o.status === 'pending' && o.payment?.paid) return { state: 'review' };
  if (o.status === 'processing') return { state: 'processing' };
  if (o.status !== 'awaiting_payment' || !o.payment?.md5) return { state: 'expired' };
  let paid = false;
  try { paid = await bakongPaid(o.payment.md5, { kind: 'robux_order', id: ref.id, expectedCents: o.cents }); } catch (e) { console.error('[payment] Bakong check failed', { id: ref.id, message: String(e?.message || e).slice(0, 180) }); }
  if (paid) {
    const claimed = await db.runTransaction(async (t) => {
      const x = await t.get(ref);
      if (x.data().status !== 'awaiting_payment') return false;
      t.update(ref, { status: 'processing', 'payment.paid': true, 'payment.paidAt': new Date().toISOString() });
      return true;
    });
    if (claimed) return { state: await deliver(ref, { ...o, status: 'processing' }) };
    return { state: 'processing' };
  }
  // Bakong cannot be checked right now: keep the order open (it may already be paid) and re-check later.
  if (bakongLimited() && Date.now() < o.payment.expiresAt + LIMIT_HOLD_MS) {
    if (!o.needsCheck) await ref.update({ needsCheck: true, limitedAt: new Date().toISOString() });
    return { state: 'limited', retryAt: bakongBlockedUntil };
  }
  if (Date.now() > o.payment.expiresAt + 60000) { await ref.update({ status: 'expired' }); return { state: 'expired' }; }
  return { state: 'waiting' };
}

app.get('/api/pay/status/:id', auth, wrap(async (req, res) => {
  pollLimit(req);
  const ref = db.collection('orders').doc(String(req.params.id)), s = await ref.get();
  if (!s.exists || s.data().uid !== req.user.uid || s.data().type !== 'robux') throw bad('Order not found', 404);
  res.json(await checkOrder(ref, s.data()));
}));

// ---------- pay from balance ----------
app.post('/api/pay/balance', auth, wrap(async (req, res) => {
  const p = parseOrder(req.body);
  blocked(req, 'bal');
  const bref = db.collection('balances').doc(req.user.uid), ref = db.collection('orders').doc();
  await db.runTransaction(async (t) => {
    const b = await t.get(bref), have = b.exists ? b.data().cents || 0 : 0;
    if (have < p.cents) throw bad('Not enough balance');
    t.set(bref, { cents: have - p.cents, updatedAt: new Date().toISOString() }, { merge: true });
    t.set(db.collection('balanceTx').doc(), { uid: req.user.uid, cents: -p.cents, kind: 'spend', orderId: ref.id, at: new Date().toISOString() });
    t.set(ref, orderDoc(req.user, p, 'processing', { paidWith: 'balance' }));
  });
  res.json({ orderId: ref.id, state: await deliver(ref, (await ref.get()).data()) });
}));

// ---------- top up balance ----------
app.post('/api/topup/create', auth, wrap(async (req, res) => {
  const cents = Math.round(Number(req.body.usd) * 100);
  if (!Number.isFinite(cents) || cents < 100 || cents > 10000) throw bad('Top-up must be $1 to $100');
  const reuse = await reuseOrExpire('topups', req.user.uid, (x) => x.cents === cents);
  if (reuse) {
    console.log('[topup] reusing active QR', { id: reuse.id, cents, expiresAt: reuse.data().payment.expiresAt });
    return res.json({ id: reuse.id, qr: await qrImg(reuse.data().payment.qrString), expiresAt: reuse.data().payment.expiresAt, limited: bakongLimited() });
  }
  blockIfLimited();
  blocked(req, 'topup');
  const ref = db.collection('topups').doc(), k = makeKhqr(cents, ref.id.slice(0, 20));
  await ref.set({ uid: req.user.uid, cents, status: 'awaiting_payment', date: new Date().toISOString(), payment: k });
  console.log('[topup] QR created', {
    id: ref.id, amount: cents / 100, currency: 'USD', expiresAt: k.expiresAt,
    md5Prefix: String(k.md5 || '').slice(0, 8), bakongTokenConfigured: !!String(E.BAKONG_TOKEN || '').trim(),
    receiverConfigured: !!String(E.BAKONG_ACCOUNT_ID || '').trim(),
  });
  res.json({ id: ref.id, qr: await qrImg(k.qrString), expiresAt: k.expiresAt, limited: bakongLimited() });
}));

async function checkTopup(ref, o) {
  if (o.status === 'paid') return { state: 'done', cents: o.cents };
  if (o.status !== 'awaiting_payment') {
    console.log('[topup] status is not awaiting_payment', { id: ref.id, status: o.status });
    return { state: 'expired' };
  }
  if (!o.payment?.md5) {
    console.error('[topup] missing payment.md5', { id: ref.id });
    throw new Error('Top-up record is missing its KHQR MD5');
  }

  let paid = false;
  try {
    paid = await bakongPaid(o.payment.md5, { kind: 'topup', id: ref.id, expectedCents: o.cents });
  } catch (e) {
    console.error('[topup] Bakong check failed', { id: ref.id, message: String(e?.message || e).slice(0, 180) });
  }

  if (paid) {
    const result = await db.runTransaction(async (t) => {
      const x = await t.get(ref);
      if (!x.exists) return { credited: false, status: 'missing' };
      const current = x.data();
      // A concurrent poll may already have credited this top-up. Never add it twice.
      if (current.status === 'paid') return { credited: true, alreadyPaid: true };
      if (current.status !== 'awaiting_payment') return { credited: false, status: current.status };
      const bref = db.collection('balances').doc(current.uid);
      const b = await t.get(bref);
      const before = b.exists ? Number(b.data().cents || 0) : 0;
      const after = before + Number(current.cents);
      const now = new Date().toISOString();
      t.set(bref, { cents: after, updatedAt: now }, { merge: true });
      t.set(db.collection('balanceTx').doc(), {
        uid: current.uid, cents: current.cents, kind: 'topup', topupId: ref.id, at: now,
      });
      t.update(ref, { status: 'paid', paidAt: now });
      return { credited: true, before, after };
    });

    if (result.credited) {
      console.log('[topup] balance credited', {
        id: ref.id, amount: o.cents / 100,
        alreadyPaid: !!result.alreadyPaid,
        balanceBefore: result.before == null ? null : result.before / 100,
        balanceAfter: result.after == null ? null : result.after / 100,
      });
      return { state: 'done', cents: o.cents };
    }
    console.error('[topup] paid at Bakong but Firestore record was not awaiting_payment', { id: ref.id, status: result.status });
    return { state: result.status === 'paid' ? 'done' : 'expired', cents: o.cents };
  }

  // Bakong cannot be checked right now: keep the top-up open (it may already be paid) and re-check later.
  if (bakongLimited() && Date.now() < o.payment.expiresAt + LIMIT_HOLD_MS) {
    if (!o.needsCheck) await ref.update({ needsCheck: true, limitedAt: new Date().toISOString() });
    return { state: 'limited', retryAt: bakongBlockedUntil };
  }

  if (Date.now() > o.payment.expiresAt + 60000) {
    // Re-check status atomically so a concurrent paid poll cannot be overwritten as expired.
    const finalStatus = await db.runTransaction(async (t) => {
      const latest = await t.get(ref);
      if (!latest.exists) return 'missing';
      const status = latest.data().status;
      if (status === 'paid') return 'paid';
      if (status !== 'awaiting_payment') return status;
      t.update(ref, { status: 'expired' });
      return 'expired';
    });
    if (finalStatus === 'paid') return { state: 'done', cents: o.cents };
    console.log('[topup] QR expired without a confirmed Bakong payment', { id: ref.id, cents: o.cents, status: finalStatus });
    return { state: 'expired' };
  }
  return { state: 'waiting' };
}

app.get('/api/topup/status/:id', auth, wrap(async (req, res) => {
  pollLimit(req);
  const ref = db.collection('topups').doc(String(req.params.id)), s = await ref.get();
  if (!s.exists || s.data().uid !== req.user.uid) {
    console.warn('[topup] status request not found/unauthorized', { id: ref.id });
    throw bad('Not found', 404);
  }
  res.json(await checkTopup(ref, s.data()));
}));

// Background re-check: payments that were waiting while Bakong's daily limit was reached get confirmed
// automatically once Bakong accepts requests again (nobody has to keep the page open).
async function sweepLimited() {
  if (bakongLimited()) return;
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

// ---------- real supplier stock (needs SUPPLIER_STOCK_URL from the supplier's API page) ----------
let stockCache = { at: 0, robux: null };
app.get('/api/stock', wrap(async (req, res) => {
  if (limited('stock:' + req.ip, 60, 60000)) return res.status(429).json({ robux: null });
  if (!E.SUPPLIER_STOCK_URL) return res.json({ robux: null });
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
  res.json({ robux: stockCache.robux });
}));

app.get('/health', (_, res) => res.send('ok'));
app.listen(E.PORT || 3000, () => console.log('Auto Robux server up | Bakong token configured:', !!String(E.BAKONG_TOKEN || '').trim()));
