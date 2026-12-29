// Mobile Legends top-ups: paid from account balance, delivered by hand (Telegram alert).
// Prices are in US cents (150 = $1.50). A price of 0 shows "Price soon" and cannot be bought.
// KH was set 1c (under $2) or 5c (from $2) below moonmlbb.com; Free Fire the same way against elitedias.com (SG).
// Checked 29 Dec 2026. CHECK EVERY PRICE IS ABOVE YOUR SUPPLIER COST.
const list = (title, text) => text.split(', ').map((x) => { const [n, c] = x.split('='); return [title, n, Number(c || 0)]; });
const D = '💎 Diamond Packages', W = '📅 Weekly', X = '🔥 First Recharge (X2)';
const KH = [
  ...list(D, '50+5=94, 78+8=138, 100+10=184, 150+15=260, 200+20=340, 250+25=415, 286+26=475, 314+29=520, 328+33=540, 390+39=645, 468+46=770, 500+65=830, 546+54=895, 578+58=925, 625+81=1025, 656+66=1065, 703+89=1150, 781+97=1275, 859+104=1400, 937+112=1545, 1015+120=1670, 1093+127=1805, 1250+168=2045, 1406+178=2305, 1562+193=2555, 1860+335=3095, 2172+366=3595, 2485+416=4195, 3099+589=5295, 3724+670=6295, 4649+883=7795, 5274+964=8795, 6509+1218=10795, 7740+1548=12995, 9600+1883=16095'),
  ...list(W, 'Weekly Pass x1=168, Weekly Pass x2=333, Weekly Pass x3=502, Weekly Pass x4=671, Weekly Pass x5=840, Weekly Pass x10=1685'),
  ...list(X, '50+50=94, 150+150=260, 250+250=415, 500+500=830'),
];
// No reference prices for PH and Indonesia: their costs differ from KH, so set your own.
const OTHER = () => KH.map(([g, n]) => [g, n, 0]);
const FF = [
  ...list(D, '25=25, 100=99, 310=295, 520=494, 1060=994, 2180=1992, 5600=4988'),
  ...list(W, 'Weekly Lite=27, Weekly Membership=168'),
  ...list(X, '100+100, 310+310, 520+520'),
];
const PRODUCTS = {
  kh: { name: 'Mobile Legends KH', zone: true, packs: KH },
  ph: { name: 'Mobile Legends PH', zone: true, packs: OTHER() },
  id: { name: 'Mobile Legends Indonesia', zone: true, packs: OTHER() },
  ff: { name: 'Free Fire KH/SG', zone: false, packs: FF },
};

module.exports = ({ app, db, auth, member, wrap, bad, tellAdmin, limited }) => {
  const notify = async (ref) => {
    const o = (await ref.get()).data();
    const p = PRODUCTS[o.region];
    const ok = await tellAdmin(`New ${p.name} order\nOrder: ${ref.id}\n${o.pack}\nPlayer ID: ${o.playerId}${o.zoneId ? ` (${o.zoneId})` : ''}\nPaid: $${(o.cents / 100).toFixed(2)}\nUser: ${o.email}`);
    if (ok) await ref.update({ notified: true });
  };
  setInterval(() => db.collection('mlorders').where('notified', '==', false).limit(10).get()
    .then(async (s) => { for (const d of s.docs) await notify(d.ref); })
    .catch((e) => console.warn('[mlbb] alert retry failed:', e.message)), 300e3).unref();

  app.get('/api/ml/products', (req, res) => res.json(PRODUCTS));
  app.post('/api/ml/order', auth, member, wrap(async (req, res) => {
    const { region, pack, playerId, zoneId, reqId, cents: shown } = req.body || {};
    const product = Object.hasOwn(PRODUCTS, region) ? PRODUCTS[region] : null;
    const item = product?.packs.find((p) => p[1] === pack);
    if (!item || !(item[2] > 0)) throw bad('This package is not available');
    if (shown !== item[2]) throw bad('The price changed. Close this window and open it again.');
    if (!/^\d{5,12}$/.test(playerId) || (product.zone && !/^\d{3,6}$/.test(zoneId))) throw bad('Check your game ID');
    if (!/^[a-z0-9-]{10,40}$/i.test(reqId)) throw bad('Please reopen the form and try again');
    if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_ADMIN_CHAT_ID) throw bad('Top-ups are temporarily closed', 503);
    if (limited('ml:' + req.user.uid, 10, 3600e3)) throw bad('Too many orders. Please try again later.', 429);
    const [, name, cents] = item, uid = req.user.uid, at = new Date().toISOString();
    const ref = db.collection('mlorders').doc(uid + '_' + reqId); // same request can never charge twice
    const bref = db.collection('balances').doc(uid);
    const fresh = await db.runTransaction(async (t) => {
      const [old, bal] = [await t.get(ref), await t.get(bref)];
      if (old.exists) return false;
      const have = bal.exists ? bal.data().cents || 0 : 0;
      if (have < cents) throw bad('Not enough balance. Please top up first.');
      t.set(bref, { cents: have - cents, updatedAt: at }, { merge: true });
      t.set(db.collection('balanceTx').doc(), { uid, cents: -cents, kind: 'spend', orderId: ref.id, at });
      t.set(ref, { uid, email: req.user.email, region, pack: name, cents, playerId, zoneId: product.zone ? zoneId : '', status: 'processing', notified: false, at });
      return true;
    });
    if (fresh) await notify(ref);
    res.json({ orderId: ref.id });
  }));
};
