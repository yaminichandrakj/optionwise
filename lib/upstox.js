// Read-only Upstox market-data adapter for the shared live-provider interface.
// Docs checked 24 Dec 2026: upstox.com/developer/api-documentation (option chain and contracts, full market quote v2,
// historical and intraday candles v3, analytics token, rate limits, error codes). The person pastes one token: the free
// read-only Analytics Token (a year) or a normal access token (ends at 03:30 IST). Neither needs a static IP for market data.
import { INDICES, VIX_NAME } from './config.js';
import { NseProvider } from './nse.js';
import { BrokerAdapter, Pacer, fillIv, istDay, indexStamp, nseStamp } from './adapter.js';
import { wallClock, tidy, lastSession, isoDay } from './bars.js';

const BASE = 'https://api.upstox.com';
// Exactly as in Upstox's instrument files (assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz and BSE.json.gz).
const SYMBOLS = {
  NIFTY: 'NSE_INDEX|Nifty 50', BANKNIFTY: 'NSE_INDEX|Nifty Bank', FINNIFTY: 'NSE_INDEX|Nifty Fin Service',
  MIDCPNIFTY: 'NSE_INDEX|NIFTY MID SELECT', NIFTYNXT50: 'NSE_INDEX|Nifty Next 50', INDIAVIX: 'NSE_INDEX|India VIX',
  SENSEX: 'BSE_INDEX|SENSEX', BANKEX: 'BSE_INDEX|BANKEX',
};
const LIMITS = { perSecond: 20, perMinute: 450 }; // 50 a second, 500 a minute and 2,000 per 30 minutes are allowed, per API
// Codes that mean the token itself is no good (100050 invalid token, 100016 invalid credentials, 100073 inactive app).
const AUTH_CODES = ['UDAPI100050', 'UDAPI100016', 'UDAPI100073'];
const CONTRACT = /^[NB]SE_FO\|\d+$/;
const daysAgo = (n) => istDay(Date.now() - n * 864e5);

export class UpstoxProvider extends BrokerAdapter {
  constructor(fallback = new NseProvider(), secret = null, opts = {}) {
    super({ id: 'upstox', label: 'Upstox', tokenPage: 'https://account.upstox.com/developer/apps',
      expiredHelp: 'your token has expired or was revoked. A normal access token ends at 3:30 AM; an Analytics Token lasts a year. Open the Data button and paste a new one',
      capabilities: { indexOptions: true, bseIndexOptions: true, stockOptions: false, expiredOptions: false, optionCandles: true, stream: false } }, fallback, secret);
    this.pacer = new Pacer({ ...LIMITS, ...opts.limits });
    const token = secret?.load(); if (token) this.config = { token };
  }
  get token() { return this.config?.token || null; }
  serialize() { return this.config.token; }
  async setToken(token) {
    token = String(token || '').trim().replace(/^Bearer\s+/i, '');
    if (!/^[\w.\-=+/]{24,4096}$/.test(token)) throw new Error('Paste the whole token from the Upstox Developer Apps page.');
    return this.adopt({ token }, async () => {
      if (!(this.quote(await this.quotes([SYMBOLS.NIFTY], 0), SYMBOLS.NIFTY)?.last > 0)) throw this.fail('accepted the token but returned no NIFTY price');
    });
  }
  async get(route, params = {}, ttl = 0) {
    const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
    if (!this.usable()) throw new Error('Connect your Upstox account first.');
    const key = `${route}?${query}`;
    return this.cached(key, ttl, this.pacer, async () => {
      const res = await this.http(`${BASE}${key}`, { headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' } });
      if (res.status === 429) { this.pacer.slowDown(); throw this.fail('the request limit was reached; prices resume in a minute', { limit: true }); }
      const j = await this.json(res);
      if (res.ok && j.status !== 'error') return j;
      const first = j.errors?.[0], code = first?.errorCode || first?.error_code, why = first?.message || j.message || j.error || `answered ${res.status}`;
      // UDAPI1149: needs Upstox Plus. UDAPI100067: not allowed with an Analytics Token. Neither is a bad token, so live data goes on.
      if (code === 'UDAPI1149') throw this.fail('this needs the Upstox Plus plan', { plus: true });
      if (code === 'UDAPI100067') throw this.fail('this is not available with an Analytics Token; use a normal access token for it', { plus: true });
      if (res.status === 401 || AUTH_CODES.includes(code)) throw this.refused(why);
      throw this.fail(why);
    });
  }
  async quotes(keys, ttl = 2500) { return (await this.get('/v2/market-quote/quotes', { instrument_key: keys.join(',') }, ttl)).data || {}; }
  // Answers are keyed "NSE_INDEX:Nifty 50" and carry the key asked for in instrument_token. ohlc.close is the latest close, which
  // is today's price while the market is open, so yesterday's close is the last price less net_change (the change from it).
  quote(data, key) {
    const q = Object.values(data).find((x) => x.instrument_token === key) || data[key.replace('|', ':')] || data[key];
    if (!q) return null;
    const o = q.ohlc || {}, last = Number(q.last_price), change = q.net_change == null ? null : Number(q.net_change), prev = change == null ? null : +(last - change).toFixed(2);
    return { last, change: change == null ? null : +change.toFixed(2), pct: prev ? +((change / prev) * 100).toFixed(2) : null, open: o.open, high: o.high, low: o.low, prevClose: prev };
  }
  async indices() {
    return this.either(async () => {
      const data = await this.quotes(Object.values(SYMBOLS));
      const indices = Object.entries(INDICES).filter(([s]) => SYMBOLS[s]).map(([symbol, cfg]) => ({ symbol, ...cfg, ...this.quote(data, SYMBOLS[symbol]) })).filter((x) => x.last > 0);
      if (!indices.length) throw this.fail('returned no index prices');
      const v = this.quote(data, SYMBOLS.INDIAVIX);
      return { indices, vix: v?.last > 0 ? { symbol: 'INDIAVIX', name: VIX_NAME, short: 'INDIA VIX', ...v } : null, asOf: indexStamp() };
    }, () => this.nse.indices());
  }
  async contracts(symbol, expiry = null) {
    const key = SYMBOLS[symbol]; if (!key || symbol === 'INDIAVIX') throw this.fail(`has no ${symbol} options in this app`);
    return (await this.get('/v2/option/contract', { instrument_key: key, expiry_date: expiry }, 30 * 60e3)).data || [];
  }
  async expiries(symbol) {
    return this.either(async () => {
      const list = [...new Set((await this.contracts(symbol)).map((x) => x.expiry))].filter(Boolean).sort();
      if (!list.length) throw this.fail(`returned no expiries for ${symbol}`); return list;
    }, this.nseFor(symbol, () => this.nse.expiries(symbol)));
  }
  async chain(symbol, expiry) {
    return this.either(async () => {
      const [j, contracts] = await Promise.all([
        this.get('/v2/option/chain', { instrument_key: SYMBOLS[symbol], expiry_date: expiry }, 2500),
        this.contracts(symbol, expiry),
      ]);
      // Lots belong to contracts: during an exchange revision one expiry can hold two sizes.
      const lots = new Map(contracts.map((c) => [c.instrument_key, Number(c.lot_size)])), usual = Number(contracts[0]?.lot_size || INDICES[symbol]?.lot || 1), rows = (j.data || []).map((x) => {
        const side = (o) => {
          if (!o) return null;
          const m = o.market_data || {}, g = o.option_greeks || {}, oi = Number(m.oi || 0), previousOi = Number(m.prev_oi || 0), lot = lots.get(o.instrument_key) || usual, ltp = Number(m.ltp || 0), prev = Number(m.close_price || 0);
          return { oi: Math.round(oi / lot), chgOi: Math.round((oi - previousOi) / lot), vol: Math.round(Number(m.volume || 0) / lot), iv: Number(g.iv || 0), ltp,
            chg: prev ? +(ltp - prev).toFixed(2) : 0, pchg: prev ? +((ltp / prev - 1) * 100).toFixed(2) : 0,
            bid: Number(m.bid_price || 0), ask: Number(m.ask_price || 0), bidQty: Number(m.bid_qty || 0), askQty: Number(m.ask_qty || 0), id: o.instrument_key, prevClose: prev, lot,
            delta: g.delta, gamma: g.gamma, theta: g.theta, vega: g.vega };
        };
        return { strike: Number(x.strike_price), ce: side(x.call_options), pe: side(x.put_options) };
      }).filter((x) => Number.isFinite(x.strike)).sort((a, b) => a.strike - b.strike);
      if (!rows.length) throw this.fail(`returned an empty chain for ${symbol} ${expiry}`);
      const spot = j.data[0]?.underlying_spot_price ?? null;
      return { symbol, expiry, spot, timestamp: nseStamp(Date.now(), { expiry }), rows: fillIv(rows, spot, expiry), lot: usual };
    }, this.nseFor(symbol, () => this.nse.chain(symbol, expiry)));
  }
  async candles(key, unit, interval, from, to, intraday = false) {
    const encoded = encodeURIComponent(key);
    const route = intraday ? `/v3/historical-candle/intraday/${encoded}/${unit}/${interval}` : `/v3/historical-candle/${encoded}/${unit}/${interval}/${to}/${from}`;
    // Upstox lists candles newest first, with +05:30 timestamps.
    const j = await this.get(route, {}, unit === 'days' ? 10 * 60e3 : 10000), raw = j.data?.candles || [];
    return tidy(raw.map(([t, o, h, l, c, v]) => ({ t: wallClock(t), o, h, l, c, v })), unit === 'days');
  }
  async intraday(symbol) {
    return this.either(async () => {
      const key = SYMBOLS[symbol], [today, data] = await Promise.all([this.candles(key, 'minutes', 1, null, null, true), this.quotes(Object.values(SYMBOLS))]);
      // Before the open and on holidays there are no candles for today: show the last session.
      const points = today.length ? today : lastSession(await this.candles(key, 'minutes', 1, daysAgo(5), istDay()));
      if (!points.length) throw this.fail(`returned no minute prices for ${symbol}`);
      return { prevClose: this.quote(data, SYMBOLS[symbol])?.prevClose ?? null, points: points.map((p) => ({ t: p.t, v: p.c })) };
    }, this.nseFor(symbol, () => this.nse.intraday(symbol)));
  }
  async daily(symbol, days = 365) {
    return this.either(async () => {
      const end = new Date(), rows = new Map();
      for (let back = 0; back < days; back += 3650) {
        const to = new Date(end.getTime() - back * 864e5), from = new Date(end.getTime() - Math.min(days, back + 3650) * 864e5);
        const candles = await this.candles(SYMBOLS[symbol], 'days', 1, istDay(from.getTime()), istDay(to.getTime()));
        for (const p of candles) rows.set(p.t, { date: isoDay(p.t), o: p.o, h: p.h, l: p.l, c: p.c });
      }
      if (!rows.size) throw this.fail(`returned no daily history for ${symbol}`);
      return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date));
    }, this.nseFor(symbol, () => this.nse.daily(symbol, days)));
  }
  async optionIntraday(key) {
    if (!CONTRACT.test(String(key || ''))) return this.nse.optionIntraday(key);
    this.need();
    const [points, data] = await Promise.all([this.candles(key, 'minutes', 1, null, null, true), this.quotes([key])]);
    return { prevClose: this.quote(data, key)?.prevClose ?? null, points: points.map((p) => ({ t: p.t, v: p.c })) };
  }
  async optionCandles(key, range = '1D') {
    const sets = { '1D': ['minutes', 1, 4], '5D': ['minutes', 5, 8], '1M': ['hours', 1, 32], life: ['days', 1, 365] };
    if (!CONTRACT.test(String(key || ''))) throw new Error('Pick an active Upstox option contract.');
    this.need();
    const [unit, interval, days] = sets[range] || sets['1D'], to = new Date(), from = new Date(Date.now() - days * 864e5);
    // Historical candles stop at yesterday, so 1D reads today's intraday bars and falls back to the last session.
    let candles = range === '1D' ? await this.candles(key, unit, interval, null, null, true) : [];
    if (!candles.length) candles = await this.candles(key, unit, interval, istDay(from.getTime()), istDay(to.getTime()));
    if (range === '1D') candles = lastSession(candles);
    return { candles, interval: unit === 'days' ? '1day' : unit === 'hours' ? `${interval * 60}minute` : `${interval}minute` };
  }
  // Minute history for replay downloads (see lib/replay/minutes.js). Expired contracts need Upstox Plus and cover the
  // last six months of expiries; one contract per call, paced to about one call a second (Upstox allows 2,000 per
  // 30 minutes). Index minutes (no Plus needed) go back to January 2022, a month per call.
  minuteHistory() {
    const p = this, istDay = (ms) => new Date(ms + 19800e3).toISOString().slice(0, 10);
    const get = async (route, params) => {
      const wait = (p.historyAt || 0) + 1000 - Date.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      p.historyAt = Date.now();
      try { return await p.get(route, params); }
      catch (e) { if (e.plus) throw Object.assign(new Error('Upstox expired-contract history needs the Upstox Plus plan.'), { auth: true }); throw e; }
    };
    const bars = (raw) => raw.map(([t, o, h, l, c, v]) => ({ ts: wallClock(t) - 19800, o, h, l, c, v })).filter((x) => Number.isFinite(x.ts));
    return {
      name: 'Upstox', indexFrom: '2022-01-03', optionsFrom: istDay(Date.now() - 182 * 864e5), batch: 1, window: 40 * 864e5,
      async indexBars(sym, a, b) {
        if (!SYMBOLS[sym]) return [];
        const j = await get(`/v3/historical-candle/${encodeURIComponent(SYMBOLS[sym])}/minutes/1/${istDay(b - 1)}/${istDay(a)}`);
        return bars(j.data?.candles || []).map(({ ts, o, h, l, c }) => ({ ts, o, h, l, c }));
      },
      async expiries(sym, from, to) {
        const j = await get('/v2/expired-instruments/expiries', { instrument_key: SYMBOLS[sym] });
        return (j.data || []).filter((e) => e >= from && e <= to);
      },
      async contracts(sym, expiry) {
        const j = await get('/v2/expired-instruments/option/contract', { instrument_key: SYMBOLS[sym], expiry_date: expiry });
        return (j.data || []).filter((x) => x.instrument_type === 'CE' || x.instrument_type === 'PE').map((x) => ({ name: x.instrument_key, strike: Number(x.strike_price), type: x.instrument_type }));
      },
      async optionBars([name], expiry, a, b) {
        const j = await get(`/v2/expired-instruments/historical-candle/${encodeURIComponent(name)}/1minute/${istDay(b - 1)}/${istDay(a)}`);
        return { [name]: bars(j.data?.candles || []).map(({ ts, c, v }) => ({ ts, c, v })) };
      },
    };
  }
  // Expired-contract charts in the Option chain tab are not offered (Upstox Plus); replay downloads use minuteHistory().
  async expiredExpiries() { throw new Error('Upstox expired-option history requires its Plus subscription.'); }
  async expiredContracts() { throw new Error('Upstox expired-option history requires its Plus subscription.'); }
  async expiredCandles() { throw new Error('Upstox expired-option history requires its Plus subscription.'); }
}
