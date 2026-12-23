// ================================================================
// MacroPulse — app.js
// Curated by Yuvraj Sureka | IB Analyst | CFA L2 | Trading
//
// DATA SOURCES:
//   Equities, yields, FX, commodities, news → data.json
//     (built server-side by scripts/fetch-data.mjs from the Yahoo Finance
//      chart API + Yahoo Finance news / RSS, refreshed by a GitHub Action
//      every 10 minutes — a static page cannot call Yahoo directly)
//   Crypto prices + dominance → CoinGecko direct (CORS enabled, no key)
//   Crypto backup             → Binance direct   (CORS enabled, no key)
//   FX rates                  → Yahoo Finance quotes in data.json
// ================================================================

'use strict';

// ── CONFIG ──────────────────────────────────────────────────────────
const CFG = {
  REFRESH_MS:    45000,
  CHUNK_SIZE:    4,       // symbols per concurrent Yahoo batch
  CHUNK_DELAY:   400,     // ms between batches
  FETCH_TIMEOUT: 8000,    // ms per fetch attempt
};

// ── UTILITIES ────────────────────────────────────────────────────────
const $  = id => document.getElementById(id);
const qs = sel => document.querySelector(sel);
const fmt     = (n, d=2) => (n != null && !isNaN(n)) ? Number(n).toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d}) : '—';
const fmtPct  = n => (n != null && !isNaN(n)) ? (n>=0?'+':'') + Number(n).toFixed(2) + '%' : '—';
const clr     = n => n == null ? 'flat' : n > 0 ? 'up' : n < 0 ? 'down' : 'flat';
const fillClr = n => n > 0 ? 'fill-up' : n < 0 ? 'fill-down' : '';
const sleep   = ms => new Promise(r => setTimeout(r, ms));
const shuffle = arr => { const a=[...arr]; for(let i=a.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[a[i],a[j]]=[a[j],a[i]];} return a; };

// ── SYMBOL REGISTRY ──────────────────────────────────────────────────
const SYM = {
  us:    ['^GSPC','^NDX','^DJI','^RUT'],
  eu:    ['^STOXX50E','^FTSE','^GDAXI'],
  asia:  ['^N225','^HSI','000001.SS','^KS11'],
  india: ['^NSEI','^NSEBANK','RELIANCE.NS','TCS.NS'],
  yield: ['^IRX','^FVX','^TNX','^TYX'],
  fx:    ['EURUSD=X','GBPUSD=X','USDJPY=X','DX-Y.NYB','USDINR=X'],
  comm:  ['GC=F','SI=F','HG=F','CL=F','BZ=F','NG=F'],
  ai_us: ['NVDA','MSFT','AMZN','GOOGL','META','AMD','AVGO'],
  ai_tw: ['TSM','2330.TW','005930.KS','000660.KS'],
  ai_jp: ['8035.T','6857.T','9984.T','BABA','TCEHY'],
};

const NAMES = {
  '^GSPC':'S&P 500','^NDX':'Nasdaq 100','^DJI':'Dow Jones','^RUT':'Russell 2000',
  '^STOXX50E':'Euro Stoxx 50','^FTSE':'FTSE 100','^GDAXI':'DAX 40',
  '^N225':'Nikkei 225','^HSI':'Hang Seng','000001.SS':'Shanghai Comp.','^KS11':'KOSPI',
  '^NSEI':'Nifty 50','^NSEBANK':'Bank Nifty','RELIANCE.NS':'Reliance Inds','TCS.NS':'TCS',
  '^IRX':'US 3M Bill','^FVX':'US 5Y Note','^TNX':'US 10Y Note','^TYX':'US 30Y Bond',
  'EURUSD=X':'EUR/USD','GBPUSD=X':'GBP/USD','USDJPY=X':'USD/JPY','DX-Y.NYB':'DXY Index','USDINR=X':'USD/INR',
  'GC=F':'Gold','SI=F':'Silver','HG=F':'Copper','CL=F':'WTI Crude','BZ=F':'Brent Crude','NG=F':'Natural Gas',
  'NVDA':'NVIDIA','MSFT':'Microsoft','AMZN':'Amazon','GOOGL':'Alphabet','META':'Meta','AMD':'AMD','AVGO':'Broadcom',
  'TSM':'TSMC ADR','2330.TW':'TSMC','005930.KS':'Samsung','000660.KS':'SK Hynix',
  '8035.T':'Tokyo Electron','6857.T':'Advantest','9984.T':'SoftBank','BABA':'Alibaba','TCEHY':'Tencent',
};

// ── SESSION STORAGE CACHE ────────────────────────────────────────────
const CACHE = {
  set(k, v) { try { sessionStorage.setItem('mp_'+k, JSON.stringify({v, t:Date.now()})); } catch(e){} },
  get(k, maxAgeMs=86400000) {
    try {
      const raw = sessionStorage.getItem('mp_'+k);
      if (!raw) return null;
      const {v,t} = JSON.parse(raw);
      return (Date.now()-t < maxAgeMs) ? v : null;
    } catch(e){ return null; }
  }
};

// ── ROLLING DATA STORE (for z-score normalization) ───────────────────
const DS = {
  push(sym, pct) {
    if (pct == null || isNaN(pct)) return;
    const key = 'ds_'+sym;
    let arr = CACHE.get(key, 90*86400000) || [];
    arr.push(pct);
    if (arr.length > 30) arr = arr.slice(-30);
    CACHE.set(key, arr);
  },
  zScore(sym) {
    const arr = CACHE.get('ds_'+sym, 90*86400000) || [];
    if (arr.length < 3) return null;
    const mean = arr.reduce((a,b)=>a+b,0)/arr.length;
    const std  = Math.sqrt(arr.map(v=>(v-mean)**2).reduce((a,b)=>a+b,0)/arr.length);
    if (std===0) return 0;
    return (arr[arr.length-1]-mean)/std;
  },
  zToScore(z) {
    if (z==null) return null;
    return Math.round(((Math.max(-3,Math.min(3,z))+3)/6)*100);
  }
};

// ── GLOBAL STATE ─────────────────────────────────────────────────────
let GD = {};   // globalData: sym → {price, changePct, change, stale?}
let FX = {};   // fxData from Frankfurter: {EUR, GBP, JPY, INR}
let CD = {};   // cryptoData: {coins[], global{}}

// Quantitative state — single source of truth
const QS = {
  spxPct:null, ndxPct:null, djiPct:null, rutPct:null,
  yield3m:null, yield10y:null, yield30y:null,
  yield10yPct:null, yield3mPct:null,
  dxyPct:null, dxyPrice:null,
  goldPct:null, copperPct:null, oilPct:null, brentPct:null,
  nvdaPct:null, tsmPct:null, amdPct:null, msftPct:null,
  inrPct:null, inrPrice:null, niftyPct:null, niftyPrice:null, bniftyPct:null,
  btcPct:null, ethPct:null, btcDom:null,
  curveSpread:null   // 10Y - 3M
};

// Sentiment index and macro tilt, both computed server-side in
// scripts/sentiment.mjs and delivered in data.json.
let SENT = null;
let TILT = null;

// ================================================================
// FETCH LAYER
// Strategy per data type:
//   Equities / yields / commodities / news → data.json (same origin)
//   Crypto → CoinGecko direct, Binance direct fallback, cache
//   FX     → Yahoo quotes in data.json
// ================================================================

async function fetchRaw(url, timeout=CFG.FETCH_TIMEOUT) {
  const ctrl  = new AbortController();
  const timer = setTimeout(()=>ctrl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!r.ok) throw new Error('HTTP '+r.status);
    return r;
  } catch(e) { clearTimeout(timer); throw e; }
}

// Parse Yahoo Finance chart API — extracts LIVE price correctly
// The chart endpoint returns:
//   meta.regularMarketPrice  → current live/last-trade price ✓
//   meta.previousClose       → previous session close ✓
//   meta.regularMarketTime   → unix timestamp of last trade ✓
// We NEVER use chartPreviousClose (that's the close before previous close)
function parseYahoo(json) {
  const result = json?.chart?.result?.[0];
  if (!result) return null;

  const meta = result.meta;
  if (!meta) return null;

  // regularMarketPrice = most recent trade price (live during market hours,
  // last close when market is closed) — this is always the correct current price
  const price = meta.regularMarketPrice;
  if (!price || price === 0) return null;

  // previousClose = the close of the most recently completed session
  const prev = meta.previousClose || meta.chartPreviousClose;
  if (!prev || prev === 0) return null;

  const change    = price - prev;
  const changePct = (change / prev) * 100;

  // Timestamp of last trade — used to detect truly stale data
  const lastTradeTs = meta.regularMarketTime
    ? meta.regularMarketTime * 1000
    : null;

  // Flag as stale if last trade was more than 36 hours ago
  // (covers weekends — last trade Friday is valid on Saturday/Sunday)
  const isStale = lastTradeTs
    ? (Date.now() - lastTradeTs) > 36 * 60 * 60 * 1000
    : false;

  return {
    price,
    change,
    changePct,
    prev,
    lastTradeTs,
    stale: isStale,
    currency: meta.currency || 'USD',
    exchangeName: meta.exchangeName || '',
  };
}

// ── DATA FILE ────────────────────────────────────────────────────────
// The numbers are fetched server-side by scripts/fetch-data.mjs, which a
// GitHub Action runs every 10 minutes and commits as data.json next to this
// page. A browser cannot call Yahoo Finance directly (the endpoint sends no
// CORS headers), and every public CORS proxy this page used to lean on is now
// dead or key-gated. Reading a same-origin file always works.
const SYM_ALL = [
  ...SYM.us, ...SYM.eu, ...SYM.asia, ...SYM.india,
  ...SYM.yield, ...SYM.fx, ...SYM.comm,
  ...SYM.ai_us, ...SYM.ai_tw, ...SYM.ai_jp,
];

let DATA_FILE = { at: 0, payload: null };
let DATA_TS   = null;   // generated_at of the data currently on screen
let DATA_FETCH = null;  // { serverMs, localMs } — when data.json was last fetched
let LAST_FETCH_ERROR = null;

const STALE_AFTER_MS = 45 * 60 * 1000;   // older than this = flag the page as stale

let DATA_INFLIGHT = null;
async function loadDataFile(force = false) {
  if (!force && DATA_FILE.payload && Date.now() - DATA_FILE.at < 20000) return DATA_FILE.payload;
  if (DATA_INFLIGHT) return DATA_INFLIGHT;
  DATA_INFLIGHT = (async () => {
    try {
      const r = await fetchRaw('data.json?t=' + Date.now(), 12000);
      const serverDate = r.headers.get('date');   // server clock, for honest ageing
      const payload = await r.json();
      DATA_FILE  = { at: Date.now(), payload };
      DATA_FETCH = { serverMs: serverDate ? Date.parse(serverDate) : null, localMs: Date.now() };
      return payload;
    } finally {
      DATA_INFLIGHT = null;
    }
  })();
  return DATA_INFLIGHT;
}

// ── DATA FRESHNESS ───────────────────────────────────────────────────
// "now" is estimated from the HTTP Date header of the data.json response when
// it is available, so a wrong laptop clock cannot make the age (or the stale
// flag) lie. The timestamp itself always comes from data.json's generated_at.
function nowEstimate() {
  if (DATA_FETCH && DATA_FETCH.serverMs) {
    return DATA_FETCH.serverMs + (Date.now() - DATA_FETCH.localMs);
  }
  return Date.now();
}

function fmtIST(d) {
  const p = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
  }).formatToParts(d).reduce((o, x) => { o[x.type] = x.value; return o; }, {});
  const hh = String(p.hour).padStart(2, '0');
  const ap = (p.dayPeriod || 'AM').toUpperCase();
  return `${p.day} ${p.month} ${p.year}, ${hh}:${p.minute} ${ap} IST`;
}

function ageText(ms) {
  if (!isFinite(ms) || ms < 0) ms = 0;
  const m = Math.floor(ms / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 24) return rm ? `${h}h ${rm}m` : `${h}h`;
  const d = Math.floor(h / 24), rh = h % 24;
  return rh ? `${d}d ${rh}h` : `${d}d`;
}

function renderDataStatus() {
  const el = $('dataStatus');
  if (!el) return;

  const errEl = $('dsErr');
  if (errEl) {
    errEl.textContent = LAST_FETCH_ERROR || '';
    errEl.style.display = LAST_FETCH_ERROR ? 'block' : 'none';
  }

  const tEl = $('dsTime'), aEl = $('dsAge'), wEl = $('dsWarn');
  const gen = DATA_TS ? new Date(DATA_TS) : null;

  if (!gen || isNaN(gen.getTime())) {
    el.dataset.state = 'unknown';
    if (tEl) tEl.textContent = 'Data timestamp unavailable';
    if (aEl) aEl.textContent = '—';
    if (wEl) wEl.textContent = 'The data file carried no readable generated_at, so the age of these prices cannot be confirmed.';
    return;
  }

  const age   = nowEstimate() - gen.getTime();
  const stale = age > STALE_AFTER_MS;
  el.dataset.state = stale ? 'stale' : 'fresh';

  if (tEl) tEl.textContent = 'Data generated ' + fmtIST(gen);
  if (aEl) aEl.textContent = ageText(age) + ' ago';
  if (wEl) {
    wEl.textContent = stale
      ? `STALE DATA — these prices are ${ageText(age)} old and are not live. The data job last published at ${fmtIST(gen)}.`
      : '';
  }
}

function toQuoteMap(payload) {
  const out = {};
  const quotes = payload?.quotes || {};
  const now = Date.now();
  for (const [sym, q] of Object.entries(quotes)) {
    if (!q || typeof q.price !== 'number' || !q.prev) continue;
    out[sym] = {
      price:        q.price,
      prev:         q.prev,
      change:       q.change,
      changePct:    q.changePct,
      lastTradeTs:  q.ts || null,
      stale:        q.ts ? (now - q.ts) > 36 * 60 * 60 * 1000 : false,
      currency:     q.currency || 'USD',
      exchangeName: q.exchange || '',
    };
  }
  return out;
}

async function fetchAllYahoo(force = false) {
  try {
    const payload = await loadDataFile(force);
    DATA_TS = payload?.generated_at || null;
    LAST_FETCH_ERROR = null;
    const parsed = toQuoteMap(payload);
    if (Object.keys(parsed).length) {
      Object.entries(parsed).forEach(([s, v]) => CACHE.set('y_' + s, v));
      return parsed;
    }
    console.warn('data.json carried no usable quotes');
  } catch (e) {
    LAST_FETCH_ERROR = "Couldn't fetch the latest published data (data.json).";
    console.warn('data.json failed to load:', e);
  }
  // Last resort: whatever this browser cached on an earlier visit
  const cached = {};
  for (const sym of SYM_ALL) {
    const c = CACHE.get('y_' + sym, 72 * 60 * 60 * 1000);
    if (c) cached[sym] = { ...c, stale: true };
  }
  return cached;
}

// ── CRYPTO: CoinGecko → Binance fallback ────────────────────────────
async function fetchCrypto() {
  // Try CoinGecko directly — it has CORS enabled
  try {
    const [coins, global] = await Promise.all([
      fetchRaw('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=bitcoin,ethereum,solana&order=market_cap_desc&per_page=3&sparkline=false&price_change_percentage=24h').then(r=>r.json()),
      fetchRaw('https://api.coingecko.com/api/v3/global').then(r=>r.json()),
    ]);
    if (coins?.length) {
      CACHE.set('crypto_coins',  coins);
      CACHE.set('crypto_global', global?.data);
      return { coins, global: global?.data };
    }
  } catch(e) {}

  // Binance fallback (native CORS) — only gives BTC/ETH/SOL prices
  try {
    const tickers = await fetchRaw('https://api.binance.com/api/v3/ticker/24hr?symbols=["BTCUSDT","ETHUSDT","SOLUSDT"]').then(r=>r.json());
    const MAP = { BTCUSDT:'bitcoin', ETHUSDT:'ethereum', SOLUSDT:'solana' };
    const NAMES_B = { BTCUSDT:'Bitcoin', ETHUSDT:'Ethereum', SOLUSDT:'Solana' };
    const coins = tickers.map(t=>({
      id:   MAP[t.symbol],
      name: NAMES_B[t.symbol],
      current_price: parseFloat(t.lastPrice),
      price_change_percentage_24h: parseFloat(t.priceChangePercent),
      total_volume: parseFloat(t.volume)*parseFloat(t.lastPrice),
    }));
    CACHE.set('crypto_coins', coins);
    return { coins, global: CACHE.get('crypto_global') };
  } catch(e) {}

  // Fall back to the crypto block in data.json (built server-side, always there)
  try {
    const payload = await loadDataFile();
    const coins  = payload?.crypto?.coins || [];
    const glob   = payload?.crypto?.global || null;
    if (coins.length) {
      CACHE.set('crypto_coins', coins);
      if (glob) CACHE.set('crypto_global', glob);
      return { coins, global: glob || CACHE.get('crypto_global') || null };
    }
  } catch(e) {}

  // Return cache
  return {
    coins:  CACHE.get('crypto_coins')  || [],
    global: CACHE.get('crypto_global') || null,
  };
}

// ── FX: Frankfurter (live, updates every minute) → open.er-api fallback
// Frankfurter pulls from ECB — updates every business minute
// Far more reliable and fresher than Yahoo Finance FX via proxy
async function fetchFX() {
  // Frankfurter gives rates relative to USD
  try {
    const r = await fetchRaw(
      `https://api.frankfurter.app/latest?from=USD&to=EUR,GBP,JPY,INR,CNY,AUD,CAD`,
      6000
    );
    const d = await r.json();
    if (d?.rates) {
      // Also fetch DXY proxy: USD vs basket of EUR,GBP,JPY,CAD,SEK,CHF
      // Frankfurter doesn't have DXY directly but we can track EUR/USD
      const rates = {
        EUR: d.rates.EUR,   // EUR/USD = 1/d.rates.EUR
        GBP: d.rates.GBP,
        JPY: d.rates.JPY,
        INR: d.rates.INR,
        CNY: d.rates.CNY,
        AUD: d.rates.AUD,
        CAD: d.rates.CAD,
        // Convert to standard quote format
        EURUSD: d.rates.EUR ? 1/d.rates.EUR : null,
        GBPUSD: d.rates.GBP ? 1/d.rates.GBP : null,
        USDJPY: d.rates.JPY,
        USDINR: d.rates.INR,
        ts: Date.now(),
      };
      CACHE.set('fx_live', rates);
      return rates;
    }
  } catch(e) {}

  // open.er-api fallback
  try {
    const r = await fetchRaw('https://open.er-api.com/v6/latest/USD', 6000);
    const d = await r.json();
    if (d?.rates) {
      const rates = {
        EUR: d.rates.EUR, GBP: d.rates.GBP, JPY: d.rates.JPY,
        INR: d.rates.INR, CNY: d.rates.CNY, AUD: d.rates.AUD, CAD: d.rates.CAD,
        EURUSD: d.rates.EUR ? 1/d.rates.EUR : null,
        GBPUSD: d.rates.GBP ? 1/d.rates.GBP : null,
        USDJPY: d.rates.JPY, USDINR: d.rates.INR,
        ts: Date.now(),
      };
      CACHE.set('fx_live', rates);
      return rates;
    }
  } catch(e) {}

  return CACHE.get('fx_live', 6*60*60*1000) || {};
}

// ── NEWS ─────────────────────────────────────────────────────────────
// Headlines ride along in data.json (Yahoo Finance news, then RSS feeds,
// fetched server-side). No proxy needed.
let newsCallCount = 0;
async function fetchNews() {
  newsCallCount++;
  try {
    const payload = await loadDataFile();
    const articles = Array.isArray(payload?.news) ? payload.news : [];
    if (articles.length) { CACHE.set('news', articles); return articles; }
  } catch (e) { console.warn('news load failed:', e); }
  return CACHE.get('news') || [];
}

// ================================================================
// POPULATE QUANTITATIVE STATE
// ================================================================
function populateQS() {
  const p  = sym => GD[sym]?.price      ?? null;
  const pc = sym => GD[sym]?.changePct  ?? null;

  QS.spxPct   = pc('^GSPC'); QS.ndxPct   = pc('^NDX');
  QS.djiPct   = pc('^DJI');  QS.rutPct   = pc('^RUT');
  QS.yield3m  = p('^IRX');   QS.yield3mPct = pc('^IRX');
  QS.yield10y = p('^TNX');   QS.yield10yPct = pc('^TNX');
  QS.yield30y = p('^TYX');
  QS.dxyPrice = p('DX-Y.NYB'); QS.dxyPct  = pc('DX-Y.NYB');
  QS.goldPct  = pc('GC=F');    QS.copperPct = pc('HG=F');
  QS.oilPct   = pc('CL=F');    QS.brentPct  = pc('BZ=F');
  QS.nvdaPct  = pc('NVDA');    QS.tsmPct   = pc('TSM');
  QS.amdPct   = pc('AMD');     QS.msftPct  = pc('MSFT');
  QS.inrPrice = p('USDINR=X'); QS.inrPct   = pc('USDINR=X');
  QS.niftyPrice= p('^NSEI');   QS.niftyPct = pc('^NSEI');
  QS.bniftyPct = pc('^NSEBANK');

  // FX comes from the same Yahoo quotes as everything else; no second source
  // overrides a row, so the same row can never show a different rate.

  const btc = (CD.coins||[]).find(c=>c.id==='bitcoin');
  const eth = (CD.coins||[]).find(c=>c.id==='ethereum');
  QS.btcPct = btc?.price_change_percentage_24h ?? null;
  QS.ethPct = eth?.price_change_percentage_24h ?? null;
  QS.btcDom = CD.global?.market_cap_percentage?.btc ?? null;

  if (QS.yield10y && QS.yield3m) QS.curveSpread = QS.yield10y - QS.yield3m;

  // Push to rolling store
  ['^GSPC','^NDX','^TNX','DX-Y.NYB','GC=F','HG=F','CL=F','NVDA','TSM'].forEach(s=>{
    if (GD[s]) DS.push(s, GD[s].changePct);
  });
}

// ================================================================
// FEAR & GREED ENGINE
// Weighted composite — 0=Extreme Fear, 100=Extreme Greed
// Only runs when ≥4 of 6 core inputs have real data
// ================================================================
// ================================================================
// RENDER FUNCTIONS
// ================================================================

function renderClock() {
  const now = new Date();
  const el = $('headerTime');
  if (el) el.textContent = now.toUTCString().slice(17,25)+' UTC | '+now.toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata'})+' IST';
}

function detectSession() {
  const now = new Date();
  const utc = now.getUTCHours()*60 + now.getUTCMinutes();
  const day = now.getUTCDay();
  const wk  = day===0||day===6;
  const el  = $('sessionPill');
  if (!el) return;
  if (wk)                          { el.textContent='WEEKEND';          el.className='session-pill'; }
  else if (utc>=810&&utc<1200)     { el.textContent='🟢 US OPEN';       el.className='session-pill open'; }
  else if (utc>=630&&utc<810)      { el.textContent='🟡 US PRE-MKT';    el.className='session-pill'; }
  else if (utc>=420&&utc<930)      { el.textContent='🟡 EU OPEN';       el.className='session-pill open'; }
  else if (utc<420||utc>=1380)     { el.textContent='🔵 ASIA OPEN';     el.className='session-pill open'; }
  else                             { el.textContent='CLOSED';           el.className='session-pill'; }
}

function renderTicker() {
  const pairs = [
    ['tk-spx',  '^GSPC',      ''],
    ['tk-ndx',  '^NDX',       ''],
    ['tk-nifty','^NSEI',      ''],
    ['tk-gold', 'GC=F',       '$'],
    ['tk-oil',  'CL=F',       '$'],
    ['tk-dxy',  'DX-Y.NYB',   ''],
    ['tk-yield','^TNX',       '',  '%'],
    ['tk-nvda', 'NVDA',       '$'],
    ['tk-dax',  '^GDAXI',     ''],
    ['tk-nk',   '^N225',      ''],
    ['tk-hsi',  '^HSI',       ''],
  ];
  pairs.forEach(([id, sym, pre, suf]) => {
    const d = GD[sym]; if (!d) return;
    const pct = d.changePct||0;
    const col = pct>0?'var(--green)':pct<0?'var(--red)':'var(--txt-2)';
    const bp = sym === '^TNX' ? (d.price - d.prev) * 100 : null;
    const chgTxt = bp == null ? fmtPct(pct) : (bp>=0?'+':'') + bp.toFixed(1) + 'bp';
    const txt = (pre||'') + fmt(d.price,2) + (suf||'') + ' (' + chgTxt + ')';
    [`${id}`,`${id}2`].forEach(i=>{
      const el = $(i); if(el){ el.textContent=txt; el.style.color=col; }
    });
  });
  // BTC from CoinGecko
  const btc = (CD.coins||[]).find(c=>c.id==='bitcoin');
  if (btc) {
    const col = (btc.price_change_percentage_24h||0)>0?'var(--green)':'var(--red)';
    const txt = '$'+fmt(btc.current_price,0)+' ('+fmtPct(btc.price_change_percentage_24h)+')';
    ['tk-btc','tk-btc2'].forEach(i=>{const el=$(i);if(el){el.textContent=txt;el.style.color=col;}});
  }
}

function renderSignalBar() {
  const pairs = [
    ['sig-spx','sig-spx-ch','sig-spx-meta', '^GSPC', 'US Equities'],
    ['sig-ndx','sig-ndx-ch','sig-ndx-meta', '^NDX',  'Tech Index'],
  ];
  pairs.forEach(([idV,idC,idM,sym,meta])=>{
    const d=GD[sym]; if(!d) return;
    const el=$(idV); if(el) el.textContent=fmt(d.price);
    const ch=$(idC); if(ch){ ch.textContent=fmtPct(d.changePct); ch.className='sig-chg '+clr(d.changePct); }
    const m=$(idM); if(m) m.textContent=meta;
    const card=document.querySelector(`[data-sig="${sym}"]`);
    if(card) card.className='sig-card s-'+(d.changePct>0?'up':d.changePct<0?'down':'flat');
  });
  // Yield
  const tnx=GD['^TNX'];
  if(tnx){
    $('sig-yield').textContent=tnx.price?tnx.price.toFixed(3)+'%':'—';
    // basis points of the yield itself, same as the ticker and the yield table
    const bp=(tnx.price-tnx.prev)*100;
    const c=$('sig-yield-ch');
    if(c){ c.textContent=(bp>=0?'+':'')+bp.toFixed(1)+'bp'; c.className='sig-chg '+clr(bp); }
  }
  // DXY
  const dxy=GD['DX-Y.NYB'];
  if(dxy){ $('sig-dxy').textContent=fmt(dxy.price,2); const c=$('sig-dxy-ch'); if(c){c.textContent=fmtPct(dxy.changePct);c.className='sig-chg '+clr(dxy.changePct);}}
  // BTC
  const btc=(CD.coins||[]).find(c=>c.id==='bitcoin');
  if(btc){ $('sig-btc').textContent='$'+fmt(btc.current_price,0); const c=$('sig-btc-ch'); if(c){c.textContent=fmtPct(btc.price_change_percentage_24h);c.className='sig-chg '+clr(btc.price_change_percentage_24h);}}
}

function renderHeatmap() {
  const syms = [...SYM.us.slice(0,2),...SYM.eu.slice(0,2),...SYM.asia.slice(0,2),'^NSEI','NVDA','GC=F','CL=F','HG=F'];
  const col = pct => pct>=2?'#006644':pct>=1?'#00875a':pct>=.3?'#2d5e44':pct>0?'#2d4d3a':pct<=-2?'#7a1a2e':pct<=-1?'#b91c2e':pct<=-.3?'#5e2030':'#3d2030';
  const el=$('heatmapGrid'); if(!el) return;
  el.innerHTML = syms.map(sym=>{
    const d=GD[sym]; const pct=d?.changePct||0;
    const tick=sym.replace(/\^|=X|=F|\.NS|\.T|\.TW|\.KS|\.HK/g,'').slice(0,6);
    return `<div class="hm-cell" style="background:${col(pct)}" title="${NAMES[sym]||sym}: ${fmtPct(pct)}"><div class="hm-name">${tick}</div><div class="hm-pct">${fmtPct(pct)}</div></div>`;
  }).join('');
}

function renderMarketRow(sym) {
  const d   = GD[sym];
  const pct = d?.changePct || 0;
  const bar = Math.min(100, Math.abs(pct) * 20);

  // Show when data was last traded
  let timeLabel = '';
  if (d?.lastTradeTs) {
    const diff = (Date.now() - d.lastTradeTs) / 60000; // minutes ago
    if (diff < 2)        timeLabel = 'live';
    else if (diff < 60)  timeLabel = Math.round(diff) + 'm ago';
    else if (diff < 1440)timeLabel = Math.round(diff/60) + 'h ago';
    else                 timeLabel = Math.round(diff/1440) + 'd ago';
  }

  const closeDate = d?.stale && d?.lastTradeTs
    ? new Date(d.lastTradeTs).toLocaleDateString('en-GB',{day:'2-digit',month:'short'}).toUpperCase() + ' CLOSE'
    : null;
  const staleTag = closeDate
    ? `<span style="font-size:9px;color:var(--gold);margin-left:4px">${closeDate}</span>`
    : (timeLabel ? `<span style="font-size:9px;color:var(--txt-3);margin-left:4px">${timeLabel}</span>` : '');

  return `<div class="mkt-row" title="${NAMES[sym]||sym}: ${d?fmt(d.price,2):'N/A'} (${fmtPct(pct)})">
    <div>
      <div class="mkt-name">${NAMES[sym]||sym}${staleTag}</div>
      <div class="mkt-tick">${sym}</div>
    </div>
    <div class="mkt-price ${clr(pct)}">${d ? fmt(d.price, 2) : '—'}</div>
    <div class="mkt-chg ${clr(pct)}">${fmtPct(pct)}</div>
    <div class="mkt-bar"><div class="mkt-bar-fill ${fillClr(pct)}" style="width:${bar}%"></div></div>
  </div>`;
}

function renderMarketsAll() {
  const regions = [
    {id:'us-markets',    syms:SYM.us,    statusId:'us-status'},
    {id:'eu-markets',    syms:SYM.eu,    statusId:'eu-status'},
    {id:'asia-markets',  syms:SYM.asia,  statusId:'asia-status'},
    {id:'india-markets', syms:SYM.india, statusId:'india-status'},
  ];
  const now=new Date(), utc=now.getUTCHours()*60+now.getUTCMinutes(), day=now.getUTCDay(), wk=day===0||day===6;
  const isOpen = {
    'us-status':   !wk&&utc>=810&&utc<1200,
    'eu-status':   !wk&&utc>=420&&utc<930,
    'asia-status': !wk&&(utc<420||utc>=1380),
    'india-status':!wk&&utc>=330&&utc<600,
  };
  regions.forEach(r=>{
    const el=$(r.id); if(el) el.innerHTML=r.syms.map(renderMarketRow).join('');
    const st=$(r.statusId); if(st){
      if(wk){st.textContent='WEEKEND';st.className='mkt-status s-closed';}
      else if(isOpen[r.statusId]){st.textContent='OPEN';st.className='mkt-status s-open';}
      else{st.textContent='CLOSED';st.className='mkt-status s-closed';}
    }
  });
}

function renderAITracker() {
  const panels=[
    {id:'ai-us',  syms:SYM.ai_us, hdr:'🇺🇸 US Megacaps'},
    {id:'ai-tw',  syms:SYM.ai_tw, hdr:'🇹🇼 TW / KR'},
    {id:'ai-rest',syms:SYM.ai_jp, hdr:'🇯🇵 JP / CN'},
  ];
  panels.forEach(p=>{
    const hdrEl=document.querySelector(`[data-ai-hdr="${p.id}"]`);
    if(hdrEl) hdrEl.textContent=p.hdr;
    const rows=p.syms.map(sym=>{
      const d=GD[sym]; const pct=d?.changePct||0;
      const badge=pct>=2?'<span class="badge b-lead">LEAD</span>':pct<=-2?'<span class="badge b-lag">LAG</span>':Math.abs(pct)>=3?'<span class="badge b-odd">ODD</span>':'';
      const tick=sym.replace(/\.NS|\.T|\.TW|\.KS|\.HK/g,'');
      return {pct, html:`<div class="ai-row"><span class="ai-ticker">${tick}</span><span class="ai-name">${NAMES[sym]||sym}</span>${badge}<span class="ai-price">${d?fmt(d.price,2):'—'}</span><span class="ai-chg ${clr(pct)}">${fmtPct(pct)}</span></div>`};
    }).sort((a,b)=>b.pct-a.pct);
    const el=$(p.id); if(el) el.innerHTML=rows.map(r=>r.html).join('');
  });
}

function renderCommodities() {
  const comms=[
    {sym:'GC=F', name:'Gold',        icon:'🥇', unit:'/oz'},
    {sym:'SI=F', name:'Silver',      icon:'⚪', unit:'/oz'},
    {sym:'HG=F', name:'Copper',      icon:'🟤', unit:'/lb'},
    {sym:'CL=F', name:'WTI Crude',   icon:'🛢️', unit:'/bbl'},
    {sym:'BZ=F', name:'Brent Crude', icon:'⛽', unit:'/bbl'},
    {sym:'NG=F', name:'Natural Gas', icon:'🔥', unit:'/MMBtu'},
  ];
  const el=$('commodityGrid'); if(!el) return;
  el.innerHTML=comms.map(c=>{
    const d=GD[c.sym]; const pct=d?.changePct||0;
    const dayTxt = d ? (d.change>=0?'+':'') + fmt(d.change,2) + ' on the day' : '';
    return `<div class="comm-card"><div class="comm-icon">${c.icon}</div><div class="comm-name">${c.name}</div><div class="comm-price">${d?fmt(d.price,2):'—'}</div><div class="comm-chg ${clr(pct)}">${fmtPct(pct)} <span style="font-size:10px;color:var(--txt-3);font-weight:400;">${c.unit}</span></div><div class="comm-sig">${dayTxt}</div></div>`;
  }).join('');
}

function renderYields() {
  const ys=[
    {sym:'^IRX',label:'3-Month T-Bill', sub:'13-week bill'},
    {sym:'^FVX',label:'5-Year Note',    sub:'Medium-term'},
    {sym:'^TNX',label:'10-Year Note',   sub:'Benchmark rate'},
    {sym:'^TYX',label:'30-Year Bond',   sub:'Long-term'},
  ];
  const el=$('yieldsTable'); if(!el) return;
  el.innerHTML=ys.map(y=>{
    const d=GD[y.sym];
    // Yield changes are shown in basis points of the yield itself, not the
    // percent change of the yield, which would read as a far bigger move.
    const bp = d ? (d.price - d.prev) * 100 : null;
    const gauge=Math.min(100,(d?.price||0)/8*100);
    const bpTxt = bp==null ? '—' : (bp>=0?'+':'') + bp.toFixed(1) + 'bp';
    return `<div class="rate-row"><div><div class="rate-name">${y.label}</div><div class="rate-sub">${y.sub}</div></div><div class="rate-bar"><div class="rate-bar-fill" style="width:${gauge}%"></div></div><div class="rate-val">${d?d.price.toFixed(3)+'%':'—'}</div><div class="rate-chg ${clr(bp)}">${bpTxt}</div></div>`;
  }).join('');

  // Yield curve chart
  const vals=['^IRX','^FVX','^TNX','^TYX'].map(s=>GD[s]?.price??null);
  drawYieldCurve(['3M','5Y','10Y','30Y'],vals);

  // Curve spread annotation
  if(QS.curveSpread!=null){
    const el=$('curveSpreadLbl');
    if(el){ const bps=Math.round(QS.curveSpread*100); el.textContent=`10Y–3M Spread: ${bps>0?'+':''}${bps}bps ${bps<0?'⚠ INVERTED':'✓'}`; el.style.color=bps<0?'var(--red)':bps>100?'var(--green)':'var(--gold)'; }
  }
}

function renderFX() {
  const pairs=[
    {sym:'EURUSD=X', label:'EUR/USD',   sub:'Euro',         fxKey:'EURUSD'},
    {sym:'GBPUSD=X', label:'GBP/USD',   sub:'Cable',        fxKey:'GBPUSD'},
    {sym:'USDJPY=X', label:'USD/JPY',   sub:'Yen',          fxKey:'USDJPY'},
    {sym:'DX-Y.NYB', label:'DXY Index', sub:'Dollar Index',  fxKey:null   },
    {sym:'USDINR=X', label:'USD/INR',   sub:'Rupee',        fxKey:'USDINR'},
  ];
  const el=$('fxTable'); if(!el) return;
  el.innerHTML=pairs.map(f=>{
    const yahooD=GD[f.sym];
    // One source only: the Yahoo quote in data.json, the same feed as every
    // other price on the page. No second rate can override a row.
    const price = yahooD?.price;
    const pct   = yahooD?.changePct || 0;
    const closeTag = yahooD?.stale && yahooD?.lastTradeTs
      ? new Date(yahooD.lastTradeTs).toLocaleDateString('en-GB',{day:'2-digit',month:'short'}).toUpperCase() + ' CLOSE'
      : null;
    const liveTag = closeTag
      ? ` <span style="font-size:9px;color:var(--gold)">${closeTag}</span>`
      : '';
    const gauge=Math.min(100,Math.abs(pct)*30+30);
    return `<div class="rate-row">
      <div><div class="rate-name">${f.label}${liveTag}</div><div class="rate-sub">${f.sub}</div></div>
      <div class="rate-bar"><div class="rate-bar-fill" style="width:${gauge}%"></div></div>
      <div class="rate-val">${price?fmt(price,4):'—'}</div>
      <div class="rate-chg ${clr(pct)}">${fmtPct(pct)}</div>
    </div>`;
  }).join('');
}

function renderCrypto() {
  const btc=(CD.coins||[]).find(c=>c.id==='bitcoin');
  const eth=(CD.coins||[]).find(c=>c.id==='ethereum');
  const sol=(CD.coins||[]).find(c=>c.id==='solana');
  const g=CD.global;

  const set=(pid,cid,vid,coin)=>{
    if(!coin) return;
    const p=$(pid); if(p) p.textContent='$'+fmt(coin.current_price,2);
    const c=$(cid); if(c){c.textContent=fmtPct(coin.price_change_percentage_24h);c.className='c-chg '+clr(coin.price_change_percentage_24h);}
    const v=$(vid); if(v) v.textContent = coin.total_volume ? 'Vol: $'+(coin.total_volume/1e9).toFixed(2)+'B' : '';
  };
  set('btc-price','btc-chg','btc-vol',btc);
  set('eth-price','eth-chg','eth-vol',eth);
  set('sol-price','sol-chg','sol-vol',sol);

  const dom=g?.market_cap_percentage?.btc;
  const domEl=$('btc-dom'), sig=$('dom-signal');
  if(dom){
    if(domEl) domEl.textContent=dom.toFixed(1)+'%';
    if(sig){ sig.textContent=dom>65?'BTC dominance very high — defensive crypto':dom>55?'Balanced':'Altcoin season — max risk appetite'; sig.className='c-chg '+(dom>55?'flat':'up'); }
  } else {
    if(domEl) domEl.textContent='n/a';
    if(sig){ sig.textContent='Dominance feed unavailable'; sig.className='c-chg flat'; }
  }
  const mc=g?.total_market_cap?.usd;
  const el=$('total-mcap'); if(el&&mc) el.textContent='MCap: $'+(mc/1e12).toFixed(2)+'T';
}

function renderSentiment() {
  const el = $('gaugeScore'), lab = $('gaugeLabel'), needle = $('gaugeNeedle');
  const comps = $('gaugeComps');
  const note = $('sentimentNote');
  if (!SENT || SENT.composite == null) {
    if (el) { el.textContent = '—'; el.style.color = 'var(--txt-3)'; }
    if (lab) { lab.textContent = SENT && SENT.coverage ? 'ONLY ' + SENT.coverage + '/4 INPUTS' : 'NO DATA'; lab.style.color = 'var(--txt-3)'; }
    if (comps) comps.innerHTML = '';
    if (note) note.textContent = 'Sentiment needs at least three of its four inputs.';
    return;
  }
  if (el) { el.textContent = SENT.composite; el.style.color = SENT.color || 'var(--txt-1)'; }
  if (lab) {
    const d = SENT.as_of ? new Date(SENT.as_of + 'T00:00:00').toLocaleDateString('en-GB',{day:'2-digit',month:'short'}).toUpperCase() : '';
    lab.textContent = SENT.label.toUpperCase() + (d ? ' · ' + d + ' CLOSE' : '');
    lab.style.color = SENT.color || 'var(--txt-1)';
  }
  if (needle) needle.style.left = Math.max(2, Math.min(98, SENT.composite)) + '%';
  if (note) {
    const asOf = SENT.as_of
      ? 'Scored on the ' + new Date(SENT.as_of + 'T00:00:00').toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'}) + ' close. '
      : '';
    note.textContent = asOf + (SENT.method || '');
  }

  if (comps) {
    comps.innerHTML = SENT.components.map(c => {
      const col = c.score > 55 ? 'var(--green)' : c.score < 45 ? 'var(--red)' : 'var(--gold)';
      return `<div class="gauge-comp">
        <div class="gc-name">${c.label}</div>
        <div class="gc-val" style="color:${col}">${c.score}</div>
        <div class="gc-bar"><div class="gc-fill" style="width:${c.score}%;background:${col}"></div></div>
        <div class="gc-detail">${c.detail}</div>
      </div>`;
    }).join('');
  }
}

function renderTilt() {
  const el = $('regimeItems'), c = $('regimeConf'), f = $('confFill');
  if (!TILT || !TILT.factors || !TILT.factors.length) {
    if (el) el.innerHTML = '';
    if (c) c.textContent = 'No tilt data';
    if (f) f.style.width = '0%';
    return;
  }
  const CLS = { growth:'active-growth', inflation:'active-inflation', liquidity:'active-liquidity', stress:'active-stress' };
  if (el) {
    el.innerHTML = TILT.factors.map(x => {
      const active = x.key === TILT.leading;
      return `<div class="regime-item ${active ? CLS[x.key] : ''}" title="${x.label}: percentile ${x.pct} of its own two-year range">${x.label}${active ? ` <span style="font-size:9px;opacity:.7">${x.pct}</span>` : ''}</div>`;
    }).join('');
  }
  const ord = n => n + (n%10===1&&n%100!==11?'st':n%10===2&&n%100!==12?'nd':n%10===3&&n%100!==13?'rd':'th');
  if (c) c.textContent = `Leading tilt: ${TILT.leading_label} (${ord(TILT.leading_pct)} percentile)`;
  if (f) f.style.width = TILT.leading_pct + '%';
}

function renderSummary(got) {
  const el=$('summaryText');
  if(!el) return;
  if(!got){
    el.innerHTML=`<strong>MacroPulse</strong> — <strong style="color:var(--red)">Data file not loaded.</strong> It is rebuilt a few times a day, so the newest file may be older than you expect. Auto-retrying every 45s; if this persists, hard-refresh (Ctrl+Shift+R). Curated by <strong>Yuvraj Sureka</strong>.`;
    return;
  }
  const q=got>30?'Full':got>15?'Partial':'Limited';
  const fg = (SENT && SENT.composite!=null)
    ? `Fear &amp; Greed: <strong style="color:${SENT.color}">${SENT.label} (${SENT.composite}/100)</strong> from ${SENT.coverage} inputs.`
    : `Fear &amp; Greed: <strong>not enough inputs</strong>.`;
  el.innerHTML=`<strong>MacroPulse</strong> — ${q} data (${got} instruments). ${fg} Curated by <strong>Yuvraj Sureka</strong>.`;
}

function renderNews(articles) {
  const CATS=[
    {cat:'nc-fed',   label:'CENTRAL BANK',keys:['fed','fomc','powell','rate cut','rate hike','federal reserve','ecb','rbi','boe','boj','central bank','monetary policy','interest rate','hawkish','dovish']},
    {cat:'nc-ai',    label:'AI / TECH',   keys:['nvidia','ai','artificial intelligence','semiconductor','chip','tsmc','openai','amd','microsoft','google','meta','apple','amazon','tech']},
    {cat:'nc-macro', label:'MACRO',       keys:['cpi','inflation','gdp','jobs','nfp','pmi','ism','recession','retail sales','ppi','unemployment','economy','growth']},
    {cat:'nc-geo',   label:'GEO',         keys:['china','russia','ukraine','war','sanction','tariff','trade','nato','iran','opec','geopolit','conflict']},
    {cat:'nc-energy',label:'ENERGY',      keys:['oil','crude','brent','wti','opec','natural gas','energy','petroleum','barrel']},
  ];
  const classify = t => { const tl=t.toLowerCase(); for(const c of CATS) if(c.keys.some(k=>tl.includes(k))) return c; return {cat:'nc-macro',label:'MARKETS'}; };
  const sentiment= t => { const tl=t.toLowerCase(); const b=['surge','rally','rise','gain','beat','strong','record','cut rate','soar','jump','boost'].filter(w=>tl.includes(w)).length; const r=['fall','drop','crash','decline','miss','weak','recession','war','tighten','slump','plunge'].filter(w=>tl.includes(w)).length; return b>r?'bullish':r>b?'bearish':'neutral'; };
  const MAX_AGE_MIN = 360;  // 6 hours: older stories are not shown at all
  const ago = d => {
    const diff = (Date.now()-new Date(d).getTime())/60000;
    if (isNaN(diff)||diff<0) return 'just now';
    return diff<60?Math.round(diff)+'m ago':diff<1440?Math.round(diff/60)+'h ago':Math.round(diff/1440)+'d ago';
  };
  const clock = d => {
    const dt = new Date(d);
    return isNaN(dt) ? '' : dt.toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit'});
  };
  articles = (articles||[]).filter(a=>{
    const age = (Date.now()-new Date(a.pubDate).getTime())/60000;
    return !isNaN(age) && age <= MAX_AGE_MIN;
  });

  const el=$('newsGrid'); if(!el) return;
  if(!articles||!articles.length){
    el.innerHTML=`<div class="news-item" style="grid-column:1/-1;text-align:center;padding:24px;color:var(--txt-3);font-family:var(--f-mono);font-size:11px;">News unavailable — all sources failed. Will retry on next refresh.</div>`;
    const ts=$('newsTimestamp'); if(ts) ts.textContent='No headline under 6 hours old — next data update will retry';
    return;
  }
  el.innerHTML=articles.slice(0,6).map(a=>{
    const cat=classify(a.title);
    const imp=sentiment(a.title);
    const desc=(a.description||'').replace(/\n/g,' ').trim().slice(0,130);
    const link=a.link&&a.link!=='#'?`href="${a.link}" target="_blank" rel="noopener"`:'';
    return `<div class="news-item" style="cursor:${link?'pointer':'default'}" ${link?`onclick="window.open('${a.link}','_blank')"`:''}><div class="news-hdr"><span class="news-cat ${cat.cat}">${cat.label}</span><span class="news-time" title="${a.pubDate}">${clock(a.pubDate)} · ${ago(a.pubDate)}</span></div><div class="news-hl">${a.title}</div><div class="news-imp ${imp}">→ ${desc||'Click to read full article.'}${desc.length>=130?'...':''}</div><div class="news-src">${a.source}</div></div>`;
  }).join('');
  const ts=$('newsTimestamp');
  if(ts) ts.textContent = 'Headlines within 6h · file updated ' + (DATA_TS ? new Date(DATA_TS).toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit'}) : '—');
}

function renderIndiaPanel() {
  const nifty =GD['^NSEI'];
  const bnifty=GD['^NSEBANK'];
  const inr   =GD['USDINR=X'];
  const rel   =GD['RELIANCE.NS'];
  const tcs   =GD['TCS.NS'];

  const set=(vid,sub,d,inv=false)=>{
    const v=$(vid); const s=$(sub);
    if(!d){if(v)v.textContent='N/A';return;}
    const p=d.changePct||0;
    if(v){v.textContent=fmt(d.price,2);v.style.color=(inv?-p:p)>0?'var(--green)':'var(--red)';}
    if(s){s.textContent=fmtPct(p)+' today';s.className='ind-sub '+clr(inv?-p:p);}
  };
  set('ind-nifty', 'ind-nifty-sub',  nifty);
  set('ind-bnifty','ind-bnifty-sub', bnifty);
  set('ind-inr',   'ind-inr-sub',    inr,   true); // invert: rising USD/INR = INR weak
  set('ind-rel',   'ind-rel-sub',    rel);
  set('ind-tcs',   'ind-tcs-sub',    tcs);

  // Plain facts, no causal claims
  const sig=$('indiaSignalText'); if(!sig) return;
  const parts=[];
  if(nifty)  parts.push(`Nifty ${fmtPct(nifty.changePct)}`);
  if(bnifty) parts.push(`Bank Nifty ${fmtPct(bnifty.changePct)}`);
  if(bnifty&&nifty){
    const sp=(bnifty.changePct||0)-(nifty.changePct||0);
    parts.push(`spread ${(sp>=0?'+':'')+sp.toFixed(2)}pp`);
  }
  if(inr)    parts.push(`USD/INR ${fmt(inr.price,2)} (${fmtPct(inr.changePct)})`);
  if(rel)    parts.push(`Reliance ${fmtPct(rel.changePct)}`);
  if(tcs)    parts.push(`TCS ${fmtPct(tcs.changePct)}`);
  sig.textContent = parts.length ? parts.join(' · ') : 'No India data.';
}

function renderCrossAssetSignals() {
  const inputs=[QS.spxPct,QS.yield10yPct,QS.dxyPct];
  const bp10 = QS.yield10yPct!=null && GD['^TNX'] ? (GD['^TNX'].price-GD['^TNX'].prev)*100 : null;
  const y10 = bp10==null ? '—' : (bp10>=0?'+':'')+bp10.toFixed(1)+'bp';
  const el=$('signalsGrid'); if(!el) return;
  if(inputs.filter(v=>v!=null).length<2){
    el.innerHTML=`<div class="signal-card"><div class="sig-icon">📡</div><div class="sig-content"><span class="sig-type type-watch">NO DATA</span><div class="sig-heading">Signal engine requires live data</div><div class="sig-desc">Host on GitHub Pages or Netlify to enable live cross-asset signals.</div></div></div>`;
    return;
  }
  const sigs=[];
  const fmtV=v=>v!=null?fmtPct(v):'—';

  // Equity vs Yield
  if(QS.spxPct!=null&&QS.yield10yPct!=null){
    const se=QS.spxPct>.3,ed=QS.spxPct<-.3,yu=QS.yield10yPct>.05,yd=QS.yield10yPct<-.05;
    if(se&&yd) sigs.push({icon:'💧',type:'type-bullish',label:'EQUITIES UP, YIELDS DOWN',h:`S&P 500 ${fmtV(QS.spxPct)} · US 10Y ${y10}`,d:`Equities up while the 10-year yield falls. ${QS.curveSpread!=null?`10Y–3M spread: ${Math.round(QS.curveSpread*100)}bp.`:''} Consistent with easier financial conditions rather than stronger growth.`});
    else if(se&&yu) sigs.push({icon:'⚡',type:'type-watch',label:'EQUITIES UP, YIELDS UP',h:`S&P 500 ${fmtV(QS.spxPct)} · US 10Y ${y10}`,d:'Equities and yields rising together. Consistent with stronger nominal growth expectations.'});
    else if(ed&&yu) sigs.push({icon:'🔴',type:'type-bearish',label:'EQUITIES DOWN, YIELDS UP',h:`S&P 500 ${fmtV(QS.spxPct)} · US 10Y ${y10}`,d:'Equities falling while yields rise: the combination that pressures equity multiples and bond duration at the same time.'});
    else if(ed&&yd) sigs.push({icon:'🛡️',type:'type-caution',label:'EQUITIES DOWN, YIELDS DOWN',h:`S&P 500 ${fmtV(QS.spxPct)} · US 10Y ${y10}`,d:'Equities falling while yields fall: Treasuries are acting as the hedge in this move.'});
  }

  // Yield curve
  if(QS.curveSpread!=null){
    const bps=Math.round(QS.curveSpread*100);
    if(QS.curveSpread<-.25) sigs.push({icon:'⚠️',type:'type-bearish',label:'CURVE INVERTED',h:`10Y–3M: ${bps}bp (inverted)`,d:'The 10Y–3M spread is negative. Inversions have preceded US recessions historically (Estrella–Mishkin); it is a warning, not a timing signal.'});
    else if(QS.curveSpread>1.5) sigs.push({icon:'📈',type:'type-bullish',label:'STEEP CURVE',h:`10Y–3M: +${bps}bp`,d:'A steep positive 10Y–3M spread. Historically this shape accompanies early-cycle expansion and wider bank margins.'});
  }

  // Dollar liquidity
  if(QS.dxyPct!=null){
    if(QS.dxyPct>.3&&QS.spxPct!=null&&QS.spxPct<0) sigs.push({icon:'💵',type:'type-bearish',label:'USD TIGHTENING',h:`DXY ${fmtV(QS.dxyPct)} — Dollar Stress`,d:'Dollar up with equities down. Consistent with tighter global financial conditions, which typically pressures emerging-market currencies.'});
    else if(QS.dxyPct<-.3&&QS.spxPct!=null&&QS.spxPct>.3) sigs.push({icon:'🌊',type:'type-bullish',label:'DOLLAR EASING',h:`DXY ${fmtV(QS.dxyPct)} — Liquidity Released`,d:'Dollar down with equities up. Consistent with easier global financial conditions.'});
  }

  // Commodities
  if(QS.oilPct!=null&&QS.copperPct!=null){
    if(QS.oilPct>1&&QS.copperPct>1) sigs.push({icon:'🏭',type:'type-watch',label:'COMMODITY SURGE',h:`Oil ${fmtV(QS.oilPct)} + Copper ${fmtV(QS.copperPct)}`,d:'Energy and copper rising together. Consistent with stronger industrial demand rather than a single-commodity supply story.'});
    else if(QS.oilPct>1.5&&QS.copperPct<-.5) sigs.push({icon:'🛢️',type:'type-bearish',label:'SUPPLY SHOCK OIL',h:`Oil ${fmtV(QS.oilPct)} surging, Copper ${fmtV(QS.copperPct)}`,d:'Oil up while copper falls: the pattern of a supply-driven oil move rather than a demand-led one.'});
  }

  // AI semis
  if(QS.nvdaPct!=null&&QS.tsmPct!=null){
    const avg=(QS.nvdaPct+QS.tsmPct+(QS.amdPct||0))/3;
    if(avg>1.5) sigs.push({icon:'🧠',type:'type-bullish',label:'SEMIS UP',h:`NVDA ${fmtV(QS.nvdaPct)} · TSM ${fmtV(QS.tsmPct)} · AMD ${fmtV(QS.amdPct)}`,d:'Semiconductors up across the US and Taiwan listings on the same day.'});
    else if(avg<-1.5) sigs.push({icon:'🧠',type:'type-bearish',label:'SEMIS DOWN',h:`NVDA ${fmtV(QS.nvdaPct)} · TSM ${fmtV(QS.tsmPct)} · AMD ${fmtV(QS.amdPct)}`,d:'Semiconductors down across the US and Taiwan listings on the same day.'});
  }

  if(!sigs.length){
    el.innerHTML=`<div class="signal-card"><div class="sig-icon">🔎</div><div class="sig-content"><span class="sig-type type-watch">MONITORING</span><div class="sig-heading">No significant cross-asset divergences detected</div><div class="sig-desc">No cross-asset pattern crossed its threshold today.</div></div></div>`;
    return;
  }
  el.innerHTML=sigs.map(s=>`<div class="signal-card"><div class="sig-icon">${s.icon}</div><div class="sig-content"><span class="sig-type ${s.type}">${s.label}</span><div class="sig-heading">${s.h}</div><div class="sig-desc">${s.d}</div></div></div>`).join('');
}

// ── YIELD CURVE CHART ────────────────────────────────────────────────
let yChart=null;
function drawYieldCurve(labels,vals){
  const ctx=$('yieldCurveChart'); if(!ctx) return;
  const valid=vals.map(v=>v??null);
  const normal=valid[3]&&valid[0]&&valid[3]>valid[0];
  const color=normal?'#00e5a0':'#ff4d6a';
  if(yChart){
    yChart.data.datasets[0].data=valid;
    yChart.data.datasets[0].borderColor=color;
    yChart.data.datasets[0].backgroundColor=color+'22';
    yChart.update('none');
  } else {
    yChart=new Chart(ctx,{
      type:'line',
      data:{
        labels,
        datasets:[{
          label:'Yield Curve',
          data:valid,
          borderColor:color,
          backgroundColor:color+'22',
          borderWidth:2,
          pointRadius:4,
          pointBackgroundColor:color,
          fill:true,
          tension:.3
        }]
      },
      options:{
        responsive:true,
        maintainAspectRatio:false,
        animation:{duration:300},
        plugins:{legend:{display:false},tooltip:{mode:'index',intersect:false}},
        scales:{
          x:{grid:{color:'rgba(255,255,255,.04)'},ticks:{color:'#555568',font:{family:'Space Mono',size:10}}},
          y:{grid:{color:'rgba(255,255,255,.04)'},ticks:{color:'#555568',font:{family:'Space Mono',size:10},callback:v=>v?.toFixed(2)+'%'}}
        }
      }
    });
  }
}

// ── FRESHNESS TICKER ─────────────────────────────────────────────────
// The age is recomputed every 30s so it never sits on a stale "2h ago".
function startFreshnessTicker(){
  setInterval(renderDataStatus, 30000);
}

// ================================================================
// MAIN REFRESH CYCLE
// ================================================================
async function refreshAll(force=false){
  const btn=$('refreshBtn'); if(btn) btn.classList.add('loading');
  const sumEl=$('summaryText');
  if(sumEl) sumEl.innerHTML='<strong>MacroPulse</strong> — Loading market data…';

  try {
    // All fetches run in parallel where possible
    const [yahooData, cryptoData, fxData] = await Promise.all([
      fetchAllYahoo(force),
      fetchCrypto(),
      fetchFX(),
    ]);

    GD = yahooData;
    CD = cryptoData;
    FX = fxData;

    const got=Object.keys(GD).length;

    // Quant engine
    populateQS();
    const payload = DATA_FILE.payload || {};
    SENT = payload.sentiment || null;
    TILT = payload.tilt || null;

    // Render everything
    renderSignalBar();
    renderTicker();
    renderHeatmap();
    renderMarketsAll();
    renderAITracker();
    renderCommodities();
    renderYields();
    renderFX();
    renderCrypto();
    renderSentiment();
    renderTilt();
    renderCrossAssetSignals();
    renderIndiaPanel();
    renderSummary(got);

    // Flash
    document.querySelectorAll('.sig-card').forEach(el=>{el.classList.remove('flash');void el.offsetWidth;el.classList.add('flash');});

    // Status
    const stale = Object.values(GD).filter(d=>d?.stale).length;
    const fresh  = got - stale;
    const dot    = fresh > 30 ? '🟢' : fresh > 0 ? '🟡' : '⚪';
    const when   = DATA_TS
      ? fmtIST(new Date(DATA_TS))
      : 'unknown';
    const closed = fresh === 0 && got > 0 ? ' · markets closed, last close' : '';
    $('lastRefresh').textContent = `${dot} ${got} instruments${closed} · data as of ${when}`;

    renderDataStatus();

    // Background: news always fetches fresh (non-blocking)
    fetchNews().then(renderNews).catch(()=>renderNews([]));

  } catch(e) {
    console.error('Refresh error:',e);
    renderSummary(Object.keys(GD).length);
    renderDataStatus();
  } finally {
    if(btn) btn.classList.remove('loading');
  }
}

// ── REFRESH BUTTON ───────────────────────────────────────────────────
// Pulls the newest published data.json and re-renders. It does not regenerate
// the data: that is the GitHub Action's job, and it runs when GitHub runs it.
async function pullLatest(){
  const btn=$('refreshBtn');
  if(!btn || btn.disabled) return;
  const lbl=$('refreshLabel');
  btn.disabled=true;
  btn.setAttribute('aria-busy','true');
  btn.classList.add('loading');
  if(lbl) lbl.textContent='Pulling…';
  LAST_FETCH_ERROR=null;
  renderDataStatus();

  try {
    await refreshAll(true);
    if(LAST_FETCH_ERROR) throw new Error(LAST_FETCH_ERROR);
    // Keep the timestamp honest straight away (refreshAll already re-rendered it)
    renderDataStatus();
  } catch(e) {
    LAST_FETCH_ERROR = "Couldn't fetch the latest published data. The page is still showing the last data it loaded.";
    console.warn('pullLatest failed:',e);
    renderDataStatus();
  } finally {
    btn.disabled=false;
    btn.removeAttribute('aria-busy');
    btn.classList.remove('loading');
    if(lbl) lbl.textContent='Pull latest data';
  }
}

// ================================================================
// INIT
// ================================================================
function init(){
  renderClock();
  setInterval(renderClock, 1000);
  setInterval(detectSession, 30000);
  detectSession();
  startFreshnessTicker();
  refreshAll();
  setInterval(refreshAll, CFG.REFRESH_MS);
}

document.addEventListener('DOMContentLoaded', init);
