// Read-only FYERS market-data adapter (API v3). It implements the live market-provider contract used by server.js.
// Docs checked 24 Dec 2026: fyers.in/api-docs/v3 (quotes, option chain, history, expired F&O data, plans and limits).
// Access tokens end at 06:30 IST every day. The person pastes either an access token, or the address FYERS sends them to
// after signing in, which holds a one-time auth code that the app exchanges for a token with their App Secret.
import { createHash } from 'node:crypto';
import { INDICES, VIX_NAME, lotForExpiry } from './config.js';
import { NseProvider } from './nse.js';
import { BrokerAdapter, Pacer, fillIv, istDay, jwtExpiry, nextIst, indexStamp, num } from './adapter.js';
import { fromEpoch, tidy, lastSession } from './bars.js';

const BASE = 'https://api-t1.fyers.in';
export const FYERS_REDIRECT = 'https://trade.fyers.in/api-login/redirect-uri/index.html'; // the redirect address FYERS recommends
const SYMBOLS = {
  NIFTY: 'NSE:NIFTY50-INDEX', BANKNIFTY: 'NSE:NIFTYBANK-INDEX', FINNIFTY: 'NSE:FINNIFTY-INDEX',
  MIDCPNIFTY: 'NSE:MIDCPNIFTY-INDEX', NIFTYNXT50: 'NSE:NIFTYNXT50-INDEX', INDIAVIX: 'NSE:INDIAVIX-INDEX',
  SENSEX: 'BSE:SENSEX-INDEX', BANKEX: 'BSE:BANKEX-INDEX',
};
// The Standard (free) plan allows 5 requests a second, 50 a minute and 5,000 a day, and going over the minute limit more
// than three times blocks the user for the rest of the day. The app stays a little under each.
const LIMITS = { perSecond: 4, perMinute: 45, perDay: 4900, busy: 25, what: ' on the FYERS Standard plan' };
const AUTH_CODES = [-8, -15, -16, -17];
const dateFromDmy = (v) => { const [d, m, y] = String(v).split('-'); return `${y}-${m?.padStart(2, '0')}-${d?.padStart(2, '0')}`; };
const epoch = (date) => Math.floor(Date.parse(`${date}T00:00:00+05:30`) / 1000);
// Strike and side from a contract symbol. After the index name comes the expiry: 26DEC for a monthly, or year, month (1-9, O,
// N, D) and day for a weekly (26O20), then the strike with nothing in between: NSE:NIFTY26O2024500CE is 24,500.
export function contractParts(symbol, contract) {
  const root = `${SYMBOLS[symbol]?.slice(0, 4)}${symbol}`, s = String(contract);
  const m = s.startsWith(root) ? /^\d{2}(?:[A-Z]{3}|[1-9OND]\d{2})(\d+(?:\.\d+)?)(CE|PE)$/.exec(s.slice(root.length)) : null;
  return m ? { strike: Number(m[1]), type: m[2] } : null;
}
const daysAgo = (n) => istDay(Date.now() - n * 864e5);

export class FyersProvider extends BrokerAdapter {
  constructor(fallback = new NseProvider(), secret = null, opts = {}) {
    super({ id: 'fyers', label: 'FYERS', tokenPage: 'https://myapi.fyers.in/dashboard',
      expiredHelp: 'your access has expired. FYERS ends it at 6:30 AM every day: open the Data button and sign in to FYERS again',
      capabilities: { indexOptions: true, bseIndexOptions: true, stockOptions: false, expiredOptions: true, optionCandles: true, stream: false, recordExpiries: 2 } }, fallback, secret);
    this.pacer = new Pacer({ ...LIMITS, ...opts.limits });
    try { this.config = JSON.parse(secret?.load() || 'null'); } catch {}
  }
  get token() { return this.config?.accessToken || null; }
  usable() { return Boolean(this.config?.clientId && this.config?.accessToken); }
  savedFields() { return ['clientId', 'appSecret'].filter((k) => this.config?.[k]); }
  expiresAt() { return jwtExpiry(this.token) || (this.config?.savedAt ? nextIst(6, 30, this.config.savedAt) : null); }

  // clientId is the App ID (like SPXXXXE7-100). accessToken: a token, or the whole address FYERS redirects to after
  // sign-in, or just its auth code when an App Secret is given. Blank App ID and Secret mean the saved ones.
  async setCredentials({ clientId, appSecret, accessToken } = {}) {
    clientId = String(clientId || '').trim() || this.config?.clientId || ''; appSecret = String(appSecret || '').trim(); let pasted = String(accessToken || '').trim();
    if (!/^[\w-]{4,80}$/.test(clientId)) throw new Error('Enter your FYERS App ID. It looks like SPXXXXE7-100.');
    const inUrl = /[?&]auth_code=([^&#\s]+)/.exec(pasted), typed = Boolean(appSecret);
    if (inUrl) pasted = decodeURIComponent(inUrl[1]);
    if (pasted.startsWith(`${clientId}:`)) pasted = pasted.slice(clientId.length + 1);
    if (!/^[\w.\-=+/]{16,4096}$/.test(pasted)) throw new Error('Paste the whole address FYERS sends you to after signing in (it contains auth_code=), or an access token.');
    const same = this.config?.clientId === clientId;
    if (!appSecret && same) appSecret = this.config.appSecret || '';
    if (inUrl && !appSecret) throw new Error('Enter your FYERS App Secret too. It is needed to turn the sign-in address into an access token.');
    const token = inUrl || typed ? await this.exchange(clientId, appSecret, pasted) : pasted;
    return this.adopt({ clientId, accessToken: token, ...(appSecret ? { appSecret } : {}), savedAt: Date.now() }, async () => {
      if (!(num((await this.quotes([SYMBOLS.NIFTY], 0)).get(SYMBOLS.NIFTY)?.lp) > 0)) throw this.fail('signed in, but it returned no NIFTY price. Check that your app has the Market Data permission.');
    });
  }
  // The one-time auth code for an access token. appIdHash is the SHA-256 of app_id:app_secret; the secret is not sent.
  async exchange(clientId, appSecret, code) {
    const appIdHash = createHash('sha256').update(`${clientId}:${appSecret}`).digest('hex');
    const res = await this.http(`${BASE}/api/v3/validate-authcode`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code', appIdHash, code }) });
    const j = await this.json(res);
    if (!res.ok || j.s !== 'ok' || !j.access_token) throw new Error(`FYERS did not accept the sign-in: ${this.scrub(j.message || `HTTP ${res.status}`, [appSecret, code])}. The code in the address works once and only for a short time, so sign in again and check the App ID and App Secret.`);
    return j.access_token;
  }

  async get(route, params = {}, ttl = 0) {
    const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
    if (!this.usable()) throw new Error('Connect your FYERS account first.');
    const key = `${route}?${query}`;
    return this.cached(key, ttl, this.pacer, async () => {
      const res = await this.http(`${BASE}${key}`, { headers: { Authorization: `${this.config.clientId}:${this.config.accessToken}`, Accept: 'application/json' } });
      if (res.status === 429) { this.pacer.slowDown(); throw this.fail('the request limit of your FYERS plan was reached; prices resume in a minute', { limit: true }); }
      const j = await this.json(res), code = Number(j.code);
      if (res.ok && j.s !== 'error' && !(code < 0)) return j; // s can also be "no_data": an empty answer, not a failure
      if (code === -429) { this.pacer.slowDown(); throw this.fail('the request limit of your FYERS plan was reached; prices resume in a minute', { limit: true }); }
      const why = j.message || j.error || `answered ${res.status}`;
      if (res.status === 401 || AUTH_CODES.includes(code)) throw this.refused(why);
      if (res.status === 403) throw this.fail(`${why}. Your FYERS app may not have the Market Data permission`);
      throw this.fail(why);
    });
  }
  async quotes(symbols, ttl = 5000) {
    const out = new Map();
    for (let i = 0; i < symbols.length; i += 50) {
      const j = await this.get('/data/quotes', { symbols: symbols.slice(i, i + 50).join(',') }, ttl);
      for (const x of j.d || []) if (x.s === 'ok') out.set(x.n, x.v || {});
    }
    return out;
  }
  async indices() {
    return this.either(async () => {
      const q = await this.quotes(Object.values(SYMBOLS));
      const quote = (symbol, v) => v ? { last: v.lp, change: v.ch, pct: v.chp, open: v.open_price, high: v.high_price, low: v.low_price, prevClose: v.prev_close_price } : null;
      const indices = Object.entries(INDICES).filter(([s]) => SYMBOLS[s]).map(([symbol, cfg]) => ({ symbol, ...cfg, ...quote(symbol, q.get(SYMBOLS[symbol])) })).filter((x) => x.last > 0);
      if (!indices.length) throw this.fail('returned no index prices');
      const vix = quote('INDIAVIX', q.get(SYMBOLS.INDIAVIX));
      return { indices, vix: vix?.last > 0 ? { symbol: 'INDIAVIX', name: VIX_NAME, short: 'INDIA VIX', ...vix } : null, asOf: indexStamp() };
    }, () => this.nse.indices());
  }
  async chainData(symbol, expiry = null, ttl = 5000) {
    const underlying = SYMBOLS[symbol];
    if (!underlying || symbol === 'INDIAVIX') throw this.fail(`has no ${symbol} options in this app`);
    return this.get('/data/options-chain-v3', { symbol: underlying, strikecount: 50, timestamp: expiry, greeks: 1 }, ttl);
  }
  async expiries(symbol) {
    return this.either(async () => {
      const d = (await this.chainData(symbol, null, 30 * 60e3)).data, dates = (d?.expiryData || []).map((x) => dateFromDmy(x.date)).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x));
      if (!dates.length) throw this.fail(`returned no expiries for ${symbol}`); return dates.sort();
    }, this.nseFor(symbol, () => this.nse.expiries(symbol)));
  }
  async chain(symbol, expiryISO) {
    return this.either(async () => {
      const listing = (await this.chainData(symbol, null, 30 * 60e3)).data, expiry = (listing?.expiryData || []).find((x) => dateFromDmy(x.date) === expiryISO);
      if (!expiry) throw this.fail(`has no ${expiryISO} expiry for ${symbol}`);
      const j = await this.chainData(symbol, expiry.expiry), d = j.data, lot = lotForExpiry(symbol, expiryISO); // the chain carries no lot size
      const strikes = new Map(); let spot = null;
      for (const x of d?.optionsChain || []) {
        const strike = Number(x.strike_price), side = x.option_type === 'CE' ? 'ce' : x.option_type === 'PE' ? 'pe' : null;
        if (!side) { if (strike < 0) spot = x.ltp ?? x.fp ?? null; continue; } // the first row is the index itself
        if (!Number.isFinite(strike)) continue;
        const row = strikes.get(strike) || { strike, ce: null, pe: null }, ltp = x.ltp || 0;
        // OI and volume come in units; the app (like NSE's chain) counts contracts.
        row[side] = { oi: Math.round((x.oi || 0) / lot), chgOi: Math.round((x.oich || 0) / lot), vol: Math.round((x.volume || 0) / lot), iv: x.greeks?.iv || 0, ltp, chg: x.ltpch || 0, pchg: x.ltpchp || 0, bid: x.bid || 0, ask: x.ask || 0, bidQty: 0, askQty: 0, id: x.symbol, prevClose: +(ltp - (x.ltpch || 0)).toFixed(2), lot };
        strikes.set(strike, row);
      }
      const rows = [...strikes.values()].sort((a, b) => a.strike - b.strike);
      if (!rows.length) throw this.fail(`returned an empty chain for ${symbol} ${expiryISO}`);
      return { symbol, expiry: expiryISO, spot, timestamp: this.stampOf(j, expiryISO), rows: fillIv(rows, spot, expiryISO), lot };
    }, this.nseFor(symbol, () => this.nse.chain(symbol, expiryISO)));
  }
  // At most 100 days a call for minutes and 366 for days. cont_flag asks for a continuous series across expiries, which is
  // right for an index and wrong for one option contract.
  async candles(symbol, resolution, from, to) {
    // range_to runs to the end of that IST day, so today's bars are included. Daily bars are stamped at midnight UTC.
    const j = await this.get('/data/history', { symbol, resolution, date_format: 0, range_from: epoch(from), range_to: epoch(to) + 86399, cont_flag: /-INDEX$/.test(symbol) ? 1 : 0, oi_flag: 1 }, resolution === '1D' ? 10 * 60e3 : 30000);
    return tidy((j.candles || []).map(([t, o, h, l, c, v]) => ({ t: fromEpoch(t), o, h, l, c, v })), resolution === '1D');
  }
  async intraday(symbol) {
    return this.either(async () => {
      const points = lastSession(await this.candles(SYMBOLS[symbol], '1', daysAgo(4), istDay()));
      if (!points.length) throw this.fail(`returned no minute prices for ${symbol}`);
      const q = (await this.quotes(Object.values(SYMBOLS))).get(SYMBOLS[symbol]); return { prevClose: q?.prev_close_price ?? null, points: points.map((p) => ({ t: p.t, v: p.c })) };
    }, this.nseFor(symbol, () => this.nse.intraday(symbol)));
  }
  async daily(symbol, days = 365) {
    return this.either(async () => {
      const rows = new Map();
      for (let back = 0; back < days; back += 365) {
        for (const x of await this.candles(SYMBOLS[symbol], '1D', daysAgo(Math.min(days, back + 364)), daysAgo(back))) { const date = new Date(x.t * 1000).toISOString().slice(0, 10); rows.set(date, { date, o: x.o, h: x.h, l: x.l, c: x.c }); }
      }
      if (!rows.size) throw this.fail(`returned no daily history for ${symbol}`);
      return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date));
    }, this.nseFor(symbol, () => this.nse.daily(symbol, days)));
  }
  async optionIntraday(id) {
    if (!/^(NSE|BSE):/.test(String(id || ''))) return this.nse.optionIntraday(id);
    this.need();
    const [bars, q] = await Promise.all([this.candles(id, '1', daysAgo(4), istDay()), this.quotes([id])]), points = lastSession(bars);
    return { prevClose: q.get(id)?.prev_close_price ?? null, points: points.map((p) => ({ t: p.t, v: p.c })) };
  }
  async optionCandles(id, range = '1D') {
    const sets = { '1D': ['1', 4], '5D': ['5', 8], '1M': ['60', 32], life: ['1D', 364] };
    const [resolution, days] = sets[range] || sets['1D'];
    if (!/^(NSE|BSE):/.test(String(id || ''))) throw new Error('Pick an active FYERS option contract.');
    this.need();
    let candles = await this.candles(id, resolution, daysAgo(days), istDay());
    if (range === '1D') candles = lastSession(candles);
    return { candles, interval: resolution === '1D' ? '1day' : `${resolution}minute` };
  }
  async expiredExpiries(symbol) {
    return this.either(async () => {
      const underlying = SYMBOLS[symbol];
      if (!underlying || symbol === 'INDIAVIX') throw this.fail(`has no expired options for ${symbol}`);
      const end = new Date(), start = new Date(Date.now() - 2 * 365 * 864e5), out = new Set();
      for (let from = start; from <= end;) {
        const to = new Date(Math.min(end.getTime(), from.getTime() + 365 * 864e5));
        const j = await this.get('/data/history/fno/expired/expiry-dates', {
          symbol: underlying, range_from: from.toISOString().slice(0, 10), range_to: to.toISOString().slice(0, 10), date_format: 1,
        }, 6 * 3600e3);
        for (const d of j.data?.expiry_dates?.options || []) if (d < end.toISOString().slice(0, 10)) out.add(d);
        from = new Date(to.getTime() + 864e5);
      }
      return [...out].sort().reverse();
    }, async () => { throw new Error('Expired options need the FYERS connection.'); });
  }
  async expiredContracts(symbol, expiry) {
    const underlying = SYMBOLS[symbol];
    if (!underlying || !/^\d{4}-\d{2}-\d{2}$/.test(expiry || '')) throw new Error('Pick a valid expired index expiry.');
    this.need();
    const j = await this.get('/data/history/fno/expired/underlying-symbols', { symbol: underlying, expiry_date: expiry }, 24 * 3600e3);
    return (j.data?.contracts?.options || []).flatMap((contract) => { const m = contractParts(symbol, contract); return m ? [{ symbol: String(contract), ...m }] : []; });
  }
  async expiredCandles(contract, expiry, range = 'week') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry || '') || !/^(NSE|BSE):[A-Z0-9_-]+$/.test(String(contract || ''))) throw new Error('Pick an expired FYERS contract.');
    this.need();
    const sets = { day: ['1', 1], week: ['5', 7], life: ['60', 45] };
    const [resolution, days] = sets[range] || sets.week;
    const end = new Date(`${expiry}T23:59:00+05:30`), from = new Date(end.getTime() - days * 864e5);
    const j = await this.get('/data/history/fno/expired/historical-data', {
      symbol: contract, resolution, date_format: 1, range_from: from.toISOString().slice(0, 10), range_to: expiry,
      include_oi: 1, include_greeks: 1,
    }, 24 * 3600e3);
    const columns = j.columns || [], oi = columns.indexOf('open_interest');
    const candles = tidy((j.candles || []).map((c) => ({ t: fromEpoch(c[0]), o: c[1], h: c[2], l: c[3], c: c[4], v: c[5], oi: oi >= 0 ? c[oi] : null })));
    return { candles, interval: `${resolution}minute` };
  }
  // This adapter intentionally exposes market data only; the app never sends broker orders.
}
