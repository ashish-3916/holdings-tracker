// Holdings tracker server. Zero dependencies (Node 18+).
// - Stores lots in data/holdings.json
// - Proxies Yahoo Finance quotes (browser can't call Yahoo directly: CORS)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.HOLDINGS_FILE || path.join(__dirname, 'data', 'holdings.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const QUOTE_TTL_MS = 15_000;

// ---------- storage ----------
function loadHoldings() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return []; }
}
function saveHoldings(list) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, DATA_FILE); // atomic, so a crash can't corrupt the file
}

// ---------- Yahoo quotes ----------
const cache = new Map(); // symbol -> { at, data }

// Sector needs a Yahoo cookie + crumb. Sectors rarely change, so cache them for the process lifetime.
const sectors = new Map();
let crumb = null;
const UA = { 'User-Agent': 'Mozilla/5.0' };

let crumbPromise = null;
function getCrumb() {
  crumbPromise ??= fetchCrumb().then(c => (crumb = c), e => { crumbPromise = null; throw e; });
  return crumbPromise;
}
async function fetchCrumb() {
  const r1 = await fetch('https://fc.yahoo.com', { headers: UA, redirect: 'manual' });
  const cookie = (r1.headers.getSetCookie?.() || []).map(c => c.split(';')[0]).join('; ');
  const r2 = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', { headers: { ...UA, cookie } });
  const text = await r2.text();
  if (!r2.ok || !text || text.includes('<')) throw new Error('crumb failed');
  return { value: text, cookie };
}

async function getSector(symbol) {
  if (sectors.has(symbol)) return sectors.get(symbol);
  if (symbol.endsWith('=X')) return 'Currency';
  try {
    const c = await getCrumb();
    const res0 = await fetchJson(`https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=assetProfile,price&crumb=${encodeURIComponent(c.value)}`, { ...UA, cookie: c.cookie })
      .catch(e => { if (/ 401/.test(e.message)) crumbPromise = crumb = null; throw e; }); // stale crumb: fetch a new one next time
    const res = res0?.quoteSummary?.result?.[0];
    if (!res) return 'Other';
    const type = res.price?.quoteType;
    // Yahoo tags some Indian ETFs (NIFTYBEES, SILVERBEES) as plain EQUITY with no profile, so fall back to the name
    const looksLikeFund = /\b(ETF|FUND)\b|BEES/i.test(`${res.price?.shortName || ''} ${symbol}`);
    const sector = res.assetProfile?.sector || (type === 'ETF' || type === 'MUTUALFUND' || looksLikeFund ? 'ETF / Fund' : 'Other');
    sectors.set(symbol, sector);
    return sector;
  } catch { return 'Other'; } // not cached, so it retries on the next refresh
}

// Few requests at a time, one retry: dozens of parallel calls make Yahoo/the network drop some.
let active = 0; const waiting = [];
async function limited(fn) {
  if (active >= 6) await new Promise(r => waiting.push(r));
  active++;
  try { return await fn(); } finally { active--; waiting.shift()?.(); }
}
async function fetchJson(url, headers = UA) {
  return limited(async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`Yahoo returned ${res.status}`);
        return await res.json();
      } catch (e) {
        if (attempt >= 1) throw e;
        await new Promise(r => setTimeout(r, 300));
      }
    }
  });
}

async function getQuote(symbol) {
  const hit = cache.get(symbol);
  if (hit && Date.now() - hit.at < QUOTE_TTL_MS) return hit.data;

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d`;
  let json;
  try {
    json = await fetchJson(url);
  } catch (e) {
    if (hit) return hit.data; // Yahoo hiccup: show the last known price rather than dropping the stock
    throw e;
  }
  const meta = json?.chart?.result?.[0]?.meta;
  if (!meta || meta.regularMarketPrice == null) throw new Error(`No data for ${symbol}`);

  let price = meta.regularMarketPrice;
  let prev = meta.chartPreviousClose ?? meta.previousClose ?? price;
  let currency = meta.currency || 'USD';
  if (currency === 'GBp') { price /= 100; prev /= 100; currency = 'GBP'; } // London quotes in pence

  const data = {
    symbol,
    name: meta.shortName || meta.longName || symbol,
    price, prevClose: prev, currency,
    exchange: meta.exchangeName || '',
    sector: await getSector(symbol),
  };
  cache.set(symbol, { at: Date.now(), data });
  return data;
}

async function buildPortfolio(base) {
  const holdings = loadHoldings();
  const symbols = [...new Set(holdings.map(h => h.ticker))];
  const quotes = {}, errors = {};
  await Promise.all(symbols.map(async s => {
    try { quotes[s] = await getQuote(s); } catch (e) { errors[s] = e.message; }
  }));

  // FX: rate to convert each quote currency into the base currency
  const fx = { [base]: 1 };
  const currencies = new Set([...Object.values(quotes).map(q => q.currency), ...holdings.map(h => h.currency).filter(Boolean)]);
  await Promise.all([...currencies].filter(c => c !== base).map(async c => {
    try { fx[c] = (await getQuote(`${c}${base}=X`)).price; } catch (e) { errors[`${c}${base}=X`] = e.message; }
  }));

  return { base, holdings, quotes, fx, errors, updatedAt: Date.now() };
}

// Price change over 1W / 1M / 6M / 1Y from a year of daily closes (1D comes from the live quote).
const perfCache = new Map();
const PERF_TTL_MS = 10 * 60_000;
const PERIOD_DAYS = { w: 7, m: 30, m6: 182, y: 365 };

async function getPerformance(symbol) {
  const hit = perfCache.get(symbol);
  if (hit && Date.now() - hit.at < PERF_TTL_MS) return hit.data;
  try {
    const json = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1y`);
    const r = json?.chart?.result?.[0];
    const ts = r?.timestamp, closes = r?.indicators?.quote?.[0]?.close;
    const price = r?.meta?.regularMarketPrice;
    if (!ts?.length || !closes || price == null) throw new Error('no history');
    const firstClose = closes.find(c => c != null);
    const now = Date.now() / 1000, data = {};
    for (const [key, days] of Object.entries(PERIOD_DAYS)) {
      const target = now - days * 86400;
      if (ts[0] > target + 7 * 86400) { data[key] = null; continue; } // listed too recently for this period
      let ref = null; // last close on or before the target date
      for (let i = 0; i < ts.length && ts[i] <= target; i++) if (closes[i] != null) ref = closes[i];
      ref ??= firstClose;
      data[key] = ref ? price / ref - 1 : null;
    }
    perfCache.set(symbol, { at: Date.now(), data });
    return data;
  } catch {
    return hit ? hit.data : null; // stale beats nothing
  }
}

// Ticker autocomplete via Yahoo search (stocks and ETFs only)
const searchCache = new Map();
async function searchTickers(q) {
  const key = q.toLowerCase();
  if (searchCache.has(key)) return searchCache.get(key);
  const r = await fetch(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8&newsCount=0`, { headers: UA });
  if (!r.ok) throw new Error(`Yahoo search returned ${r.status}`);
  const out = ((await r.json()).quotes || [])
    .filter(x => x.symbol && ['EQUITY', 'ETF', 'MUTUALFUND'].includes(x.quoteType))
    .map(x => ({ symbol: x.symbol, name: x.shortname || x.longname || '', exchange: x.exchDisp || '' }));
  if (searchCache.size > 500) searchCache.clear();
  searchCache.set(key, out);
  return out;
}

// ---------- helpers ----------
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 1e5) { reject(new Error('Body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(new Error('Invalid JSON')); } });
  });
}

// The lot's currency comes from the ticker itself (Yahoo), not from the client.
// When editing a lot of the same ticker, keep the currency it was saved with.
async function validateLot(body, existing) {
  const ticker = String(body.ticker || '').trim().toUpperCase();
  const shares = Number(body.shares);
  const buyPrice = Number(body.buyPrice);
  const broker = String(body.broker || '').trim().slice(0, 40) || 'Default';
  if (!/^[A-Z0-9.\-^=]{1,15}$/.test(ticker)) throw new Error('Invalid ticker');
  if (!(shares > 0) || !isFinite(shares)) throw new Error('Shares must be a positive number');
  if (!(buyPrice >= 0) || !isFinite(buyPrice)) throw new Error('Buy price must be a number >= 0');
  let quote;
  try { quote = await getQuote(ticker); } catch { throw new Error(`Yahoo doesn't know ticker "${ticker}" (Indian stocks need .NS or .BO, e.g. RELIANCE.NS)`); }
  const currency = existing && existing.ticker === ticker && existing.currency ? existing.currency : quote.currency;
  return { ticker, shares, buyPrice, currency, broker };
}

// ---------- routes ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === '/api/portfolio' && req.method === 'GET') {
      const base = (url.searchParams.get('base') || 'USD').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3);
      return send(res, 200, await buildPortfolio(base));
    }
    if (url.pathname === '/api/performance' && req.method === 'GET') {
      const symbols = [...new Set(loadHoldings().map(h => h.ticker))];
      const out = {};
      await Promise.all(symbols.map(async sym => { out[sym] = await getPerformance(sym); }));
      return send(res, 200, out);
    }
    if (url.pathname === '/api/quote' && req.method === 'GET') {
      const symbol = (url.searchParams.get('symbol') || '').trim().toUpperCase();
      if (!/^[A-Z0-9.\-^=]{1,15}$/.test(symbol)) return send(res, 400, { error: 'Invalid ticker' });
      return send(res, 200, await getQuote(symbol));
    }
    if (url.pathname === '/api/search' && req.method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
      return send(res, 200, q ? await searchTickers(q) : []);
    }
    if (url.pathname === '/api/holdings' && req.method === 'POST') {
      const lot = { id: crypto.randomUUID(), ...(await validateLot(await readBody(req))), addedAt: Date.now() };
      const list = loadHoldings(); list.push(lot); saveHoldings(list);
      return send(res, 201, lot);
    }
    const m = url.pathname.match(/^\/api\/holdings\/([\w-]+)$/);
    if (m && req.method === 'PUT') {
      const list = loadHoldings(); const i = list.findIndex(h => h.id === m[1]);
      if (i < 0) return send(res, 404, { error: 'Not found' });
      list[i] = { ...list[i], ...(await validateLot(await readBody(req), list[i])) }; saveHoldings(list);
      return send(res, 200, list[i]);
    }
    if (m && req.method === 'DELETE') {
      const list = loadHoldings(); const next = list.filter(h => h.id !== m[1]);
      if (next.length === list.length) return send(res, 404, { error: 'Not found' });
      saveHoldings(next);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET') { // static files
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const file = path.join(PUBLIC_DIR, rel);
      if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file)) return send(res, 404, 'Not found', 'text/plain');
      return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, 400, { error: e.message });
  }
});

// Bound to localhost only: your portfolio is not exposed to the network.
server.listen(PORT, '127.0.0.1', () => console.log(`Holdings tracker running at http://localhost:${PORT}`));
