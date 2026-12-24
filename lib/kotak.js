// Read-only Kotak Neo market-data adapter. It uses only the endpoints that need nothing but the consumer key; it never
// signs in for trading or sends orders. Ground truth: Kotak's own SDK and its function docs, github.com/Kotak-Neo/kotak-neo-python
// (docs/functions/market_data, v3.0.15, checked 24 Dec 2026).
import { INDICES, VIX_NAME, lotForExpiry } from './config.js';
import { NseProvider } from './nse.js';
import { BrokerAdapter, Pacer, fillIv, istDay, indexStamp, nseStamp, num } from './adapter.js';
import { wallClock, tidy, lastSession, isoDay } from './bars.js';

const BASE = 'https://mis.kotaksecurities.com';
const EXCHANGE = { NIFTY: 'nse_fo', BANKNIFTY: 'nse_fo', FINNIFTY: 'nse_fo', MIDCPNIFTY: 'nse_fo', NIFTYNXT50: 'nse_fo', SENSEX: 'bse_fo', BANKEX: 'bse_fo' };
// Two ways to name an index: by its name (Kotak's feed docs) and by its number in the scrip master (nse_cm-v1.csv,
// bse_cm-v1.csv). The docs do not say which one the quotes endpoint wants, so whichever is answered is used and remembered.
const INDEX_KEYS = {
  NIFTY: ['nse_cm|Nifty 50', 'nse_cm|26000'], BANKNIFTY: ['nse_cm|Nifty Bank', 'nse_cm|26009'], FINNIFTY: ['nse_cm|Nifty Fin Service', 'nse_cm|26037'],
  MIDCPNIFTY: ['nse_cm|NIFTY MID SELECT', 'nse_cm|26074'], NIFTYNXT50: ['nse_cm|Nifty Next 50', 'nse_cm|26013'], INDIAVIX: ['nse_cm|India VIX', 'nse_cm|26017'],
  SENSEX: ['bse_cm|SENSEX', 'bse_cm|1'], BANKEX: ['bse_cm|BANKEX', 'bse_cm|12'],
};
const LIMITS = { perSecond: 10, perMinute: 300 }; // 25 quote calls a second are documented; the other limits are not published
const CONTRACT = /^[nb]se_fo\|\d+$/i;
const daysAgo = (n) => istDay(Date.now() - n * 864e5);
const same = (a, b) => String(a ?? '').trim().toUpperCase() === String(b ?? '').trim().toUpperCase();

export class KotakProvider extends BrokerAdapter {
  constructor(fallback = new NseProvider(), secret = null, opts = {}) {
    super({ id: 'kotak', label: 'Kotak Neo', tokenPage: 'https://www.kotakneo.com/platform/kotak-neo-trade-api/',
      expiredHelp: 'your consumer key was refused. Copy it again from the Trade API card in the Neo app, or generate a new one',
      capabilities: { indexOptions: true, bseIndexOptions: true, stockOptions: false, expiredOptions: false, optionCandles: true, stream: false } }, fallback, secret);
    this.pacer = new Pacer({ ...LIMITS, ...opts.limits }); this.indexKey = {};
    const token = secret?.load(); if (token) this.config = { token };
  }
  get token() { return this.config?.token || null; }
  expiresAt() { return null; } // a consumer key has no published end date
  serialize() { return this.config.token; }
  async setToken(token) {
    token = String(token || '').trim();
    if (!/^[\w.\-=+/]{20,512}$/.test(token)) throw new Error('Paste the whole Kotak Neo consumer key (the token shown for your Trade API app).');
    return this.adopt({ token }, () => this.expiryList('NIFTY', 0));
  }
  async get(route, params = {}, ttl = 0) {
    const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])).toString();
    if (!this.usable()) throw new Error('Connect your Kotak Neo account first.');
    const key = query ? `${route}?${query}` : route;
    return this.cached(key, ttl, this.pacer, async () => {
      const res = await this.http(`${BASE}${key}`, { headers: { Authorization: this.token, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (res.status === 429) { this.pacer.slowDown(Math.min(300, num(res.headers.get('retry-after')) || 60) * 1000); throw this.fail('the request limit was reached; prices resume shortly', { limit: true }); }
      const j = await this.json(res);
      if (res.ok && !j.error && !same(j.status, 'ERROR') && j.stat !== 'Not_Ok' && !same(j.data?.status, 'ERROR')) return j;
      const why = j.fault?.message || j.emsg || j.message || (typeof j.error === 'string' ? j.error : '') || `answered ${res.status}`;
      // A bad key is 401 from the market-data routes and 424 from the quotes route ("Consumer key '…' is invalid").
      if (res.status === 401 || res.status === 403 || /consumer key/i.test(why)) throw this.refused(why);
      throw this.fail(why);
    });
  }
  // Up to 50 instruments a call. The | and , between them must reach the server as they are; only spaces are escaped.
  async quotes(keys, ttl = 3000) {
    const out = [];
    for (let i = 0; i < keys.length; i += 50) {
      const j = await this.get(`/script-details/1.0/quotes/neosymbol/${keys.slice(i, i + 50).join(',').replace(/ /g, '%20')}/all`, {}, ttl);
      const list = Array.isArray(j) ? j : j.data;
      if (!Array.isArray(list)) throw this.fail('sent quotes in an unexpected form');
      out.push(...list);
    }
    return out;
  }
  quoteFields(q) {
    if (!q) return null;
    const o = q.ohlc || {}, last = num(q.ltp), change = num(q.change);
    return { last, change, pct: num(q.per_change), open: num(o.open), high: num(o.high), low: num(o.low), prevClose: +(last - change).toFixed(2) };
  }
  // { symbol: quote } for the indices.
  async indexQuotes() {
    const out = {}; let failed = null;
    const ask = async (pairs) => {
      if (!pairs.length) return;
      const list = await this.quotes(pairs.map(([, key]) => key));
      for (const [s, key] of pairs) {
        const [seg, token] = key.split('|'), q = list.find((x) => (!x.exchange || same(x.exchange, seg)) && (same(x.exchange_token, token) || same(x.display_symbol, token)));
        if (num(q?.ltp) > 0) { out[s] = q; this.indexKey[s] = key; }
      }
    };
    const all = Object.keys(INDEX_KEYS);
    try { await ask(all.map((s) => [s, this.indexKey[s] || INDEX_KEYS[s][0]])); } catch (e) { if (e.auth || e.limit) throw e; failed = e; }
    // Ask the other way once for what is missing; an index neither way knows is not asked for again for ten minutes.
    const missing = all.filter((s) => !out[s] && !this.indexKey[s]);
    if (missing.length && !(this.triedAt > Date.now() - 10 * 60e3)) {
      try { await ask(missing.map((s) => [s, INDEX_KEYS[s][1]])); if (Object.keys(out).length) this.triedAt = Date.now(); } catch (e) { if (e.auth || e.limit) throw e; failed = e; }
    }
    if (!Object.keys(out).length) throw failed || this.fail('returned no index prices');
    return out;
  }
  async indices() {
    return this.either(async () => {
      const q = await this.indexQuotes(), vix = this.quoteFields(q.INDIAVIX);
      const indices = Object.entries(INDICES).filter(([s]) => q[s]).map(([symbol, cfg]) => ({ symbol, ...cfg, ...this.quoteFields(q[symbol]) }));
      return { indices, vix: vix ? { symbol: 'INDIAVIX', name: VIX_NAME, short: 'INDIA VIX', ...vix } : null, asOf: indexStamp() };
    }, () => this.nse.indices());
  }
  async expiryList(symbol, ttl = 30 * 60e3) {
    if (!EXCHANGE[symbol]) throw this.fail(`has no ${symbol} options in this app`);
    const j = await this.get('/market-data/1.0/watchlist/expiries', { exchange: EXCHANGE[symbol], underlying: symbol, instrument_type: 'option' }, ttl);
    const dates = (j.expiries || j.data?.expiries || []).map((x) => String(x).slice(0, 10)).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort();
    if (!dates.length) throw this.fail(`returned no expiries for ${symbol}`);
    return dates;
  }
  async expiries(symbol) { return this.either(() => this.expiryList(symbol), this.nseFor(symbol, () => this.nse.expiries(symbol))); }
  async chain(symbol, expiry) {
    return this.either(async () => {
      if (!EXCHANGE[symbol]) throw this.fail(`has no ${symbol} options in this app`);
      const j = await this.get('/market-data/1.0/watchlist/option-chain', { exchange: EXCHANGE[symbol], underlying: symbol, expiry, instrument_type: 'option', count: 40 }, 3000); // count goes in tens
      const data = j.data || {}, lot = num(data.common_data?.mktLot) || lotForExpiry(symbol, expiry), strikes = new Map(), sides = [];
      for (const [items, side] of [[data.call || [], 'ce'], [data.put || [], 'pe']]) for (const item of items) {
        const inst = item.instrument || {}, q = item.quote || {}, oi = item.openInterest || {}, strike = num(inst.strikePrice);
        if (!strike) continue;
        const row = strikes.get(strike) || { strike, ce: null, pe: null }, ltp = num(q.ltp), prev = num(q.prevClose), change = oi.change ?? num(oi.current) - num(oi.previous);
        row[side] = { oi: Math.round(num(oi.current) / lot), chgOi: Math.round(num(change) / lot), vol: Math.round(num(q.volume) / lot), iv: 0,
          ltp, chg: prev ? +(ltp - prev).toFixed(2) : 0, pchg: prev ? +((ltp / prev - 1) * 100).toFixed(2) : 0, bid: 0, ask: 0, bidQty: 0, askQty: 0,
          id: inst.neoSymbol, prevClose: prev, lot };
        sides.push(row[side]); strikes.set(strike, row);
      }
      const rows = [...strikes.values()].sort((a, b) => a.strike - b.strike);
      if (!rows.length) throw this.fail(`returned an empty chain for ${symbol} ${expiry}`);
      const [spot] = await Promise.all([this.spot(symbol), this.addDepth(sides)]);
      return { symbol, expiry, spot, timestamp: nseStamp(Date.now(), { expiry }), rows: fillIv(rows, spot, expiry), lot };
    }, this.nseFor(symbol, () => this.nse.chain(symbol, expiry)));
  }
  // The chain has no bid or ask, which paper orders fill at, so they come from the quotes' order book.
  async addDepth(sides) {
    const by = new Map(sides.filter((o) => o.id).map((o) => [String(o.id).toLowerCase(), o]));
    let list = []; try { list = await this.quotes([...by.keys()]); } catch (e) { if (e.auth) throw e; this.trouble = e.message; return; }
    for (const q of list) {
      const o = by.get(`${q.exchange}|${q.exchange_token}`.toLowerCase()); if (!o) continue;
      const b = q.depth?.buy?.[0] || {}, a = q.depth?.sell?.[0] || {};
      Object.assign(o, { bid: num(b.price), bidQty: num(b.quantity), ask: num(a.price), askQty: num(a.quantity) });
    }
  }
  async spot(symbol) {
    try { const q = (await this.indexQuotes())[symbol]; if (q) return num(q.ltp); } catch (e) { if (e.auth) throw e; }
    try { return (await this.nse.indices()).indices.find((i) => i.symbol === symbol)?.last ?? null; } catch { return null; }
  }
  // Kotak documents this for instruments but does not mention indices, so index charts try it and fall back to NSE.
  async candles(key, interval, days, back = 0) {
    const j = await this.get('/market-data/1.0/historical/details', { neosymbol: key, fromdate: daysAgo(back + days), todate: daysAgo(back), interval }, interval === 'D' ? 10 * 60e3 : 15000);
    const raw = j.data?.candles || j.candles || [];
    return tidy(raw.map(([t, o, h, l, c, v, oi]) => ({ t: wallClock(t), o: num(o), h: num(h), l: num(l), c: num(c), v: num(v), oi: oi == null ? null : num(oi) })), interval === 'D');
  }
  async indexCandles(symbol, interval, days, back = 0) {
    let last = null;
    for (const key of new Set([this.indexKey[symbol], ...(INDEX_KEYS[symbol] || [])].filter(Boolean))) {
      try { const c = await this.candles(key, interval, days, back); if (c.length) return c; } catch (e) { if (e.auth || e.limit) throw e; last = e; }
    }
    throw last || this.fail(`returned no price history for ${symbol}`);
  }
  async intraday(symbol) {
    return this.either(async () => {
      const points = lastSession(await this.indexCandles(symbol, '1min', 4)), q = this.quoteFields((await this.indexQuotes())[symbol]);
      return { prevClose: q?.prevClose ?? null, points: points.map((p) => ({ t: p.t, v: p.c })) };
    }, this.nseFor(symbol, () => this.nse.intraday(symbol)));
  }
  // One call covers 180 days, so a year is three calls. A window with nothing in it ends the walk back.
  async daily(symbol, days = 365) {
    return this.either(async () => {
      const rows = new Map();
      for (let back = 0; back < days; back += 180) {
        try { for (const x of await this.indexCandles(symbol, 'D', Math.min(179, days - back), back)) rows.set(isoDay(x.t), { date: isoDay(x.t), o: x.o, h: x.h, l: x.l, c: x.c }); }
        catch (e) { if (!rows.size) throw e; break; }
      }
      return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date));
    }, this.nseFor(symbol, () => this.nse.daily(symbol, days)));
  }
  async optionIntraday(key) {
    if (!CONTRACT.test(String(key || ''))) return this.nse.optionIntraday(key);
    const { candles } = await this.optionCandles(key, '1D');
    return { prevClose: null, points: candles.map((p) => ({ t: p.t, v: p.c })) };
  }
  async optionCandles(key, range = '1D') {
    if (!CONTRACT.test(String(key || ''))) throw new Error('Pick an active Kotak Neo option contract.');
    this.need();
    const sets = { '1D': ['1min', 4], '5D': ['5min', 8], '1M': ['60min', 32], life: ['D', 179] }, [interval, days] = sets[range] || sets['1D'];
    let candles = await this.candles(key, interval, days);
    if (range === '1D') candles = lastSession(candles);
    return { candles, interval: interval === 'D' ? '1day' : interval.replace('min', 'minute') };
  }
}
