// ================================================================
// MacroPulse — data builder
// Runs in GitHub Actions, writes data.json next to index.html.
//
// Why this exists: a browser cannot call Yahoo Finance directly (no CORS
// headers), and every free CORS proxy the old page relied on is dead or
// key-gated. GitHub Pages serves static files only, so the numbers are
// fetched here, server-side, and committed as data.json. The page then
// reads data.json from its own origin — no proxy, no API key.
// ================================================================

import { writeFileSync } from 'node:fs';
import { buildSentiment, buildTilt } from './sentiment.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SYMBOLS = [
  // US equities
  '^GSPC','^NDX','^DJI','^RUT',
  // Europe
  '^STOXX50E','^FTSE','^GDAXI',
  // Asia
  '^N225','^HSI','000001.SS','^KS11',
  // India
  '^NSEI','^NSEBANK','RELIANCE.NS','TCS.NS',
  // Yields
  '^IRX','^FVX','^TNX','^TYX',
  // FX
  'EURUSD=X','GBPUSD=X','USDJPY=X','DX-Y.NYB','USDINR=X',
  // Commodities
  'GC=F','SI=F','HG=F','CL=F','BZ=F','NG=F',
  // AI / semis
  'NVDA','MSFT','AMZN','GOOGL','META','AMD','AVGO',
  'TSM','2330.TW','005930.KS','000660.KS',
  '8035.T','6857.T','9984.T','BABA','TCEHY',
];

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': UA,
        'Accept': 'application/json,text/plain,*/*',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    clearTimeout(timer);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
}

function parseYahooChart(json) {
  const result = json?.chart?.result?.[0];
  const meta = result?.meta;
  if (!meta) return null;
  const price = meta.regularMarketPrice;
  const prev = meta.previousClose ?? meta.chartPreviousClose;
  if (!price || !prev) return null;
  return {
    price,
    prev,
    change: price - prev,
    changePct: ((price - prev) / prev) * 100,
    ts: meta.regularMarketTime ? meta.regularMarketTime * 1000 : null,
    currency: meta.currency || 'USD',
    exchange: meta.exchangeName || '',
  };
}

async function quote(sym) {
  const endpoints = [
    `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=5m&range=1d&includePrePost=true`,
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=5m&range=1d&includePrePost=true`,
    `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=5d`,
  ];
  for (const url of endpoints) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const text = await get(url);
        const parsed = parseYahooChart(JSON.parse(text));
        if (parsed) return parsed;
      } catch (e) {
        await sleep(400);
      }
    }
  }
  return null;
}

async function buildQuotes() {
  const quotes = {};
  const failed = [];
  for (let i = 0; i < SYMBOLS.length; i += 4) {
    const chunk = SYMBOLS.slice(i, i + 4);
    const settled = await Promise.allSettled(chunk.map(s => quote(s)));
    chunk.forEach((sym, idx) => {
      const res = settled[idx];
      if (res.status === 'fulfilled' && res.value) quotes[sym] = res.value;
      else failed.push(sym);
    });
    if (i + 4 < SYMBOLS.length) await sleep(250);
  }
  return { quotes, failed };
}

// ── News: Yahoo Finance search first, then plain RSS feeds ──────────
function stripTags(s = '') {
  return s.replace(/<[^>]+>/g, ' ')
          .replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
          .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&#34;/g, '"')
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
          .replace(/\s+/g, ' ').trim();
}

function parseRss(xml, source) {
  const items = [...xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)].slice(0, 8);
  const out = [];
  for (const m of items) {
    const block = m[0];
    const pick = tag => {
      const r = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
      if (!r) return '';
      return stripTags(r[1].replace(/^<!\[CDATA\[|\]\]>$/g, ''));
    };
    const title = pick('title');
    if (!title || title.length < 6) continue;
    out.push({
      title,
      description: pick('description').slice(0, 220),
      pubDate: pick('pubDate') || new Date().toISOString(),
      source,
      link: pick('link') || '#',
    });
  }
  return out;
}

async function buildNews() {
  // CNBC's feeds are the only ones found that carry same-day timestamps.
  // The Dow Jones feeds (WSJ Markets, MarketWatch) still resolve but have
  // not published since early 2025, so they are not used.
  const feeds = [
    ['https://www.cnbc.com/id/100003114/device/rss/rss.html', 'CNBC Markets'],
    ['https://www.cnbc.com/id/10000664/device/rss/rss.html', 'CNBC Business'],
    ['https://feeds.bbci.co.uk/news/business/rss.xml', 'BBC Business'],
  ];

  const items = [];
  await Promise.all(feeds.map(async ([url, name]) => {
    try {
      const xml = await get(url, 15000);
      for (const a of parseRss(xml, name)) items.push(a);
    } catch (e) { /* one dead feed must not sink the rest */ }
  }));

  for (const q of ['stock market', 'federal reserve', 'oil prices']) {
    try {
      const json = JSON.parse(await get(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&newsCount=10&quotesCount=0&enableNavLinks=false`, 15000));
      for (const n of (json?.news || [])) {
        if (!n.title || !n.providerPublishTime) continue;
        items.push({
          title: n.title,
          description: stripTags(n.summary || '').slice(0, 220),
          pubDate: new Date(n.providerPublishTime * 1000).toISOString(),
          source: n.publisher || 'Yahoo Finance',
          link: n.link || '#',
        });
      }
    } catch (e) { /* skip */ }
  }

  const MAX_AGE_MIN = 360;
  const now = Date.now();
  const seen = new Set();
  const live = items.filter(a => {
    const t = new Date(a.pubDate).getTime();
    if (!a.title || a.title.length < 8) return false;
    if (isNaN(t) || now - t > MAX_AGE_MIN * 60000) return false;
    const key = a.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 60);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const KEY = [
    [6, ['fed', 'fomc', 'powell', 'rate cut', 'rate hike', 'interest rate', 'inflation', 'cpi', 'pce']],
    [5, ['tariff', 'recession', 'gdp', 'jobs report', 'payrolls', 'unemployment', 'treasury', 'yield']],
    [4, ['oil', 'opec', 'crude', 'brent', 'gold', 'dollar', 'yuan', 'yen', 'ecb', 'boj', 'rbi']],
    [3, ['nvidia', 'apple', 'microsoft', 'alphabet', 'amazon', 'meta', 'tesla', 'semiconductor', 'ai ']],
    [3, ['stocks', 'wall street', 's&p', 'nasdaq', 'dow', 'bitcoin', 'earnings']],
  ];
  const score = a => {
    const t = (' ' + a.title + ' ' + (a.description || '') + ' ').toLowerCase();
    let sc = 0;
    for (const [w, words] of KEY) if (words.some(k => t.includes(k))) sc += w;
    const ageMin = (now - new Date(a.pubDate).getTime()) / 60000;
    sc += Math.max(0, 6 - ageMin / 30);
    return sc;
  };

  const ranked = live.sort((a, b) => score(b) - score(a)).slice(0, 8);
  const freshMin = ranked.length ? Math.round((now - new Date(ranked[0].pubDate).getTime()) / 60000) : null;
  console.error(`news: ${items.length} pulled, ${live.length} under ${MAX_AGE_MIN}min, freshest ${freshMin}min old`);
  return ranked;
}

// ── CRYPTO ──────────────────────────────────────────────────────────
// CoinGecko's keyless tier rate-limits hard now, so prices come from Yahoo
// (BTC-USD / ETH-USD / SOL-USD) with CoinGecko used only for BTC dominance.
const CRYPTO_IDS = [
  ['BTC-USD', 'bitcoin',  'Bitcoin'],
  ['ETH-USD', 'ethereum', 'Ethereum'],
  ['SOL-USD', 'solana',   'Solana'],
];

async function buildCrypto(quotes) {
  const coins = [];
  for (const [sym, id, name] of CRYPTO_IDS) {
    const q = quotes[sym] || await quote(sym);
    if (!q) continue;
    quotes[sym] = q;
    coins.push({
      id,
      name,
      current_price: q.price,
      price_change_percentage_24h: q.changePct,
      total_volume: null,
    });
  }

  let global = null;
  try {
    const g = JSON.parse(await get('https://api.coingecko.com/api/v3/global', 10000));
    if (g?.data?.market_cap_percentage) global = { market_cap_percentage: g.data.market_cap_percentage };
  } catch (e) { /* dominance stays null, the page handles it */ }

  return { coins, global };
}

// ── DAILY HISTORY (for the sentiment percentiles) ────────────────────
async function history(sym, range = '3y') {
  const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=${range}`;
  try {
    const json = JSON.parse(await get(url, 20000));
    const r = json?.chart?.result?.[0];
    const ts = r?.timestamp || [];
    const close = r?.indicators?.quote?.[0]?.close || [];
    const out = [];
    for (let i = 0; i < ts.length; i++) {
      if (close[i] == null) continue;
      out.push({ d: new Date(ts[i] * 1000).toISOString().slice(0, 10), c: close[i] });
    }
    return out;
  } catch (e) {
    console.error('history failed for', sym, e.message);
    return [];
  }
}

// FRED publishes series as CSV with no key. No custom User-Agent: FRED's edge
// 403s curl-like strings but serves the default Node/undici one.
async function fredSeries(id, years = 3) {
  const start = new Date(Date.now() - years * 365 * 864e5).toISOString().slice(0, 10);
  const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${start}`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    const out = [];
    for (const line of text.split('\n').slice(1)) {
      const [d, v] = line.trim().split(',');
      if (!d || !v || v === '.') continue;
      const n = Number(v);
      if (!Number.isFinite(n)) continue;
      out.push({ d, c: n });
    }
    return out;
  } catch (e) {
    console.error('FRED failed for', id, e.message);
    return [];
  }
}

async function buildSentimentBlock() {
  const [spx, vix, tlt, hyg, lqd, copper, oil, dxy, tnx] = await Promise.all([
    history('^GSPC'), history('^VIX'), history('TLT'),
    history('HYG'), history('LQD'),
    history('HG=F'), history('CL=F'), history('DX-Y.NYB'), history('^TNX'),
  ]);
  console.error(`history rows — spx ${spx.length}, vix ${vix.length}, tlt ${tlt.length}, hyg ${hyg.length}, lqd ${lqd.length}, copper ${copper.length}, oil ${oil.length}, dxy ${dxy.length}, tnx ${tnx.length}`);
  const sentiment = buildSentiment({ spx, vix, tlt, hyg, lqd });
  const tilt = buildTilt({ spx, copper, oil, dxy, tnx, vix, hyg });
  return { sentiment, tilt };
}

async function main() {
  const started = new Date();
  const [{ quotes, failed }, news] = await Promise.all([buildQuotes(), buildNews()]);
  const crypto = await buildCrypto(quotes);
  const { sentiment, tilt } = await buildSentimentBlock();

  const payload = {
    generated_at: new Date().toISOString(),
    source: 'Yahoo Finance chart API + CoinGecko dominance + RSS (all fetched server-side)',
    count: Object.keys(quotes).length,
    failed,
    quotes,
    crypto,
    sentiment,
    tilt,
    news,
  };

  writeFileSync(new URL('../data.json', import.meta.url), JSON.stringify(payload, null, 1) + '\n');
  console.log(`wrote data.json: ${payload.count} quotes, ${crypto.coins.length} coins, ${news.length} news items, sentiment ${sentiment.composite ?? 'n/a'} (${sentiment.coverage}/4 inputs) in ${Date.now() - started.getTime()}ms`);
  if (failed.length) console.log('missing:', failed.join(', '));
  if (payload.count < 10) {
    console.error('Too few quotes — refusing to publish a near-empty data.json');
    process.exit(1);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
