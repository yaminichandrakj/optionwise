// Read-only Angel One SmartAPI adapter. No order or portfolio API is called.
// Ground truth, checked 24 Dec 2026: smartapi.angelone.in/docs (User, Instruments, MarketData, Historical, OptionGreeks,
// RateLimit, Exceptions), Angel's SDK (github.com/angel-one/smartapi-python) and the live scrip master.
import os from 'node:os';
import { INDICES, VIX_NAME, lotForExpiry } from './config.js';
import { NseProvider } from './nse.js';
import { BrokerAdapter, Pacer, fillIv, istDay, jwtExpiry, nextIst, indexStamp, nseStamp, num } from './adapter.js';
import { wallClock, tidy, lastSession, isoDay } from './bars.js';

const BASE = 'https://apiconnect.angelone.in/rest';
// The old angelbroking.com address still answers but often cuts the ~40 MB file short, so it is only the second try.
const MASTER_URLS = ['https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json', 'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json'];
// F&O names in the master, which are also the names of the index rows there (symbol "Nifty 50", name "NIFTY").
const EXCHANGE = { NIFTY: 'NFO', BANKNIFTY: 'NFO', FINNIFTY: 'NFO', MIDCPNIFTY: 'NFO', NIFTYNXT50: 'NFO', SENSEX: 'BFO', BANKEX: 'BFO' };
const INDEX_NAMES = { NIFTY: 'NIFTY', BANKNIFTY: 'BANKNIFTY', FINNIFTY: 'FINNIFTY', MIDCPNIFTY: 'MIDCPNIFTY', NIFTYNXT50: 'NIFTYNXT50', SENSEX: 'SENSEX', BANKEX: 'BANKEX', INDIAVIX: 'INDIA VIX' };
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const compactDate = (iso) => `${iso.slice(8, 10)}${MONTHS[Number(iso.slice(5, 7)) - 1]}${iso.slice(0, 4)}`;
const isoDate = (v) => { const m = /^(\d{2})([A-Z]{3})(\d{4})$/.exec(String(v || '').toUpperCase()), i = m ? MONTHS.indexOf(m[2]) : -1; return i < 0 ? '' : `${m[3]}-${String(i + 1).padStart(2, '0')}-${m[1]}`; };
const adapters = () => Object.values(os.networkInterfaces()).flat().filter((n) => n && !n.internal);
const localAddress = () => adapters().find((n) => n.family === 'IPv4')?.address || '127.0.0.1';
const deviceMac = () => adapters().find((n) => n.mac && n.mac !== '00:00:00:00:00:00')?.mac || '00:00:00:00:00:00';
// AG8001-8003 are token errors, AB8050/8051 refresh-token errors, AB1010/1011 an ended session (docs: Exceptions).
const AUTH_CODES = ['AG8001', 'AG8002', 'AG8003', 'AB8050', 'AB8051', 'AB1010', 'AB1011'];

// From 170,000 rows, keep the index rows and index options this app uses: { index: { NIFTY: {token, exchange} }, options: { NIFTY: Map(iso -> [{ token, strike, type, lot }]) } }.
export function parseMaster(rows) {
  const out = { index: {}, options: Object.fromEntries(Object.keys(EXCHANGE).map((s) => [s, new Map()])) };
  const bySymbol = new Map(Object.entries(INDEX_NAMES).map(([s, name]) => [name, s]));
  for (const x of rows) {
    if (x.instrumenttype === 'AMXIDX') {
      const s = bySymbol.get(String(x.name).toUpperCase());
      if (s && x.exch_seg === (EXCHANGE[s] === 'BFO' ? 'BSE' : 'NSE')) out.index[s] ||= { token: String(x.token), exchange: x.exch_seg };
    } else if (x.instrumenttype === 'OPTIDX' && EXCHANGE[x.name] === x.exch_seg) {
      const type = String(x.symbol).slice(-2), expiry = isoDate(x.expiry), strike = num(x.strike) / 100; // strikes are in paise
      if (!expiry || !(strike > 0) || (type !== 'CE' && type !== 'PE')) continue;
      const by = out.options[x.name]; if (!by.has(expiry)) by.set(expiry, []);
      by.get(expiry).push({ token: String(x.token), strike, type, lot: num(x.lotsize) });
    }
  }
  return out;
}

export class AngelOneProvider extends BrokerAdapter {
  constructor(fallback = new NseProvider(), secret = null, opts = {}) {
    super({ id: 'angelone', label: 'Angel One', tokenPage: 'https://smartapi.angelone.in/',
      expiredHelp: 'your session has ended. Angel One ends it at midnight every day: open the Data button and enter your PIN and a fresh six-digit code',
      capabilities: { indexOptions: true, bseIndexOptions: true, stockOptions: false, expiredOptions: false, optionCandles: true, stream: false } }, fallback, secret);
    // Limits count per kind of request: quotes 1 a second (50 instruments each), candles 2 a second and 40 a minute, Greeks 1 a second.
    const pace = (l) => new Pacer({ ...l, ...opts.limits });
    this.pacers = { quote: pace({ perSecond: 0.95, perMinute: 55 }), candle: pace({ perSecond: 1.8, perMinute: 38 }), greek: pace({ perSecond: 0.9 }), user: pace({ perSecond: 1 }) };
    this.master = null;
    try { this.config = JSON.parse(secret?.load() || 'null'); } catch {}
  }
  get token() { return this.config?.jwtToken || null; }
  usable() { return Boolean(this.config?.apiKey && this.config?.jwtToken); }
  savedFields() { return ['apiKey', 'clientCode'].filter((k) => this.config?.[k]); }
  expiresAt() { const ends = [jwtExpiry(this.token), this.config?.savedAt ? nextIst(0, 0, this.config.savedAt) : null].filter(Boolean); return ends.length ? Math.min(...ends) : null; }
  headers(config = this.config) {
    return { ...(config?.jwtToken ? { Authorization: `Bearer ${config.jwtToken}` } : {}), 'Content-Type': 'application/json', Accept: 'application/json', 'X-UserType': 'USER', 'X-SourceID': 'WEB',
      'X-ClientLocalIP': localAddress(), 'X-ClientPublicIP': config?.publicIP || '127.0.0.1', 'X-MACAddress': deviceMac(), 'X-PrivateKey': config?.apiKey || '' };
  }
  async request(method, route, body, config = this.config, extra) {
    const res = await this.http(`${BASE}${route}`, { method, headers: this.headers(config), ...(method === 'POST' ? { body: JSON.stringify(body || {}) } : {}) }, 20000);
    const text = await res.text(); let j = null; try { j = JSON.parse(text); } catch {}
    // Too many requests is a 403 with "Access denied because of exceeding access rate", not a refused login.
    if (res.status === 429 || /exceeding (access )?rate/i.test(j?.message || text)) { throw this.fail('the request limit was reached; prices resume in a few seconds', { limit: true }); }
    if (!j) throw this.fail(`sent something that is not data (HTTP ${res.status}${/rejected/i.test(text) ? ', request rejected' : ''}).`);
    // Failures come as { status: false, errorcode } or { success: false, errorCode }, mostly with HTTP 200.
    if (res.ok && j.status !== false && j.success !== false) return j;
    const code = j.errorcode || j.errorCode || '', why = j.message || `answered ${res.status}`;
    if (res.status === 401 || AUTH_CODES.includes(code)) throw this.refused(why);
    throw this.fail(`${this.scrub(why, extra)}${code ? ` (${code})` : ''}`, { code });
  }
  async call(route, body, kind, ttl = 0) {
    if (!this.usable()) throw new Error('Connect your Angel One account first.');
    return this.cached(`${route}:${JSON.stringify(body || {})}`, ttl, this.pacers[kind], () => this.request('POST', route, body));
  }
  // PIN and code are used for this one login and never saved. Blank API key and client code mean the saved ones.
  async setCredentials({ apiKey, clientCode, pin, totp } = {}) {
    apiKey = String(apiKey || '').trim() || this.config?.apiKey || ''; clientCode = (String(clientCode || '').trim() || this.config?.clientCode || '').toUpperCase(); pin = String(pin || '').trim(); totp = String(totp || '').replace(/\s/g, '');
    if (!/^\S{4,128}$/.test(apiKey)) throw new Error('Enter the API Key of your SmartAPI app.');
    if (!/^[A-Z0-9_-]{4,32}$/.test(clientCode)) throw new Error('Enter your Angel One client code, for example A123456.');
    if (!/^\d{4,6}$/.test(pin)) throw new Error('Enter the PIN you use to log in to Angel One.');
    if (!/^\d{6}$/.test(totp)) throw new Error('Enter the six-digit code your authenticator app shows now.');
    let publicIP = '127.0.0.1'; try { publicIP = (await (await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(5000) })).json()).ip || publicIP; } catch {}
    let d;
    try { d = (await this.request('POST', '/auth/angelbroking/user/v1/loginByPassword', { clientcode: clientCode, password: pin, totp }, { apiKey, publicIP }, [apiKey, clientCode, pin, totp])).data || {}; }
    catch (e) {
      const why = this.scrub(e.said || e.message.replace(`${this.label}: `, ''), [apiKey, clientCode, pin, totp]);
      throw new Error(e.auth || e.code ? `Angel One did not accept these details: ${why}. The six-digit code changes every 30 seconds, so use a fresh one.` : `Angel One could not be checked: ${why}`);
    }
    if (!d.jwtToken) throw new Error('Angel One accepted the login but sent no session. Try again with a fresh code.');
    return this.adopt({ apiKey, clientCode, jwtToken: d.jwtToken.replace(/^Bearer\s+/i, ''), refreshToken: d.refreshToken || '', publicIP, savedAt: Date.now() }, () => this.request('GET', '/secure/angelbroking/user/v1/getProfile'), [pin, totp]);
  }

  async instruments() {
    if (this.master?.day === istDay()) return this.master.data;
    this.loading ||= (async () => {
      let why = '';
      for (const url of MASTER_URLS) {
        try {
          const res = await this.http(url, { headers: { Accept: 'application/json' } }, 120e3);
          if (!res.ok) { why = `HTTP ${res.status}`; continue; }
          const rows = JSON.parse(await res.text()), data = Array.isArray(rows) ? parseMaster(rows) : null; // a file cut short does not parse
          if (data?.index.NIFTY && data.options.NIFTY.size) { this.master = { day: istDay(), data }; return data; }
          why = 'it lists no NIFTY options';
        } catch (e) { why = e instanceof SyntaxError ? 'the download was cut short' : e.message; }
      }
      if (this.master) return this.master.data; // yesterday's list still names most contracts
      throw this.fail(`could not load the contract list: ${why}`);
    })().finally(() => { this.loading = null; });
    return this.loading;
  }
  async index(symbol) { const x = (await this.instruments()).index[symbol]; if (!x) throw this.fail(`has no index called ${symbol}`); return x; }
  // FULL quotes for up to 50 instruments: { NFO: [tokens] }. Returns Map(token -> quote); tokens it could not fetch are left out.
  async marketQuotes(exchangeTokens, ttl = 4000) {
    const j = await this.call('/secure/angelbroking/market/v1/quote', { mode: 'FULL', exchangeTokens }, 'quote', ttl);
    return new Map((j.data?.fetched || []).map((q) => [String(q.symbolToken), q]));
  }
  // Every index in one call, shared by the header, the charts and the chains' spot price.
  async indexQuotes() {
    const { index } = await this.instruments(), ask = {};
    for (const x of Object.values(index)) (ask[x.exchange] ||= []).push(x.token);
    const got = await this.marketQuotes(ask);
    return Object.fromEntries(Object.entries(index).filter(([, x]) => num(got.get(x.token)?.ltp) > 0).map(([s, x]) => [s, got.get(x.token)]));
  }
  async indices() {
    return this.either(async () => {
      const q = await this.indexQuotes(), fields = (x) => ({ last: num(x.ltp), change: num(x.netChange), pct: num(x.percentChange), open: num(x.open), high: num(x.high), low: num(x.low), prevClose: num(x.close) || null, yearHigh: x['52WeekHigh'], yearLow: x['52WeekLow'] });
      const indices = Object.entries(INDICES).filter(([s]) => q[s]).map(([symbol, cfg]) => ({ symbol, ...cfg, ...fields(q[symbol]) }));
      if (!indices.length) throw this.fail('returned no index prices');
      return { indices, vix: q.INDIAVIX ? { symbol: 'INDIAVIX', name: VIX_NAME, short: 'INDIA VIX', ...fields(q.INDIAVIX) } : null, asOf: indexStamp() };
    }, () => this.nse.indices());
  }
  async expiries(symbol) {
    return this.either(async () => {
      if (!EXCHANGE[symbol]) throw this.fail(`has no ${symbol} options in this app`);
      const list = [...(await this.instruments()).options[symbol].keys()].filter((d) => d >= istDay()).sort();
      if (!list.length) throw this.fail(`lists no expiries for ${symbol}`); return list;
    }, this.nseFor(symbol, () => this.nse.expiries(symbol)));
  }
  async chain(symbol, expiry) {
    return this.either(async () => {
      const exchange = EXCHANGE[symbol]; if (!exchange) throw this.fail(`has no ${symbol} options in this app`);
      const contracts = (await this.instruments()).options[symbol].get(expiry); if (!contracts?.length) throw this.fail(`has no ${symbol} contracts for ${expiry}`);
      let spot = 0; try { spot = num((await this.indexQuotes())[symbol]?.ltp); } catch (e) { if (e.auth) throw e; }
      if (!spot) try { spot = num((await this.nse.indices()).indices.find((i) => i.symbol === symbol)?.last); } catch {}
      if (!spot) throw this.fail(`has no ${symbol} price to centre the chain on`);
      // The 50 strikes nearest the index, as calls and puts: two calls of 50.
      const strikes = [...new Set(contracts.map((x) => x.strike))].sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot)).slice(0, 50), keep = new Set(strikes), picked = contracts.filter((x) => keep.has(x.strike));
      const greekCall = this.call('/secure/angelbroking/marketData/v1/optionGreek', { name: symbol, expirydate: compactDate(expiry) }, 'greek', 30e3).catch((e) => { if (e.auth) throw e; return { data: [] }; }); // closed market: "No Data Available"
      const quoted = new Map();
      for (let i = 0; i < picked.length; i += 50) for (const [k, q] of await this.marketQuotes({ [exchange]: picked.slice(i, i + 50).map((x) => x.token) })) quoted.set(k, q);
      if (!quoted.size) throw this.fail(`returned no prices for ${symbol} ${expiry}`);
      const greeks = new Map(((await greekCall).data || []).map((g) => [`${num(g.strikePrice)}:${g.optionType}`, g])), rows = new Map();
      for (const x of picked) {
        const q = quoted.get(x.token), g = greeks.get(`${x.strike}:${x.type}`) || {}, lot = x.lot || lotForExpiry(symbol, expiry);
        const row = rows.get(x.strike) || { strike: x.strike, ce: null, pe: null }, ltp = num(q?.ltp), prev = num(q?.close), buy = q?.depth?.buy?.[0], sell = q?.depth?.sell?.[0];
        // chgOi is null (shown as a dash): Angel One sends today's open interest but not yesterday's.
        row[x.type.toLowerCase()] = { oi: Math.round(num(q?.opnInterest) / lot), chgOi: null, vol: Math.round(num(q?.tradeVolume) / lot), iv: num(g.impliedVolatility), ltp, chg: num(q?.netChange), pchg: num(q?.percentChange),
          bid: num(buy?.price), ask: num(sell?.price), bidQty: num(buy?.quantity), askQty: num(sell?.quantity), id: `ANGEL|${exchange}|${x.token}`, prevClose: prev, lot,
          delta: num(g.delta), gamma: num(g.gamma), theta: num(g.theta), vega: num(g.vega) };
        rows.set(x.strike, row);
      }
      const result = [...rows.values()].sort((a, b) => a.strike - b.strike);
      return { symbol, expiry, spot, timestamp: nseStamp(Date.now(), { expiry }), rows: fillIv(result, spot, expiry), lot: picked[0].lot || lotForExpiry(symbol, expiry) };
    }, this.nseFor(symbol, () => this.nse.chain(symbol, expiry)));
  }
  // Candles between two IST days, both included. Days one request may cover: 30 (1 minute), 100 (5), 400 (hour), 2,000 (day).
  async candleRows(exchange, token, interval, days) {
    const max = { ONE_MINUTE: 30, FIVE_MINUTE: 100, ONE_HOUR: 400, ONE_DAY: 2000 }[interval], rows = [];
    for (let back = 0; back < days; back += max) {
      const day = (n) => istDay(Date.now() - n * 864e5);
      const j = await this.call('/secure/angelbroking/historical/v1/getCandleData', { exchange, symboltoken: String(token), interval, fromdate: `${day(Math.min(days, back + max) - 1)} 00:00`, todate: `${day(back)} 23:59` }, 'candle', interval === 'ONE_DAY' ? 10 * 60e3 : 20e3);
      for (const c of j.data || []) rows.push({ t: wallClock(c[0]), o: num(c[1]), h: num(c[2]), l: num(c[3]), c: num(c[4]), v: num(c[5]), oi: null });
    }
    return tidy(rows, interval === 'ONE_DAY');
  }
  async intraday(symbol) {
    return this.either(async () => {
      const x = await this.index(symbol), points = lastSession(await this.candleRows(x.exchange, x.token, 'ONE_MINUTE', 5));
      if (!points.length) throw this.fail(`returned no minute prices for ${symbol}`);
      return { prevClose: num((await this.indexQuotes())[symbol]?.close) || null, points: points.map((p) => ({ t: p.t, v: p.c })) };
    }, this.nseFor(symbol, () => this.nse.intraday(symbol)));
  }
  async daily(symbol, days = 365) {
    return this.either(async () => {
      const x = await this.index(symbol), rows = await this.candleRows(x.exchange, x.token, 'ONE_DAY', days);
      if (!rows.length) throw this.fail(`returned no daily history for ${symbol}`);
      return rows.map((r) => ({ date: isoDay(r.t), o: r.o, h: r.h, l: r.l, c: r.c }));
    }, this.nseFor(symbol, () => this.nse.daily(symbol, days)));
  }
  async optionIntraday(id) { if (!String(id || '').startsWith('ANGEL|')) return this.nse.optionIntraday(id); const { candles } = await this.optionCandles(id, '1D'); return { prevClose: null, points: candles.map((x) => ({ t: x.t, v: x.c })) }; }
  async optionCandles(id, range = '1D') {
    const [, exchange, token] = String(id || '').split('|'); if (!['NFO', 'BFO'].includes(exchange) || !/^\d+$/.test(token || '')) throw new Error('Pick an active Angel One option contract.');
    this.need();
    const sets = { '1D': ['ONE_MINUTE', 5], '5D': ['FIVE_MINUTE', 8], '1M': ['ONE_HOUR', 32], life: ['ONE_DAY', 365] }, [interval, days] = sets[range] || sets['1D'];
    let candles = await this.candleRows(exchange, token, interval, days); if (range === '1D') candles = lastSession(candles);
    return { candles, interval: { ONE_MINUTE: '1minute', FIVE_MINUTE: '5minute', ONE_HOUR: '60minute', ONE_DAY: '1day' }[interval] };
  }
}
