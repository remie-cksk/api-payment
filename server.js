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
async function bakongPaid(md5) {
  const r = await fetch('https://api-bakong.nbc.gov.kh/v1/check_transaction_by_md5', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + E.BAKONG_TOKEN },
    body: JSON.stringify({ md5 }), signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  return j.responseCode === 0 && !!j.data;
}
// Reuse this user's still-valid unpaid doc (same request), expire the others.
async function reuseOrExpire(col, uid, match) {
  const snap = await db.collection(col).where('uid', '==', uid).where('status', '==', 'awaiting_payment').get();
  let reuse = null;
  for (const d of snap.docs) {
    const x = d.data();
    if (!reuse && match(x) && x.payment?.expiresAt > Date.now()) reuse = d; else await d.ref.update({ status: 'expired' });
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
  if (reuse) return res.json({ orderId: reuse.id, qr: await qrImg(reuse.data().payment.qrString), expiresAt: reuse.data().payment.expiresAt });
  blocked(req, 'create');
  const ref = db.collection('orders').doc(), k = makeKhqr(p.cents, ref.id.slice(0, 20));
  await ref.set(orderDoc(req.user, p, 'awaiting_payment', { sig, payment: { ref: '', bank: '', note: '', hasImage: false, ...k } }));
  res.json({ orderId: ref.id, qr: await qrImg(k.qrString), expiresAt: k.expiresAt });
}));

app.get('/api/pay/status/:id', auth, wrap(async (req, res) => {
  pollLimit(req);
  const ref = db.collection('orders').doc(String(req.params.id)), s = await ref.get();
  if (!s.exists || s.data().uid !== req.user.uid || s.data().type !== 'robux') throw bad('Order not found', 404);
  const o = s.data();
  if (o.status === 'approved') return res.json({ state: 'done' });
  if (o.credited) return res.json({ state: 'refunded' });
  if (o.status === 'pending' && o.payment?.paid) return res.json({ state: 'review' });
  if (o.status === 'processing') return res.json({ state: 'processing' });
  if (o.status !== 'awaiting_payment' || !o.payment?.md5) return res.json({ state: 'expired' });
  let paid = false;
  try { paid = await bakongPaid(o.payment.md5); } catch (e) { console.error('bakong', e.message); }
  if (paid) {
    const claimed = await db.runTransaction(async (t) => {
      const x = await t.get(ref);
      if (x.data().status !== 'awaiting_payment') return false;
      t.update(ref, { status: 'processing', 'payment.paid': true, 'payment.paidAt': new Date().toISOString() });
      return true;
    });
    if (claimed) return res.json({ state: await deliver(ref, { ...o, status: 'processing' }) });
    return res.json({ state: 'processing' });
  }
  if (Date.now() > o.payment.expiresAt + 60000) { await ref.update({ status: 'expired' }); return res.json({ state: 'expired' }); }
  res.json({ state: 'waiting' });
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
  if (reuse) return res.json({ id: reuse.id, qr: await qrImg(reuse.data().payment.qrString), expiresAt: reuse.data().payment.expiresAt });
  blocked(req, 'topup');
  const ref = db.collection('topups').doc(), k = makeKhqr(cents, ref.id.slice(0, 20));
  await ref.set({ uid: req.user.uid, cents, status: 'awaiting_payment', date: new Date().toISOString(), payment: k });
  res.json({ id: ref.id, qr: await qrImg(k.qrString), expiresAt: k.expiresAt });
}));

app.get('/api/topup/status/:id', auth, wrap(async (req, res) => {
  pollLimit(req);
  const ref = db.collection('topups').doc(String(req.params.id)), s = await ref.get();
  if (!s.exists || s.data().uid !== req.user.uid) throw bad('Not found', 404);
  const o = s.data();
  if (o.status === 'paid') return res.json({ state: 'done', cents: o.cents });
  if (o.status !== 'awaiting_payment') return res.json({ state: 'expired' });
  let paid = false;
  try { paid = await bakongPaid(o.payment.md5); } catch (e) { console.error('bakong', e.message); }
  if (paid) {
    await db.runTransaction(async (t) => {
      const x = await t.get(ref); if (x.data().status !== 'awaiting_payment') return;
      const bref = db.collection('balances').doc(o.uid), b = await t.get(bref);
      t.set(bref, { cents: (b.exists ? b.data().cents || 0 : 0) + o.cents, updatedAt: new Date().toISOString() }, { merge: true });
      t.set(db.collection('balanceTx').doc(), { uid: o.uid, cents: o.cents, kind: 'topup', topupId: ref.id, at: new Date().toISOString() });
      t.update(ref, { status: 'paid', paidAt: new Date().toISOString() });
    });
    return res.json({ state: 'done', cents: o.cents });
  }
  if (Date.now() > o.payment.expiresAt + 60000) { await ref.update({ status: 'expired' }); return res.json({ state: 'expired' }); }
  res.json({ state: 'waiting' });
}));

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
app.listen(E.PORT || 3000, () => console.log('Auto Robux server up'));