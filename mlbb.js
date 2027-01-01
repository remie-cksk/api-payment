// Mobile Legends (KH / PH / Indonesia) and Free Fire (KH/SG) top-ups.
// Paid from the customer's account balance or by KHQR (Baray hosted checkout). Delivered automatically
// through Fox Store when FOX_AUTO_SEND=1 and the package is listed in CODES; anything else is sent by hand.
const crypto = require('node:crypto');
// Prices are in US cents (150 = $1.50). A price of 0 shows "Price soon" and cannot be bought.
//
// PRICING RULE (owner's spreadsheet):
//   price = ROUNDUP(MAX(Moon price - delta, Fox Store cost * 1.05), 2)
//   delta = 0.01 (Moon < $1), 0.03 (< $5), 0.05 (< $10), 0.15 (< $50), 0.30 (>= $50)
//   No Moon price for that package -> ROUNDUP(Fox Store cost * 1.05, 2)
// Costs, item codes and stock come from Fox Store (fox-catalog.json, exported 30 Dec 2026).
// Every price below is at least 5% above the Fox cost. Check costs again before changing prices.
const list = (title, text) => text.split(', ').map((x) => {
  const i = x.lastIndexOf('=');
  return [title, i < 0 ? x : x.slice(0, i), Number(i < 0 ? 0 : x.slice(i + 1))];
});
const D = '💎 Diamond Packages', W = '📅 Weekly', P = '🎟️ Passes', S = '💰 Saving Packages', X = '🔥 First Recharge (X2)';

const KH = [
  ...list(D, '50+5=94, 78+8=139, 150+15=272, 172 Diamonds=283, 257 Diamonds=427, 250+25=460, 314+29=554, 390+39=699, 468+46=837, 500+65=909, 546+54=982, 625+81=1138, 703+89=1248, 781+97=1392, 859+104=1537, 937+112=1670, 1015+120=1815, 1093+127=2091, 1412 Diamonds=2308, 1406+178=2496, 1562+193=2774, 1926 Diamonds=3090, 1860+335=3327, 2172+366=3883, 2485+416=4437, 3099+589=5585, 3724+670=6767, 4649+883=8358, 5274+964=9480, 6944 Diamonds=10576, 6509+1218=11696, 8433 Diamonds=12805, 7740+1548=13866, 10700 Diamonds=16091'),
  ...list(W, 'Weekly Pass x1=178, Weekly Pass x2=356, Weekly Pass x3=533, Weekly Pass x4=710, Weekly Pass x5=888'),
  ...list(P, 'Twilight Pass=942'),
  ...list(X, '50+50=94, 150+150=272, 250+250=472, 500+500=907'),
];
const PH = [
  ...list(D, '5 Diamonds=11, 11 Diamonds=20, 22 Diamonds=39, 33 Diamonds=60, 55 Diamonds=99, 56 Diamonds=99, 112 Diamonds=197, 165 Diamonds=292, 168 Diamonds=297, 190 Diamonds=335, 223 Diamonds=395, 275 Diamonds=486, 280 Diamonds=493, 336 Diamonds=593, 392 Diamonds=690, 448 Diamonds=789, 504 Diamonds=888, 565 Diamonds=982, 570 Diamonds=985, 626 Diamonds=1084, 682 Diamonds=1183, 704 Diamonds=1221, 738 Diamonds=1280, 794 Diamonds=1380, 850 Diamonds=1478, 906 Diamonds=1577, 1018 Diamonds=1774, 1163 Diamonds=1970, 1275 Diamonds=2169, 1387 Diamonds=2365, 1409 Diamonds=2404, 1443 Diamonds=2464, 1465 Diamonds=2502, 1499 Diamonds=2562, 1611 Diamonds=2760, 1733 Diamonds=2956, 1845 Diamonds=3153, 1957 Diamonds=3350, 2069 Diamonds=3547, 2181 Diamonds=3745, 2398 Diamonds=3940, 2510 Diamonds=4137, 2622 Diamonds=4336, 2734 Diamonds=4532, 2846 Diamonds=4730, 2968 Diamonds=4925, 3080 Diamonds=5121, 3192 Diamonds=5320, 3304 Diamonds=5517, 3416 Diamonds=5714, 3561 Diamonds=5912, 3673 Diamonds=6108, 3785 Diamonds=6306, 3897 Diamonds=6502, 4009 Diamonds=6701, 4131 Diamonds=6896, 4243 Diamonds=7093, 4355 Diamonds=7290, 4467 Diamonds=7487, 4579 Diamonds=7684, 4796 Diamonds=7881, 4908 Diamonds=8078, 5020 Diamonds=8276, 5132 Diamonds=8473, 5244 Diamonds=8669, 5366 Diamonds=8866, 5478 Diamonds=9063, 5590 Diamonds=9260, 5702 Diamonds=9457, 5814 Diamonds=9655, 6042 Diamonds=9853, 6154 Diamonds=10050, 6266 Diamonds=10246, 6378 Diamonds=10445, 6490 Diamonds=10641, 6612 Diamonds=10838, 6724 Diamonds=11034, 6836 Diamonds=11231, 6948 Diamonds=11429, 7060 Diamonds=11626, 7205 Diamonds=11822, 7317 Diamonds=12021, 7429 Diamonds=12217, 7541 Diamonds=12415, 7653 Diamonds=12611, 7775 Diamonds=12808, 7887 Diamonds=13005, 7999 Diamonds=13202, 8111 Diamonds=13398, 8223 Diamonds=13597, 8440 Diamonds=13793, 8552 Diamonds=13990, 8664 Diamonds=14187, 8776 Diamonds=14384, 8888 Diamonds=14582, 9010 Diamonds=14777, 9122 Diamonds=14975, 9234 Diamonds=15172, 9346 Diamonds=15369, 9458 Diamonds=15565, 9603 Diamonds=15763, 9715 Diamonds=15960, 9827 Diamonds=16158, 9939 Diamonds=16354, 10051 Diamonds=16553, 10173 Diamonds=16748, 10285 Diamonds=16945, 10397 Diamonds=17142, 10509 Diamonds=17339, 10621 Diamonds=17537, 12084 Diamonds=19705, 13247 Diamonds=21675, 14482 Diamonds=23644, 16880 Diamonds=27585, 18126 Diamonds=29556, 20524 Diamonds=33497, 24168 Diamonds=39408, 30210 Diamonds=49260, 36252 Diamonds=59112, 42294 Diamonds=68963, 48336 Diamonds=78816, 54378 Diamonds=88668, 60420 Diamonds=98520'),
  ...list(W, 'Weekly Pass=204, Weekly Elite Pack=99'),
  ...list(P, 'Twilight Pass=982, Monthly Elite Pack=486'),
  ...list(X, '50+50=130, 150+150=387, 250+250=644, 500+500=1235'),
];
const ID = [
  ...list(D, '5 Diamonds=16, 12 Diamonds=30'),
  ...list(W, 'Weekly Pass=207'),
  ...list(P, 'Twilight Pass=1008'),
];
const FF = [
  ...list(D, '20 Diamonds=23, 25 Diamonds=27, 40 Diamonds=41, 100 Diamonds=96, 205 Diamonds=189, 310 Diamonds=287, 420 Diamonds=368, 520 Diamonds=471, 650 Diamonds=557, 1060 Diamonds=941, 1100 Diamonds=919, 2180 Diamonds=1885, 2250 Diamonds=1838, 5600 Diamonds=4610, 11500 Diamonds=9591'),
  ...list(W, 'Weekly Lite=34, Weekly Pass=162'),
  ...list(P, 'Monthly Pass=783'),
  ...list(S, 'Level Up Package - Level 6=36, Level Up Package - Level 10=72, Level Up Package - Level 15=72, Level Up Package - Level 20=72, Level Up Package - Level 25=72, Level Up Package - Level 30=103'),
];

const PRODUCTS = {
  kh: { name: 'MLBB KH', zone: true, packs: KH },
  ph: { name: 'MLBB PH', zone: true, packs: PH },
  id: { name: 'MLBB ID', zone: true, packs: ID },
  ff: { name: 'Free Fire KH/SG', zone: false, packs: FF },
};

// AUTOMATIC DELIVERY: 'region|package name': [Fox game code, Fox item code].
// Built from the Fox Store catalogue (regenerate with fox_export.mjs). A package not listed here is sent by hand.
const CODES = {
  'kh|50+5': ['mlbb', 'mlbb_55'],
  'kh|78+8': ['mlbb', 'mlbb_86'],
  'kh|150+15': ['mlbb', 'mlbb_165'],
  'kh|172 Diamonds': ['mlbb', 'mlbb_172'],
  'kh|257 Diamonds': ['mlbb', 'mlbb_257'],
  'kh|250+25': ['mlbb', 'mlbb_275'],
  'kh|314+29': ['mlbb', 'mlbb_343'],
  'kh|390+39': ['mlbb', 'mlbb_429'],
  'kh|468+46': ['mlbb', 'mlbb_514'],
  'kh|500+65': ['mlbb', 'mlbb_565'],
  'kh|546+54': ['mlbb', 'mlbb_600'],
  'kh|625+81': ['mlbb', 'mlbb_706'],
  'kh|703+89': ['mlbb', 'mlbb_792'],
  'kh|781+97': ['mlbb', 'mlbb_878'],
  'kh|859+104': ['mlbb', 'mlbb_963'],
  'kh|937+112': ['mlbb', 'mlbb_1049'],
  'kh|1015+120': ['mlbb', 'mlbb_1135'],
  'kh|1093+127': ['mlbb', 'mlbb_1220'],
  'kh|1412 Diamonds': ['mlbb', 'mlbb_1412'],
  'kh|1406+178': ['mlbb', 'mlbb_1584'],
  'kh|1562+193': ['mlbb', 'mlbb_1755'],
  'kh|1926 Diamonds': ['mlbb', 'mlbb_1926'],
  'kh|1860+335': ['mlbb', 'mlbb_2195'],
  'kh|2172+366': ['mlbb', 'mlbb_2538'],
  'kh|2485+416': ['mlbb', 'mlbb_2901'],
  'kh|3099+589': ['mlbb', 'mlbb_3688'],
  'kh|3724+670': ['mlbb', 'mlbb_4394'],
  'kh|4649+883': ['mlbb', 'mlbb_5532'],
  'kh|5274+964': ['mlbb', 'mlbb_6238'],
  'kh|6944 Diamonds': ['mlbb', 'mlbb_6944'],
  'kh|6509+1218': ['mlbb', 'mlbb_7727'],
  'kh|8433 Diamonds': ['mlbb', 'mlbb_8433'],
  'kh|7740+1548': ['mlbb', 'mlbb_9288'],
  'kh|10700 Diamonds': ['mlbb', 'mlbb_10700'],
  'kh|Weekly Pass x1': ['mlbb', 'mlbb_weekly'],
  'kh|Weekly Pass x2': ['mlbb', 'mlbb_weekly2'],
  'kh|Weekly Pass x3': ['mlbb', 'mlbb_weekly3'],
  'kh|Weekly Pass x4': ['mlbb', 'mlbb_weekly4'],
  'kh|Weekly Pass x5': ['mlbb', 'mlbb_weekly5'],
  'kh|Twilight Pass': ['mlbb', 'mlbb_twilight'],
  'kh|50+50': ['mlbb', 'mlbb_50x2'],
  'kh|150+150': ['mlbb', 'mlbb_150x2'],
  'kh|250+250': ['mlbb', 'mlbb_250x2'],
  'kh|500+500': ['mlbb', 'mlbb_500x2'],
  'ph|5 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_5'],
  'ph|11 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_11'],
  'ph|22 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_22'],
  'ph|33 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_33'],
  'ph|55 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_55'],
  'ph|56 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_56'],
  'ph|112 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_112'],
  'ph|165 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_165'],
  'ph|168 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_168'],
  'ph|190 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_190'],
  'ph|223 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_223'],
  'ph|275 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_275'],
  'ph|280 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_280'],
  'ph|336 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_336'],
  'ph|392 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_392'],
  'ph|448 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_448'],
  'ph|504 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_504'],
  'ph|565 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_565'],
  'ph|570 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_570'],
  'ph|626 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_626'],
  'ph|682 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_682'],
  'ph|704 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_704'],
  'ph|738 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_738'],
  'ph|794 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_794'],
  'ph|850 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_850'],
  'ph|906 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_906'],
  'ph|1018 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1018'],
  'ph|1163 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1163'],
  'ph|1275 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1275'],
  'ph|1387 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1387'],
  'ph|1409 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1409'],
  'ph|1443 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1443'],
  'ph|1465 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1465'],
  'ph|1499 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1499'],
  'ph|1611 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1611'],
  'ph|1733 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1733'],
  'ph|1845 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1845'],
  'ph|1957 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_1957'],
  'ph|2069 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_2069'],
  'ph|2181 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_2181'],
  'ph|2398 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_2398'],
  'ph|2510 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_2510'],
  'ph|2622 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_2622'],
  'ph|2734 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_2734'],
  'ph|2846 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_2846'],
  'ph|2968 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_2968'],
  'ph|3080 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_3080'],
  'ph|3192 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_3192'],
  'ph|3304 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_3304'],
  'ph|3416 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_3416'],
  'ph|3561 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_3561'],
  'ph|3673 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_3673'],
  'ph|3785 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_3785'],
  'ph|3897 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_3897'],
  'ph|4009 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_4009'],
  'ph|4131 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_4131'],
  'ph|4243 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_4243'],
  'ph|4355 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_4355'],
  'ph|4467 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_4467'],
  'ph|4579 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_4579'],
  'ph|4796 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_4796'],
  'ph|4908 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_4908'],
  'ph|5020 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_5020'],
  'ph|5132 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_5132'],
  'ph|5244 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_5244'],
  'ph|5366 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_5366'],
  'ph|5478 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_5478'],
  'ph|5590 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_5590'],
  'ph|5702 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_5702'],
  'ph|5814 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_5814'],
  'ph|6042 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_6042'],
  'ph|6154 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_6154'],
  'ph|6266 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_6266'],
  'ph|6378 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_6378'],
  'ph|6490 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_6490'],
  'ph|6612 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_6612'],
  'ph|6724 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_6724'],
  'ph|6836 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_6836'],
  'ph|6948 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_6948'],
  'ph|7060 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_7060'],
  'ph|7205 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_7205'],
  'ph|7317 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_7317'],
  'ph|7429 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_7429'],
  'ph|7541 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_7541'],
  'ph|7653 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_7653'],
  'ph|7775 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_7775'],
  'ph|7887 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_7887'],
  'ph|7999 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_7999'],
  'ph|8111 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_8111'],
  'ph|8223 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_8223'],
  'ph|8440 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_8440'],
  'ph|8552 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_8552'],
  'ph|8664 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_8664'],
  'ph|8776 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_8776'],
  'ph|8888 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_8888'],
  'ph|9010 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_9010'],
  'ph|9122 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_9122'],
  'ph|9234 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_9234'],
  'ph|9346 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_9346'],
  'ph|9458 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_9458'],
  'ph|9603 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_9603'],
  'ph|9715 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_9715'],
  'ph|9827 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_9827'],
  'ph|9939 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_9939'],
  'ph|10051 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_10051'],
  'ph|10173 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_10173'],
  'ph|10285 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_10285'],
  'ph|10397 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_10397'],
  'ph|10509 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_10509'],
  'ph|10621 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_10621'],
  'ph|12084 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_12084'],
  'ph|13247 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_13247'],
  'ph|14482 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_14482'],
  'ph|16880 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_16880'],
  'ph|18126 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_18126'],
  'ph|20524 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_20524'],
  'ph|24168 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_24168'],
  'ph|30210 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_30210'],
  'ph|36252 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_36252'],
  'ph|42294 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_42294'],
  'ph|48336 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_48336'],
  'ph|54378 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_54378'],
  'ph|60420 Diamonds': ['mlbb_exclusive', 'mlbb_exclusive_60420'],
  'ph|Weekly Pass': ['mlbb_exclusive', 'mlbb_exclusive_weekly'],
  'ph|Twilight Pass': ['mlbb_exclusive', 'mlbb_exclusive_twilight'],
  'ph|Weekly Elite Pack': ['mlbb_exclusive', 'mlbb_exclusive_weekly_elite_pack'],
  'ph|Monthly Elite Pack': ['mlbb_exclusive', 'mlbb_exclusive_monthly_elite_pack'],
  'ph|50+50': ['mlbb_exclusive', 'mlbb_exclusive_50x2'],
  'ph|150+150': ['mlbb_exclusive', 'mlbb_exclusive_150x2'],
  'ph|250+250': ['mlbb_exclusive', 'mlbb_exclusive_250x2'],
  'ph|500+500': ['mlbb_exclusive', 'mlbb_exclusive_500x2'],
  'id|5 Diamonds': ['mlbb_id', 'mlbb_id_5_diamonds'],
  'id|12 Diamonds': ['mlbb_id', 'mlbb_id_12_diamonds'],
  'id|Weekly Pass': ['mlbb_id', 'mlbb_id_weekly_pass'],
  'id|Twilight Pass': ['mlbb_id', 'mlbb_id_twilight_pass'],
  'ff|20 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_20'],
  'ff|25 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_25'],
  'ff|40 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_40'],
  'ff|100 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_100'],
  'ff|205 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_205'],
  'ff|310 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_310'],
  'ff|420 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_420'],
  'ff|520 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_520'],
  'ff|650 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_650'],
  'ff|1060 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_1060'],
  'ff|1100 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_1100'],
  'ff|2180 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_2180'],
  'ff|2250 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_2250'],
  'ff|5600 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_5600'],
  'ff|11500 Diamonds': ['free-fire-kh-instant', 'free-fire-kh-instant_11500'],
  'ff|Weekly Lite': ['free-fire-kh-instant', 'free-fire-kh-instant_weeklylite'],
  'ff|Weekly Pass': ['free-fire-kh-instant', 'free-fire-kh-instant_weekly'],
  'ff|Monthly Pass': ['free-fire-kh-instant', 'free-fire-kh-instant_monthly'],
  'ff|Level Up Package - Level 6': ['free-fire-kh-instant', 'free-fire-kh-instant_level_up_package_level_6'],
  'ff|Level Up Package - Level 10': ['free-fire-kh-instant', 'free-fire-kh-instant_level_up_package_level_10'],
  'ff|Level Up Package - Level 15': ['free-fire-kh-instant', 'free-fire-kh-instant_level_up_package_level_15'],
  'ff|Level Up Package - Level 20': ['free-fire-kh-instant', 'free-fire-kh-instant_level_up_package_level_20'],
  'ff|Level Up Package - Level 25': ['free-fire-kh-instant', 'free-fire-kh-instant_level_up_package_level_25'],
  'ff|Level Up Package - Level 30': ['free-fire-kh-instant', 'free-fire-kh-instant_level_up_package_level_30'],
};

// ---------- Fox Store Reseller API client (inlined so the server never depends on a separate .mjs file) ----------
// Same protocol as reseller_client.mjs: AES-256-GCM request/response body, HMAC-SHA256 request signature.
const E = process.env;
const FOX_BASE = 'https://api.topupfoxbot.com/v1';
const foxConfigured = () => !!(E.FOX_UID && E.FOX_API_KEY && E.FOX_API_SECRET);
const foxReady = () => E.FOX_AUTO_SEND === '1' && foxConfigured();
const _foxAesKey = (apiSecret) => crypto.createHash('sha256').update(`fox-transport-v1:${apiSecret}`).digest();
function _foxEnc(key, apiKey, obj) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(obj) + ' '.repeat((5 - Buffer.byteLength(JSON.stringify(obj)) % 3) % 3))), cipher.final()]);
  const data = Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64url');
  return { _enc: 1, token: apiKey, data };
}
function _foxDec(key, obj) {
  if (!obj || obj._enc !== 1) return obj;
  const buf = Buffer.from(obj.data, 'base64url');
  const nonce = buf.subarray(0, 12), tag = buf.subarray(buf.length - 16), ciphertext = buf.subarray(12, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString());
}
class FoxClient {
  constructor({ uid, apiKey, apiSecret }) {
    this.uid = uid; this.apiKey = apiKey; this.apiSecret = apiSecret;
    this._base = FOX_BASE;
    this._basePath = new URL(this._base).pathname.replace(/\/+$/, '');
    this._key = _foxAesKey(apiSecret);
  }
  _sign(method, path, business) {
    const sorted = Object.fromEntries(Object.entries(business).sort());
    const bodyStr = method === 'GET' ? '' : JSON.stringify(sorted);
    const bodyHash = crypto.createHash('sha256').update(bodyStr).digest('hex');
    const reqTime = String(Date.now()), nonce = crypto.randomUUID();
    const msg = [method, this._basePath + path, bodyHash, reqTime, nonce, this.apiKey].join('\n');
    const signature = crypto.createHmac('sha256', this.apiSecret).update(msg).digest('hex');
    return { ...business, req_time: reqTime, nonce, hash: bodyHash, token: this.apiKey, signature };
  }
  // Fox encrypts error replies too: decrypt them so the real reason reaches the log and the order.
  async _error(res) {
    let detail = await res.json().catch(() => null);
    try { detail = _foxDec(this._key, detail); } catch { /* keep the reply as received */ }
    const said = detail && !detail._enc ? detail.message || detail.error || detail.detail || detail : '';
    const reason = said ? (typeof said === 'string' ? said : JSON.stringify(said)).slice(0, 200) : '';
    return Object.assign(new Error(`HTTP ${res.status}${reason ? `: ${reason}` : ''}`), { status: res.status, detail });
  }
  async _get(path, { signed = false, timeoutMs = 10000 } = {}) {
    const headers = { 'X-Uid': String(this.uid) };
    let url = `${this._base}${path}`;
    if (signed) {
      const p = this._sign('GET', path, {});
      url += '?' + new URLSearchParams({ req_time: p.req_time, nonce: p.nonce, hash: p.hash, token: p.token, signature: p.signature });
    } else {
      headers['X-Api-Key'] = this.apiKey;
    }
    // Always time out: a hung connection used to keep the request (and the "checking ID" spinner) waiting for minutes.
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw await this._error(res);
    return _foxDec(this._key, await res.json());
  }
  async _post(path, body = {}, { signed = false, timeoutMs = 10000 } = {}) {
    const headers = { 'X-Uid': String(this.uid), 'Content-Type': 'application/json' };
    let payload;
    headers['X-Api-Key'] = this.apiKey;
    // Orders (signed) must be sent as plain signed JSON: Fox answers "Invalid encrypted request body" when they are
    // encrypted, although its sample client does that (tested 30 Dec 2026). Lookups stay encrypted.
    if (signed) payload = this._sign('POST', path, body);
    else payload = _foxEnc(this._key, this.apiKey, body);
    const res = await fetch(`${this._base}${path}`, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw await this._error(res);
    return _foxDec(this._key, await res.json());
  }
  // Account lookup. Fox's lookup sometimes stalls for many seconds (mostly Mobile Legends). A lookup has no side
  // effects, so when the first try is still silent after 2.5s a second try starts in parallel and the first reply wins;
  // a network/5xx failure before that is retried right away. Fox 4xx replies are final. The whole call is capped at 7s
  // (the old 6.5s x 2 sequential retry could keep the "checking ID" spinner for 13s+).
  async lookup(gameCode, inputValues) {
    const path = `/games/${gameCode}/lookup`, body = { input_values: inputValues };
    const DEADLINE = 7000, HEDGE_AFTER = 2500, started = Date.now();
    return await new Promise((resolve, reject) => {
      let launched = 0, pending = 0, done = false, hedge = null, final4xx = null;
      const left = () => Math.max(800, DEADLINE - (Date.now() - started));
      const finish = (ok, value) => {
        if (done) return;
        done = true;
        clearTimeout(hedge);
        if (ok) resolve(value); else reject(value);
      };
      const launch = () => {
        if (done || launched >= 2) return;
        launched++;
        pending++;
        this._post(path, body, { timeoutMs: left() }).then(
          (r) => { pending--; finish(true, r); },
          (e) => {
            pending--;
            const s = Number(e && e.status) || 0;
            if (s && s < 500) {
              // A real Fox error answer (bad key, rate limit, ...). Only final once nothing else is still running.
              if (!final4xx) final4xx = e;
              if (pending === 0) finish(false, final4xx);
              return;
            }
            if (pending === 0) {
              if (launched < 2) launch(); // network error / timeout / 5xx: retry at once, no sleeping
              else finish(false, final4xx || e);
            }
          }
        );
      };
      hedge = setTimeout(() => { if (!done && launched < 2) launch(); }, HEDGE_AFTER);
      launch();
    });
  }
  order({ gameCode, itemCode, gameItemId, reference, ...inputValues } = {}) {
    const body = { ...inputValues, reference: reference ?? crypto.randomUUID() };
    if (gameItemId != null) body.game_item_id = gameItemId;
    else { body.game_code = gameCode; body.item_code = itemCode; }
    // Longer timeout than lookups: a real order can take a while, and timing out early forces a manual check.
    return this._post('/orders', body, { signed: true, timeoutMs: 30000 });
  }
  orderStatus(id) {
    return this._get(`/orders/${encodeURIComponent(id)}`, { signed: true, timeoutMs: 15000 });
  }
}
// Trimmed: a stray space or line break pasted into Render is cut from HTTP headers but NOT from the encrypted body.
const clean = (v) => String(v || '').trim();
const foxClient = () => new FoxClient({ uid: clean(E.FOX_UID), apiKey: clean(E.FOX_API_KEY), apiSecret: clean(E.FOX_API_SECRET) });

module.exports = ({ app, db, auth, member, wrap, bad, tellAdmin, limited, limitedWait, clientIp, baray, guard, markPaid, ipHash }) => {
  const notify = async (ref) => {
    const snap = await ref.get();
    if (!snap.exists) return;
    const o = snap.data();
    if (o.notified) return;
    // Only paid orders alert the owner; unpaid / expired KHQR checkouts are handled by the QR sweep.
    if (o.status === 'awaiting_payment' || o.status === 'expired') return;
    const p = PRODUCTS[o.region];
    const ok = await tellAdmin(`New ${p ? p.name : o.region || 'Game'} order\nOrder: ${ref.id}\n${o.pack}\nPlayer ID: ${o.playerId}${o.zoneId ? ` (${o.zoneId})` : ''}\nPaid: $${(o.cents / 100).toFixed(2)}\nUser: ${o.guest ? 'Guest (no account)' : o.email || '-'}\nDelivery: ${o.supplier || 'send by hand'}`);
    if (ok) await ref.update({ notified: true });
  };
  // Fox status text -> 'done', 'failed' or 'pending'. Anything unrecognised stays pending: never refund on a guess.
  const foxState = (s) => {
    const v = String(s || '').trim().toLowerCase();
    if (/^(completed?|success(ful)?|succeeded|delivered|done)$/.test(v)) return 'done';
    if (/^(failed|failure|refunded|cancell?ed|rejected)$/.test(v)) return 'failed';
    return 'pending';
  };
  // Gives the money back once, when Fox definitely did not deliver. Guests have no balance: marked for a manual refund.
  const refund = (ref, reason) => db.runTransaction(async (t) => {
    const x = await t.get(ref);
    if (!x.exists) return '';
    const o = x.data();
    if (o.refunded || !['processing', 'sent_to_supplier', 'check'].includes(o.status)) return '';
    const at = new Date().toISOString();
    if (o.guest) {
      t.update(ref, { status: 'failed', endedAt: at, supplier: `FAILED (${reason}): guest buyer, refund or send by hand` });
      return 'failed';
    }
    const bref = db.collection('balances').doc(o.uid), bal = await t.get(bref);
    const have = bal.exists ? Number(bal.data().cents) || 0 : 0;
    t.set(bref, { cents: have + o.cents, updatedAt: at }, { merge: true });
    t.set(db.collection('balanceTx').doc(), { uid: o.uid, cents: o.cents, kind: 'refund', orderId: ref.id, at });
    t.update(ref, { status: 'refunded', refunded: true, endedAt: at, supplier: `FAILED (${reason}): refunded to balance automatically, do NOT send` });
    return 'refunded';
  });
  // Asks Fox how a sent order is going (at most once every 8 seconds per order).
  const asked = new Map();
  const refresh = async (ref) => {
    if (!foxConfigured() || Date.now() - (asked.get(ref.id) || 0) < 8000) return;
    if (asked.size > 2000) asked.clear();
    asked.set(ref.id, Date.now());
    const snap = await ref.get();
    const o = snap.exists ? snap.data() : null;
    if (!o || o.status !== 'sent_to_supplier' || !o.supplierOrderId) return;
    const r = await foxClient().orderStatus(o.supplierOrderId);
    const state = foxState(r && r.status);
    if (state === 'done') {
      await db.runTransaction(async (t) => {
        const x = await t.get(ref);
        if (x.exists && x.data().status === 'sent_to_supplier') t.update(ref, { status: 'done', endedAt: new Date().toISOString() });
      });
    } else if (state === 'failed') {
      const result = await refund(ref, `Fox order ${o.supplierOrderId} ${r.status}`);
      if (result) await tellAdmin(`Game order FAILED at Fox\nOrder: ${ref.id}\n${o.pack}\nPlayer ID: ${o.playerId}${o.zoneId ? ` (${o.zoneId})` : ''}\n${result === 'refunded' ? 'Money returned to the customer balance. Do not send.' : 'Guest buyer: refund or send by hand.'}`);
    }
  };
  const sweepSent = async () => {
    if (!foxConfigured()) return;
    const s = await db.collection('mlorders').where('status', '==', 'sent_to_supplier').limit(100).get();
    for (const d of s.docs) await refresh(d.ref).catch((e) => console.warn('[mlbb] status check failed:', d.id, e.message));
  };
  setInterval(() => sweepSent().catch((e) => console.warn('[mlbb] status sweep:', e.message)), 60e3).unref();
  // Sends one order to Fox Store, once only. Never retried automatically.
  const send = async (ref) => {
    const snap = await ref.get();
    if (!snap.exists) return;
    const o = snap.data(), code = CODES[`${o.region}|${o.pack}`];
    if (!code || !foxReady()) return;
    // Short and always the same for one order (the order id itself can be 65+ characters).
    const foxRef = crypto.createHash('sha256').update(ref.id).digest('hex').slice(0, 32);
    await ref.update({ foxRef, supplier: 'sending automatically: check Fox Store before sending by hand' });
    try {
      const r = await foxClient().order({ gameCode: code[0], itemCode: code[1], reference: foxRef, player_id: o.playerId, ...(o.zoneId ? { server_id: o.zoneId } : {}) });
      await ref.update({ status: 'sent_to_supplier', supplierOrderId: String(r.id), supplier: `Fox order ${r.id} (${r.status}): do NOT send again` });
      if (foxState(r.status) === 'failed') await refund(ref, `Fox order ${r.id} ${r.status}`);
      else if (foxState(r.status) === 'done') await ref.update({ status: 'done' });
    } catch (e) {
      console.error('[mlbb] Fox order failed:', ref.id, e.message, JSON.stringify(e.detail || null));
      // These replies mean Fox refused the order, so nothing was created: refund. Anything else is unknown: a person checks.
      if ([400, 401, 403, 404, 422, 429].includes(e.status)) await refund(ref, e.message);
      else await ref.update({ status: 'check', supplier: `FAILED or unknown (${e.message}): check Fox Store history before sending by hand` });
    }
  };
  // Runs after an order is paid (balance or confirmed KHQR): send to Fox Store, then alert the owner.
  const deliver = (ref) => (async () => {
    try { await send(ref); } catch (e) { console.error('[mlbb] delivery step failed:', ref.id, e.message); }
    try { await notify(ref); } catch (e) { console.error('[mlbb] notify failed:', ref.id, e.message); }
  })();
  const retryAlerts = () => db.collection('mlorders').where('notified', '==', false).limit(10).get()
    .then(async (s) => { for (const d of s.docs) await notify(d.ref).catch((e) => console.warn('[mlbb] alert retry failed:', d.id, e.message)); })
    .catch((e) => console.warn('[mlbb] alert retry failed:', e.message));
  setInterval(retryAlerts, 300e3).unref();

  app.get('/api/ml/products', (req, res) => res.json(PRODUCTS));
  // Checks a Mobile Legends account (Player ID + Zone ID) at Fox Store and returns its in-game name.
  // Public (works before sign-in); never places an order. Free Fire has a Player ID only.
  const LOOKUP_GAME = { kh: 'mlbb', ph: 'mlbb_exclusive', id: 'mlbb_id', ff: 'free-fire-kh-instant' };
  const found = new Map(); // verified accounts, 10 minutes
  const notFound = new Map(); // wrong IDs, 60 seconds, so a double tap does not ask Fox again
  const lookups = new Map(); // one Fox request per ID even when the page asks twice at once
  const findAccount = async (region, pid, zid) => {
    const key = `${region}|${pid}|${zid}`, hit = found.get(key);
    if (hit && Date.now() - hit.at < 600e3) return { ok: true, name: hit.name };
    const missAt = notFound.get(key);
    if (missAt && Date.now() - missAt < 60e3) return { ok: false, error: 'not_found' };
    if (!foxConfigured()) return { ok: false, error: 'lookup_unavailable' };
    if (lookups.has(key)) return lookups.get(key);
    const run = (async () => {
      try {
        const input = { player_id: pid, ...(zid ? { server_id: zid } : {}) };
        const read = (r) => (r && r.valid === true && typeof r.name === 'string' ? r.name.trim().slice(0, 40) : '');
        let name = '';
        if (region === 'id') {
          // Fox's Indonesia check also accepts KH/PH accounts, so those two checks are required too. Run all three
          // together (one wait instead of two); a missing Indonesia result answers "not found" without waiting for them.
          const checks = [LOOKUP_GAME.id, LOOKUP_GAME.kh, LOOKUP_GAME.ph].map((game) =>
            foxClient().lookup(game, input).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e })));
          const main = await checks[0];
          if (!main.ok) throw main.e;
          name = read(main.v);
          if (!name) return { ok: false, error: 'not_found' };
          for (const other of await Promise.all(checks.slice(1))) {
            if (!other.ok) throw other.e;
            if (other.v && other.v.valid === true) return { ok: false, error: 'not_found' };
            if (!other.v || other.v.valid !== false) throw new Error('unclear region reply');
          }
        } else {
          name = read(await foxClient().lookup(LOOKUP_GAME[region], input));
        }
        if (!name) return { ok: false, error: 'not_found' };
        if (found.size > 2000) found.clear();
        found.set(key, { at: Date.now(), name });
        notFound.delete(key);
        return { ok: true, name };
      } catch (e) {
        console.error('[mlbb] lookup failed:', region, e.message, JSON.stringify(e.detail || null));
        return { ok: false, error: 'lookup_unavailable' };
      }
    })();
    lookups.set(key, run);
    const out = await run;
    lookups.delete(key);
    if (out && out.error === 'not_found') {
      if (notFound.size > 2000) notFound.clear();
      notFound.set(key, Date.now());
    }
    return out;
  };
  // No verified account, no payment.
  const requireAccount = async ({ region, pid, zid }) => {
    const r = await findAccount(region, pid, zid);
    if (r.ok) return r.name;
    if (r.error === 'not_found') throw bad('Account not found. Check your game ID.');
    throw bad('Could not check your game ID right now. Please try again.', 503);
  };
  app.post('/api/ml/lookup', wrap(async (req, res) => {
    const { region, playerId, zoneId } = req.body || {};
    if (typeof region !== 'string' || !Object.hasOwn(LOOKUP_GAME, region)) return res.json({ ok: false, error: 'lookup_not_supported' });
    const pid = typeof playerId === 'string' ? playerId.trim() : '';
    const zid = PRODUCTS[region].zone && typeof zoneId === 'string' ? zoneId.trim() : '';
    if (!/^\d{5,12}$/.test(pid) || (PRODUCTS[region].zone && !/^\d{3,6}$/.test(zid))) throw bad('Check your game ID');
    // Keyed by the real visitor IP behind Cloudflare, never the shared Cloudflare edge IP.
    const wait = limitedWait('mllook:' + (clientIp(req) || 'x'), 240, 3600e3);
    if (wait) throw bad('Too many checks. Please wait a moment.', 429, { retryAfter: wait });
    res.json(await findAccount(region, pid, zid));
  }));
  // Shared checks for balance and KHQR orders: package exists and is priced, price matches, IDs and request id are valid.
  const parseOrder = (body) => {
    const { region, pack, playerId, zoneId, reqId, cents: shown } = body || {};
    const product = typeof region === 'string' && Object.hasOwn(PRODUCTS, region) ? PRODUCTS[region] : null;
    const item = product && typeof pack === 'string' ? product.packs.find((p) => p[1] === pack) : null;
    if (!item || !(Number.isInteger(item[2]) && item[2] > 0)) throw bad('This package is not available');
    if (shown !== item[2]) throw bad('The price changed. Please refresh the page and pick the package again.');
    const pid = typeof playerId === 'string' ? playerId.trim() : '';
    const zid = typeof zoneId === 'string' ? zoneId.trim() : '';
    if (!/^\d{5,12}$/.test(pid) || (product.zone && !/^\d{3,6}$/.test(zid))) throw bad('Check your game ID');
    if (typeof reqId !== 'string' || !/^[a-z0-9-]{10,40}$/i.test(reqId)) throw bad('Please reopen the form and try again');
    return { region, name: item[1], cents: item[2], pid, zid: product.zone ? zid : '', reqId };
  };
  const topupsOpen = () => !!(E.TELEGRAM_BOT_TOKEN && E.TELEGRAM_ADMIN_CHAT_ID);

  // ---------- balance payment ----------
  app.post('/api/ml/order', auth, member, wrap(async (req, res) => {
    const { region, name, cents, pid, zid, reqId } = parseOrder(req.body);
    if (!topupsOpen()) throw bad('Top-ups are temporarily closed', 503);
    if (limited('ml:' + req.user.uid, 10, 3600e3)) throw bad('Too many orders. Please try again later.', 429);
    await requireAccount({ region, pid, zid });
    const uid = req.user.uid, at = new Date().toISOString();
    const ref = db.collection('mlorders').doc(uid + '_' + reqId); // same request can never charge twice
    const bref = db.collection('balances').doc(uid);
    const fresh = await db.runTransaction(async (t) => {
      const [old, bal] = [await t.get(ref), await t.get(bref)];
      if (old.exists) return false;
      const have = bal.exists ? Number(bal.data().cents) || 0 : 0;
      if (have < cents) throw bad('Not enough balance. Please top up first.');
      t.set(bref, { cents: have - cents, updatedAt: at }, { merge: true });
      t.set(db.collection('balanceTx').doc(), { uid, cents: -cents, kind: 'spend', orderId: ref.id, at });
      t.set(ref, { uid, email: req.user.email || '', region, pack: name, cents, playerId: pid, zoneId: zid, method: 'balance', status: 'processing', notified: false, at, viewToken: crypto.randomBytes(12).toString('hex') });
      return true;
    });
    const saved = await ref.get();
    res.json({ orderId: ref.id, status: 'processing', viewToken: saved.data().viewToken || '' });
    if (fresh) deliver(ref);
  }));

  // ---------- KHQR (Baray hosted checkout) ----------
  // Lifecycle: awaiting_payment -> processing (paid, claimed once in a transaction) -> sent_to_supplier / check / ...
  // Unpaid QR orders become 'expired'. Orders live in mlorders, id = uid_reqId (same as balance orders).
  const mlChecked = new Map(); // order id -> last live Baray check (ms)
  const barayOk = () => !!(baray && typeof baray.ready === 'function' && baray.ready() && typeof baray.create === 'function' && typeof baray.check === 'function');
  const claimTx = (ref, intentId) => db.runTransaction(async (t) => {
    const x = await t.get(ref);
    if (!x.exists) return { claimed: false, status: 'missing' };
    const c = x.data();
    if (c.status !== 'awaiting_payment' && c.status !== 'expired') return { claimed: false, status: c.status };
    if (!c.payment || c.payment.provider !== 'baray' || (intentId && c.payment.intentId !== intentId)) return { claimed: false, status: c.status };
    const now = new Date().toISOString();
    t.update(ref, { status: 'processing', paidAt: now, notified: false, 'payment.paid': true, 'payment.paidAt': now, 'payment.paymentStatus': 'PAID' });
    return { claimed: true, status: 'processing', uid: c.uid, guest: c.guest, ipHash: c.ipHash };
  });
  const mlClaim = async (ref, intentId) => {
    const c = await claimTx(ref, intentId);
    if (c.claimed) { markPaid(c.uid, 'mlorder'); if (c.guest && c.ipHash) markPaid(c.ipHash, 'gorder'); }
    return c;
  };
  // Reuses the live Baray intent, or asks Baray for a new one when the old link is dead. Never opens a second payment for a paid order.
  async function liveMlPayment(ref, o) {
    const old = o.payment || {};
    const state = old.intentId ? await baray.check(old.intentId) : { available: false, notFound: true };
    if (state.paid) return { paid: true, ...old };
    if (!state.available && !state.notFound) return old; // status unknown: keep the current link
    const k = await baray.create({ orderId: ref.id, cents: o.cents, back: '#ml=' + ref.id + '.' + o.viewToken });
    if (k.intentId === old.intentId) return old;
    const payment = { ...old, ...k };
    await ref.update({ payment });
    return payment;
  }
  // Verifies one top-up with Baray, claims a paid QR order once and starts delivery.
  // state: 'waiting' (not paid yet), 'paid' (money received), 'expired' (window over and unpaid).
  async function checkMlOrder(ref, o, verify = true) {
    if (!o) return { state: 'expired', status: 'expired' };
    if (o.status === 'expired') return { state: 'expired', status: 'expired' };
    if (o.status !== 'awaiting_payment') return { state: 'paid', status: o.status };
    const pay = o.payment;
    if (!pay || pay.provider !== 'baray' || !pay.intentId || !verify || !barayOk()) return { state: 'waiting', status: o.status };
    const chk = await baray.check(pay.intentId);
    if (chk.paid) {
      const c = await mlClaim(ref, pay.intentId);
      if (c.claimed) deliver(ref);
      if (c.status === 'missing' || c.status === 'expired') return { state: 'expired', status: c.status };
      if (c.status === 'awaiting_payment') return { state: 'waiting', status: c.status };
      return { state: 'paid', status: c.status };
    }
    if (pay.expiresAt && Date.now() > pay.expiresAt + 60000) {
      const final = await db.runTransaction(async (t) => {
        const x = await t.get(ref);
        if (!x.exists) return 'missing';
        const c = x.data();
        if (c.status !== 'awaiting_payment') return c.status;
        if (!c.payment || c.payment.intentId !== pay.intentId) return c.status; // a newer payment link was issued meanwhile
        t.update(ref, { status: 'expired', endedAt: new Date().toISOString() });
        return 'expired';
      });
      if (final === 'expired' || final === 'missing') return { state: 'expired', status: final };
      if (final === 'awaiting_payment') return { state: 'waiting', status: final };
      return { state: 'paid', status: final };
    }
    return { state: 'waiting', status: o.status };
  }
  // Starts (or reuses) a KHQR payment for a selected package. Members and guests; no balance is touched here.
  app.post('/api/ml/order/qr', auth, wrap(async (req, res) => {
    const { region, name, cents, pid, zid, reqId } = parseOrder(req.body);
    if (!topupsOpen()) throw bad('Top-ups are temporarily closed', 503);
    if (!barayOk()) throw bad('KHQR payment is not available right now. Please try again later.', 503);
    if (limited('mlqr:' + req.user.uid, 20, 3600e3)) throw bad('Too many payment requests. Please try again later.', 429);
    await requireAccount({ region, pid, zid });
    guard(req, 'mlorder'); // same guest and unpaid-QR limits as Robux
    const uid = req.user.uid, at = new Date().toISOString();
    const ref = db.collection('mlorders').doc(uid + '_' + reqId);
    // No 'notified' field yet: the alert/retry query only picks up paid orders (mlClaim sets notified:false).
    const base = { uid, email: req.user.email || '', region, pack: name, cents, playerId: pid, zoneId: zid, method: 'qr', guest: !!req.guest, ipHash: ipHash(req) };
    const got = await db.runTransaction(async (t) => {
      const old = await t.get(ref);
      if (old.exists) {
        const c = old.data();
        // The same request id can only ever mean the same order.
        if (c.uid !== uid || c.region !== region || c.pack !== name || c.cents !== cents || c.playerId !== pid || (c.zoneId || '') !== zid) throw bad('Please reopen the form and try again');
        if (c.status === 'expired') { // unpaid attempt ran out: revive this request with a fresh payment link
          const o = { ...base, status: 'awaiting_payment', viewToken: crypto.randomBytes(12).toString('hex'), at };
          t.set(ref, o);
          return { exists: false, data: o };
        }
        return { exists: true, data: c };
      }
      const o = { ...base, status: 'awaiting_payment', viewToken: crypto.randomBytes(12).toString('hex'), at };
      t.set(ref, o);
      return { exists: false, data: o };
    });
    const o = got.data;
    if (o.status !== 'awaiting_payment') {
      // Already paid (also catches a balance order with the same request id): never open a second payment.
      return res.json({ orderId: ref.id, paid: true, state: 'paid', status: o.status });
    }
    if (o.method !== 'qr') throw bad('Please reopen the form and try again');
    const payment = await liveMlPayment(ref, o);
    if (payment.paid) {
      const c = await mlClaim(ref, payment.intentId);
      if (c.claimed) deliver(ref);
      const st = c.status === 'awaiting_payment' ? 'waiting' : 'paid';
      return res.json({ orderId: ref.id, paid: st === 'paid', state: st, status: c.status });
    }
    res.json({ orderId: ref.id, state: 'waiting', status: 'awaiting_payment', checkoutUrl: payment.checkoutUrl, expiresAt: payment.expiresAt, viewToken: o.viewToken });
  }));
  // Client polling: tells the page when the QR payment is confirmed (checked with Baray, throttled per order).
  app.get('/api/ml/order/status/:id', auth, wrap(async (req, res) => {
    const ref = db.collection('mlorders').doc(String(req.params.id || ''));
    const snap = await ref.get();
    if (!snap.exists || snap.data().uid !== req.user.uid) throw bad('Not found', 404);
    if (limited('mlst:' + req.user.uid, 600, 3600e3)) throw bad('Too many checks. Please wait a moment.', 429);
    const o = snap.data();
    let verify = true;
    if (o.status === 'awaiting_payment' && o.payment && o.payment.provider === 'baray') {
      const now = Date.now();
      if (mlChecked.size > 2000) mlChecked.clear();
      if (now - (mlChecked.get(ref.id) || 0) < 2500) verify = false; else mlChecked.set(ref.id, now);
    }
    const r = await checkMlOrder(ref, o, verify);
    res.json({ orderId: ref.id, state: r.state, status: r.status });
  }));
  // Resume a pending KHQR order from the dashboard ("Pay now"): returns a live checkout link, or confirms it was paid.
  app.post('/api/ml/order/resume/:id', auth, wrap(async (req, res) => {
    const ref = db.collection('mlorders').doc(String(req.params.id || ''));
    const snap = await ref.get();
    if (!snap.exists || snap.data().uid !== req.user.uid) throw bad('Not found', 404);
    if (limited('mlrs:' + req.user.uid, 30, 3600e3)) throw bad('Too many requests. Please try again later.', 429);
    const o = snap.data();
    if (o.status !== 'awaiting_payment') return res.json({ orderId: ref.id, paid: o.status !== 'expired', state: o.status === 'expired' ? 'expired' : 'paid', status: o.status });
    if (o.method !== 'qr' || !o.payment || o.payment.provider !== 'baray') throw bad('This order is not a KHQR payment.', 400);
    if (!barayOk()) throw bad('KHQR payment is not available right now. Please pay with balance.', 503);
    const exp = Number(o.payment.expiresAt) || 0;
    if (exp && Date.now() > exp + 60000) {
      const r = await checkMlOrder(ref, o, true); // final check: a late payment is still honoured, otherwise it expires
      if (r.state === 'paid') return res.json({ orderId: ref.id, paid: true, state: 'paid', status: r.status });
      if (r.state === 'expired') return res.json({ orderId: ref.id, paid: false, state: 'expired', status: 'expired' });
      throw bad('The payment is still being confirmed. Please check again in a moment.', 409);
    }
    const payment = await liveMlPayment(ref, o);
    if (payment.paid) {
      const c = await mlClaim(ref, payment.intentId);
      if (c.claimed) deliver(ref);
      const st = c.status === 'awaiting_payment' ? 'waiting' : 'paid';
      return res.json({ orderId: ref.id, paid: st === 'paid', state: st, status: c.status });
    }
    res.json({ orderId: ref.id, paid: false, state: 'waiting', status: 'awaiting_payment', checkoutUrl: payment.checkoutUrl, expiresAt: payment.expiresAt });
  }));
  // Order page after paying. The secret token stands in for a login, so it works for guests in any browser.
  app.get('/api/ml/order/track/:id', wrap(async (req, res) => {
    const wait = limitedWait('mltrack:' + clientIp(req), 90, 60000);
    if (wait) throw bad('Too many requests', 429, { retryAfter: wait });
    const ref = db.collection('mlorders').doc(String(req.params.id || '').slice(0, 80));
    const snap = await ref.get(), o = snap.exists ? snap.data() : null, k = Buffer.from(String(req.query.k || ''));
    const t = Buffer.from(String((o && o.viewToken) || ''));
    if (!t.length || k.length !== t.length || !crypto.timingSafeEqual(k, t)) throw bad('Order not found', 404);
    const now = Date.now(), verify = now - (mlChecked.get(ref.id) || 0) >= 2500;
    if (verify) mlChecked.set(ref.id, now);
    const r = await checkMlOrder(ref, o, verify);
    if (r.status === 'sent_to_supplier') {
      await refresh(ref).catch((e) => console.warn('[mlbb] status check failed:', ref.id, e.message));
      const now2 = await ref.get();
      if (now2.exists) r.status = now2.data().status;
    }
    res.json({ orderId: ref.id, state: r.state, status: r.status, pack: o.pack, playerId: o.playerId, cents: o.cents,
      zoneId: o.zoneId || '', method: o.method, at: o.at, guest: !!o.guest,
      checkoutUrl: r.state === 'waiting' && o.payment && o.payment.expiresAt > now ? o.payment.checkoutUrl : '' });
  }));
  // Background: expires unpaid KHQR top-ups after their window and recovers payments whose webhook was missed.
  const sweepMlQr = async () => {
    if (!barayOk()) return;
    const snap = await db.collection('mlorders').where('status', '==', 'awaiting_payment').limit(50).get();
    const now = Date.now();
    for (const d of snap.docs) {
      const o = d.data() || {};
      const pay = o.payment;
      if (!pay || pay.provider !== 'baray' || !pay.intentId) continue; // only QR orders can wait for payment
      if (pay.expiresAt && now < pay.expiresAt + 60000) continue;      // window still open: the page + webhook check it
      if (now - (mlChecked.get(d.id) || 0) < 30000) continue;
      mlChecked.set(d.id, now);
      try { await checkMlOrder(d.ref, o, true); } catch (e) { console.warn('[mlbb] QR sweep failed:', d.id, e.message); }
    }
  };
  setInterval(() => sweepMlQr().catch((e) => console.warn('[mlbb] QR sweep:', e.message)), 120e3).unref();

  // Used by the shared /api/baray/webhook route in server.js.
  return { checkOrder: checkMlOrder };
};
