// ================================================================
// MacroPulse — sentiment index
//
// Construction (documented on the page, and in the README section of
// index.html):
//
//   Follows the CNN Business Fear & Greed family of indicators. Four of
//   their seven are used. The three that are not used need data this
//   project cannot source honestly from a free feed:
//     - 52-week highs vs lows (needs full NYSE breadth, per stock)
//     - advancing vs declining volume (same)
//     - put/call ratio (CBOE publishes it one day at a time, no history feed)
//   Rather than substitute a proxy and label it as the real thing, those
//   three are dropped.
//
//   CNN's fourth credit input is the junk-bond yield spread (ICE BofA HY OAS).
//   FRED publishes it free, but blocks automated requests from this host, so
//   the spread itself is not used. In its place is the relative return of the
//   high-yield and investment-grade bond ETFs: a real, directly observable
//   measure of credit risk appetite, named as such rather than called a spread.
//
//   What remains:
//
//     1. Stock price momentum   S&P 500 vs its 125-day moving average
//     2. Market volatility      VIX vs its 50-day moving average (inverted)
//     3. Safe haven demand      S&P 500 20-day return minus 20-year Treasury
//                               (TLT) 20-day return
//     4. Credit risk appetite   High-yield ETF (HYG) 20-day return minus
//                               investment-grade ETF (LQD) 20-day return
//
//   Each indicator is scored 0-100 as the percentile of its own current
//   reading within its own trailing two years of daily readings. No
//   hand-picked multipliers, no fixed thresholds. The composite is the
//   equal-weighted average of the indicators that are available.
//
//   Bands are CNN's: 0-24 extreme fear, 25-44 fear, 45-55 neutral,
//   56-75 greed, 76-100 extreme greed.
// ================================================================

const TRADING_YEAR = 252;   // one year of trading days
const WINDOW = TRADING_YEAR * 2;

const BANDS = [
  { max: 24,  label: 'Extreme Fear',  key: 'extreme-fear', color: 'var(--red)' },
  { max: 44,  label: 'Fear',          key: 'fear',         color: '#ff7a35' },
  { max: 55,  label: 'Neutral',       key: 'neutral',      color: 'var(--gold)' },
  { max: 75,  label: 'Greed',         key: 'greed',        color: '#a8d8a8' },
  { max: 100, label: 'Extreme Greed', key: 'extreme-greed',color: 'var(--green)' },
];

export function bandFor(score) {
  return BANDS.find(b => score <= b.max) || BANDS[BANDS.length - 1];
}

// Percentile of `value` inside `hist` (share of readings below it, 0-100).
export function percentileRank(hist, value) {
  const clean = hist.filter(v => v != null && !Number.isNaN(v));
  if (!clean.length || value == null || Number.isNaN(value)) return null;
  let below = 0, equal = 0;
  for (const v of clean) {
    if (v < value) below++;
    else if (v === value) equal++;
  }
  return Math.round(((below + equal / 2) / clean.length) * 100);
}

function mean(a) { return a.reduce((x, y) => x + y, 0) / a.length; }

// Simple moving average ending at index i (inclusive). Null until warm.
export function smaAt(values, n, i) {
  if (i < n - 1) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) {
    if (values[k] == null) return null;
    s += values[k];
  }
  return s / n;
}

// Ratio-to-moving-average series, aligned to the input index.
export function ratioToSmaSeries(values, n) {
  return values.map((v, i) => {
    const m = smaAt(values, n, i);
    return (v == null || m == null || m === 0) ? null : (v / m) - 1;
  });
}

// n-period simple return series, aligned to the input index.
export function returnSeries(values, n) {
  return values.map((v, i) => {
    if (i < n) return null;
    const base = values[i - n];
    return (v == null || base == null || base === 0) ? null : (v / base) - 1;
  });
}

const last = a => a[a.length - 1];

// Compare two date-keyed close series on their shared dates.
export function alignByDate(a, b) {
  const mb = new Map(b.map(r => [r.d, r.c]));
  const out = [];
  for (const r of a) {
    if (mb.has(r.d)) out.push({ d: r.d, a: r.c, b: mb.get(r.d) });
  }
  return out;
}

const pct = v => (v == null ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(1) + '%');
const num = (v, d = 2) => (v == null ? '—' : v.toFixed(d));

/**
 * @param {Object} input
 * @param {Array<{d:string,c:number}>} input.spx  S&P 500 daily closes, ascending
 * @param {Array<{d:string,c:number}>} input.vix  VIX daily closes, ascending
 * @param {Array<{d:string,c:number}>} input.tlt  TLT daily closes, ascending
 * @param {Array<{d:string,c:number}>} input.hy   US High Yield OAS daily, ascending
 */
export function buildSentiment({ spx = [], vix = [], tlt = [], hyg = [], lqd = [] }) {
  const components = [];

  // 1. Stock price momentum — S&P vs 125-day average
  if (spx.length > 130) {
    const closes = spx.map(r => r.c);
    const stat = ratioToSmaSeries(closes, 125);
    const today = last(stat);
    const hist = stat.slice(-WINDOW);
    const score = percentileRank(hist, today);
    if (score != null) {
      components.push({
        key: 'momentum',
        label: 'Stock Price Momentum',
        score,
        detail: `S&P 500 ${pct(today)} vs its 125-day average`,
      });
    }
  }

  // 2. Market volatility — VIX vs 50-day average, inverted (high VIX = fear)
  if (vix.length > 60) {
    const closes = vix.map(r => r.c);
    const stat = ratioToSmaSeries(closes, 50);
    const today = last(stat);
    const raw = percentileRank(stat.slice(-WINDOW), today);
    if (raw != null) {
      components.push({
        key: 'volatility',
        label: 'Market Volatility',
        score: 100 - raw,
        detail: `VIX ${num(last(closes), 1)} vs ${num(smaAt(closes, 50, closes.length - 1), 1)} 50-day average`,
      });
    }
  }

  // 3. Safe haven demand — stocks vs 20-year Treasuries over 20 days
  if (spx.length > 30 && tlt.length > 30) {
    const pairs = alignByDate(spx, tlt);
    if (pairs.length > 30) {
      const sRet = returnSeries(pairs.map(p => p.a), 20);
      const bRet = returnSeries(pairs.map(p => p.b), 20);
      const stat = sRet.map((v, i) => (v == null || bRet[i] == null) ? null : v - bRet[i]);
      const today = last(stat);
      const score = percentileRank(stat.slice(-WINDOW), today);
      if (score != null) {
        components.push({
          key: 'safehaven',
          label: 'Safe Haven Demand',
          score,
          detail: `S&P ${pct(last(sRet))} vs 20-yr Treasuries ${pct(last(bRet))} over 20 days`,
        });
      }
    }
  }

  // 4. Credit risk appetite — high yield vs investment grade, 20-day returns
  if (hyg.length > 30 && lqd.length > 30) {
    const pairs = alignByDate(hyg, lqd);
    if (pairs.length > 30) {
      const hRet = returnSeries(pairs.map(p => p.a), 20);
      const iRet = returnSeries(pairs.map(p => p.b), 20);
      const stat = hRet.map((v, i) => (v == null || iRet[i] == null) ? null : v - iRet[i]);
      const today = last(stat);
      const score = percentileRank(stat.slice(-WINDOW), today);
      if (score != null) {
        components.push({
          key: 'credit',
          label: 'Credit Risk Appetite',
          score,
          detail: `High-yield ${pct(last(hRet))} vs investment-grade ${pct(last(iRet))} over 20 days`,
        });
      }
    }
  }

  const coverage = components.length;
  if (coverage < 3) {
    return { composite: null, label: 'No Data', band: null, coverage, components };
  }

  const composite = Math.round(mean(components.map(c => c.score)));
  const band = bandFor(composite);
  const asOf = last(spx)?.d || last(vix)?.d || last(hy)?.d || null;

  return {
    composite,
    label: band.label,
    band: band.key,
    color: band.color,
    coverage,
    components,
    as_of: asOf,
    method: 'Momentum (S&P 500 vs its 125-day average), volatility (VIX vs its 50-day average), safe-haven demand (S&P 500 vs 20-year Treasuries over 20 days) and credit risk appetite (high-yield vs investment-grade ETFs over 20 days). Each is the percentile of its own reading against its trailing two years; equal weights; CNN Business bands. The NYSE breadth, advancing-volume and put/call inputs CNN also uses are not available from a free feed, so they are left out rather than approximated.',
  };
}

// ── Macro tilt: where a handful of real series sit in their own 2-year range
export function buildTilt({ spx = [], copper = [], oil = [], dxy = [], tnx = [], vix = [], hyg = [] }) {
  const levelPct = (rows, invert = false) => {
    const vals = rows.map(r => r.c).slice(-WINDOW);
    const p = percentileRank(vals, last(vals));
    if (p == null) return null;
    return invert ? 100 - p : p;
  };
  const momPct = (rows, invert = false) => {
    const stat = ratioToSmaSeries(rows.map(r => r.c), 125).slice(-WINDOW);
    const p = percentileRank(stat, last(stat));
    if (p == null) return null;
    return invert ? 100 - p : p;
  };

  const f = [
    { key: 'growth', label: 'Growth', parts: [momPct(spx), momPct(copper)] },
    { key: 'inflation', label: 'Inflation', parts: [momPct(oil), momPct(tnx)] },
    { key: 'liquidity', label: 'Liquidity', parts: [momPct(dxy, true), momPct(tnx, true)] },
    { key: 'stress', label: 'Stress', parts: [levelPct(vix), momPct(hyg, true)] },
  ]
    .map(x => {
      const parts = x.parts.filter(v => v != null);
      return { key: x.key, label: x.label, pct: parts.length ? Math.round(mean(parts)) : null, inputs: parts.length };
    })
    .filter(x => x.pct != null);

  if (!f.length) return null;
  const lead = [...f].sort((a, b) => b.pct - a.pct)[0];
  return {
    factors: f,
    leading: lead.key,
    leading_label: lead.label,
    leading_pct: lead.pct,
    note: 'Each factor is the average percentile of its own inputs over their trailing two years.',
  };
}
