// Read-only ICICI Direct Breeze data adapter. It never calls any order endpoint.
// Ground truth, checked 24 Dec 2026: api.icicidirect.com/breezeapi/documents/index.html, ICICI's own SDK
// (github.com/Idirect-Tech/Breeze-Python-SDK) and the daily Security Master file, which needs no login.
import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { INDICES, VIX_NAME, lotForExpiry } from './config.js';
import { NseProvider, nseDateToISO } from './nse.js';
import { BrokerAdapter, Pacer, fillIv, istDay, istNow, num, indexStamp } from './adapter.js';
import { unzipFirst } from './replay/bhavcopy.js';
import { wallClock, tidy, lastSession, isoDay } from './bars.js';

const BASE = 'https://api.icicidirect.com/breezeapi/api/v1';
const BASE_V2 = 'https://breezeapi.icicidirect.com/api/v2';
const MASTER_URL = 'https://directlink.icicidirect.com/NewSecurityMaster/SecurityMaster.zip';
// ICICI's own short names, as in the Security Master.
const STOCK_CODES = { NIFTY: 'NIFTY', BANKNIFTY: 'CNXBAN', FINNIFTY: 'NIFFIN', MIDCPNIFTY: 'NIFSEL', NIFTYNXT50: 'NIFNEX' };
const INDEX_CODES = { ...STOCK_CODES, INDIAVIX: 'INDVIX' };
// 100 calls a minute and 5,000 a day. A chain is two calls (calls, puts) and each index another one.
const LIMITS = { perSecond: 5, perMinute: 90, perDay: 4900, busy: 40, what: ' for Breeze' };
// Breeze reads request times as Indian wall-clock time although they end in Z: its own example asks for 09:20:00.000Z and gets 09:21 IST bars.
const wall = (ms) => istNow(ms).toISOString().replace(/\.\d{3}Z$/, '.000Z');

// Node's fetch rejects a GET body, while Breeze's v1 GET endpoints require one (it is what the checksum signs).
function getWithBody(url, payload, headers) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'http:' ? http : https).request(u, { method: 'GET', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (x) => { text += x; }); res.on('error', reject);
      res.on('end', () => resolve(new Response(text, { status: res.statusCode })));
    });
    req.setTimeout(15000, () => req.destroy(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))); req.on('error', reject); req.end(payload);
  });
}

// { symbol: Map(expiry -> lot) } from the Security Master's NSE F&O file. Columns are found by name; every value is quoted.
export function parseMaster(csv) {
  const names = csv.slice(0, csv.indexOf('\n')).split(',').map((x) => x.replace(/["\r]/g, '').trim());
  const at = Object.fromEntries(['InstrumentName', 'ShortName', 'ExpiryDate', 'LotSize'].map((k) => [k, names.indexOf(k)]));
  if (Object.values(at).includes(-1)) throw new Error('the Security Master has a new layout');
  const by = new Map(Object.entries(STOCK_CODES).map(([symbol, code]) => [code, symbol])), out = Object.fromEntries(Object.keys(STOCK_CODES).map((s) => [s, new Map()]));
  for (let i = csv.indexOf('\n') + 1; i > 0 && i < csv.length;) {
    const end = csv.indexOf('\n', i), line = csv.slice(i, end < 0 ? undefined : end); i = end < 0 ? 0 : end + 1;
    if (!line.includes('"OPTIDX"')) continue;
    const f = line.split(',').map((x) => x.replace(/["\r]/g, '').trim()), symbol = by.get(f[at.ShortName]);
    if (f[at.InstrumentName] === 'OPTIDX' && symbol && /^\d{2}-[A-Za-z]{3}-\d{4}$/.test(f[at.ExpiryDate])) out[symbol].set(nseDateToISO(f[at.ExpiryDate]), num(f[at.LotSize]));
  }
  return out;
}

export class BreezeProvider extends BrokerAdapter {
  constructor(fallback = new NseProvider(), secret = null, opts = {}) {
    super({ id: 'breeze', label: 'ICICI Breeze', tokenPage: 'https://api.icicidirect.com/apiuser/home',
      expiredHelp: 'your Breeze session has ended. Sign in again each day: open the Data button, use the sign-in link and paste the new address',
      capabilities: { indexOptions: true, bseIndexOptions: false, stockOptions: false, expiredOptions: false, optionCandles: true, stream: false, recordExpiries: 1 } }, fallback, secret);
    this.pacer = new Pacer({ ...LIMITS, ...opts.limits }); this.base = opts.base || BASE; this.baseV2 = opts.baseV2 || BASE_V2; this.master = null;
    try { this.config = JSON.parse(secret?.load() || 'null'); } catch {}
  }
  get token() { return this.config?.sessionToken || null; }
  usable() { return Boolean(this.config?.appKey && this.config?.secretKey && this.config?.sessionToken); }
  savedFields() { return ['appKey', 'secretKey'].filter((k) => this.config?.[k]); }
  expiresAt() { return null; } // ICICI does not publish when a session ends, only that a sign-in is needed again

  // apiSession: the code itself or the whole address ICICI redirects to (…?apisession=12345678). Blank keys mean the saved ones.
  async setCredentials({ appKey, secretKey, apiSession } = {}) {
    appKey = String(appKey || '').trim() || this.config?.appKey || ''; secretKey = String(secretKey || '').trim() || this.config?.secretKey || ''; apiSession = String(apiSession || '').trim();
    const inUrl = /[?&]api_?session=([^&#\s]+)/i.exec(apiSession); if (inUrl) apiSession = decodeURIComponent(inUrl[1]);
    // Keys hold symbols such as ^ # = @, so only blanks and lengths are checked.
    if (!/^\S{8,256}$/.test(appKey) || !/^\S{8,256}$/.test(secretKey)) throw new Error('Enter the App Key and Secret Key of your Breeze app.');
    if (!/^[\w=+/-]{4,512}$/.test(apiSession)) throw new Error('Paste the whole address you land on after signing in (it contains apisession=), or just that number.');
    let sessionToken;
    try {
      const j = await this.v1('/customerdetails', { SessionToken: apiSession, AppKey: appKey }, null);
      sessionToken = j.Success?.session_token;
      if (!sessionToken) throw this.fail('sent no session token');
    } catch (e) {
      const why = this.scrub(e.said || e.message.replace(`${this.label}: `, ''), [appKey, secretKey, apiSession]);
      const hint = /public key/i.test(why) ? ' The App Key was not recognised.' : /session|not available/i.test(why) ? ' The sign-in code is wrong or has been used up: sign in again and paste the new address.' : '';
      throw new Error(e.auth ? `ICICI Breeze did not accept these details: ${why}${hint}` : `ICICI Breeze could not be checked: ${why}`);
    }
    // The first signed request proves the Secret Key as well.
    return this.adopt({ appKey, secretKey, sessionToken }, async () => { if (!(num((await this.quote('NIFTY', 0))?.ltp) > 0)) throw this.fail('signed in but returned no NIFTY price'); }, [apiSession]);
  }

  // One v1 request: a GET with a JSON body. The checksum is SHA-256 over timestamp + body + secret key, so the body must be sent byte for byte as signed.
  async v1(route, body, config = this.config) {
    const payload = JSON.stringify(body || {}), timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, '.000Z');
    const headers = config ? { 'X-Checksum': `token ${createHash('sha256').update(timestamp + payload + config.secretKey).digest('hex')}`, 'X-Timestamp': timestamp, 'X-AppKey': config.appKey, 'X-SessionToken': config.sessionToken } : {};
    let res; try { res = await getWithBody(`${this.base}${route}`, payload, headers); } catch (e) { throw this.unreachable(e); }
    return this.answer(res);
  }
  async answer(res) {
    const j = await this.json(res), why = j.Error || j.error || j.Message || '';
    if (/no data found/i.test(why)) return { ...j, Success: [] }; // an empty answer, not a failure
    if (res.ok && !why && !(j.Status >= 400)) return j;
    if (res.status === 429 || /limit/i.test(why)) { this.pacer.slowDown(); throw this.fail('the request limit was reached (100 a minute, 5,000 a day)', { limit: true }); }
    // Seen on real refusals: "Public Key does not exist." and "Invalid User Details" (401); the SDK adds "Invalid session." and, for an expired one, "Resource not available."
    if (res.status === 401 || /public key|invalid session|resource not available|invalid user details|checksum/i.test(why)) throw this.refused(why || `answered ${res.status}`);
    throw this.fail(why || `answered ${res.status}`);
  }
  async api(route, body, ttl = 0) {
    if (!this.usable()) throw new Error('Connect your ICICI Breeze account first.');
    return this.cached(`${route}:${JSON.stringify(body)}`, ttl, this.pacer, () => this.v1(route, body));
  }
  async quote(symbol, ttl = 15000) {
    const j = await this.api('/quotes', { stock_code: INDEX_CODES[symbol], exchange_code: 'NSE', product_type: 'cash' }, ttl);
    return (j.Success || []).find((x) => num(x.ltp) > 0) || null;
  }
  async indices() {
    return this.either(async () => {
      const q = {}; let failed = null;
      await Promise.all(Object.keys(INDEX_CODES).map(async (s) => { try { q[s] = await this.quote(s); } catch (e) { if (e.auth) throw e; failed = e; } }));
      const fields = (x) => { const last = num(x.ltp), prev = num(x.previous_close); return { last, change: prev ? +(last - prev).toFixed(2) : 0, pct: prev ? +((last / prev - 1) * 100).toFixed(2) : num(x.ltp_percent_change), open: num(x.open), high: num(x.high), low: num(x.low), prevClose: prev || null }; };
      const indices = Object.entries(INDICES).filter(([s]) => q[s]).map(([symbol, cfg]) => ({ symbol, ...cfg, ...fields(q[symbol]) }));
      if (!indices.length) throw failed || this.fail('returned no index prices');
      return { indices, vix: q.INDIAVIX ? { symbol: 'INDIAVIX', name: VIX_NAME, short: 'INDIA VIX', ...fields(q.INDIAVIX) } : null, asOf: indexStamp() };
    }, () => this.nse.indices());
  }
  // Expiries and lots of every index contract, once a day. Breeze has no expiry-list call; the file is public.
  async contracts() {
    if (this.master?.day === istDay()) return this.master.data;
    this.loading ||= (async () => {
      const res = await this.http(MASTER_URL, {}, 90e3);
      if (!res.ok) throw this.fail(`the contract list answered ${res.status}`);
      try { this.master = { day: istDay(), data: parseMaster(unzipFirst(Buffer.from(await res.arrayBuffer()), 'FONSEScripMaster.txt').toString('utf8')) }; }
      catch (e) { throw this.fail(`could not read the contract list (${e.message})`); }
      return this.master.data;
    })().finally(() => { this.loading = null; });
    return this.loading;
  }
  async expiries(symbol) {
    return this.either(async () => {
      if (!STOCK_CODES[symbol]) throw this.fail(`has no ${symbol} options in this app`);
      const list = [...(await this.contracts())[symbol].keys()].filter((d) => d >= istDay()).sort();
      if (!list.length) throw this.fail(`lists no expiries for ${symbol}`); return list;
    }, this.nseFor(symbol, () => this.nse.expiries(symbol)));
  }
  async chain(symbol, expiry) {
    return this.either(async () => {
      const stock = STOCK_CODES[symbol]; if (!stock) throw this.fail(`has no ${symbol} options in this app`);
      const lot = (await this.contracts().catch(() => null))?.[symbol]?.get(expiry) || lotForExpiry(symbol, expiry);
      const [calls, puts] = await Promise.all(['call', 'put'].map((right) => this.api('/optionchain', { stock_code: stock, exchange_code: 'NFO', expiry_date: `${expiry}T06:00:00.000Z`, product_type: 'options', right }, 5000)));
      const strikes = new Map(); let spot = null;
      for (const x of [...(calls.Success || []), ...(puts.Success || [])]) {
        const strike = num(x.strike_price), right = String(x.right || '').toLowerCase(), side = right.startsWith('c') ? 'ce' : right.startsWith('p') ? 'pe' : null;
        if (num(x.spot_price)) spot = num(x.spot_price);
        if (!strike || !side) continue;
        const r = strikes.get(strike) || { strike, ce: null, pe: null }, ltp = num(x.ltp), prev = num(x.previous_close);
        r[side] = { oi: Math.round(num(x.open_interest) / lot), chgOi: Math.round(num(x.chnge_oi) / lot), vol: Math.round(num(x.total_quantity_traded) / lot), iv: 0,
          ltp, chg: prev && ltp ? +(ltp - prev).toFixed(2) : 0, pchg: num(x.ltp_percent_change), bid: num(x.best_bid_price), ask: num(x.best_offer_price), bidQty: num(x.best_bid_quantity), askQty: num(x.best_offer_quantity),
          id: `BREEZE|${symbol}|${expiry}|${strike}|${side === 'ce' ? 'CE' : 'PE'}`, prevClose: prev, lot };
        strikes.set(strike, r);
      }
      const rows = [...strikes.values()].sort((a, b) => a.strike - b.strike);
      if (!rows.length) throw this.fail(`returned an empty chain for ${symbol} ${expiry}`);
      return { symbol, expiry, spot, timestamp: this.stampOf(calls, expiry), rows: fillIv(rows, spot, expiry), lot };
    }, this.nseFor(symbol, () => this.nse.chain(symbol, expiry)));
  }
  // Historical charts v2: a plain GET with the app key and session, no checksum; times in the answer are bare IST. At most 1,000 candles a call.
  async candleRows(params, interval, from, to, ttl = 60e3) {
    if (!this.usable()) throw new Error('Connect your ICICI Breeze account first.');
    const step = interval === '1day' ? 864e5 : 60e3, q = new URLSearchParams({ interval, from_date: wall(Math.floor(from / step) * step), to_date: wall(Math.ceil(to / step) * step), ...params });
    const { from_date: a, to_date: b } = Object.fromEntries(q), key = `v2:${params.stock_code}|${params.expiry_date || ''}|${params.strike_price || ''}|${params.right || ''}|${interval}|${interval === '1day' ? `${a}${b}` : a.slice(0, 10) + b.slice(0, 10)}`;
    const j = await this.cached(key, ttl, this.pacer, async () => this.answer(await this.http(`${this.baseV2}/historicalcharts?${q}`, { headers: { 'Content-Type': 'application/json', Accept: 'application/json', apikey: this.config.appKey, 'X-SessionToken': this.config.sessionToken } })));
    return tidy((j.Success || []).map((x) => ({ t: wallClock(x.datetime || x.date), o: num(x.open), h: num(x.high), l: num(x.low), c: num(x.close), v: num(x.volume), oi: x.open_interest == null ? null : num(x.open_interest) })), interval === '1day');
  }
  // The latest session's minutes: today first, then back over weekends and holidays.
  async lastMinutes(params) {
    const midnight = Date.parse(`${istDay()}T00:00:00+05:30`);
    for (let back = 0; back < 6; back++) {
      const start = midnight - back * 864e5, wd = istNow(start).getUTCDay(); if (wd === 0 || wd === 6) continue;
      const rows = lastSession(await this.candleRows(params, '1minute', start + 9 * 3600e3, start + 16 * 3600e3, back ? 6 * 3600e3 : 30e3));
      if (rows.length) return rows;
    }
    return [];
  }
  async intraday(symbol) {
    return this.either(async () => {
      if (!INDEX_CODES[symbol]) throw this.fail(`has no ${symbol} chart in this app`);
      const points = await this.lastMinutes({ stock_code: INDEX_CODES[symbol], exch_code: 'NSE', product_type: 'cash' });
      if (!points.length) throw this.fail(`returned no minute prices for ${symbol}`);
      return { prevClose: num((await this.quote(symbol))?.previous_close) || null, points: points.map((x) => ({ t: x.t, v: x.c })) };
    }, this.nseFor(symbol, () => this.nse.intraday(symbol)));
  }
  async daily(symbol, days = 365) {
    return this.either(async () => {
      if (!INDEX_CODES[symbol]) throw this.fail(`has no ${symbol} chart in this app`);
      const rows = await this.candleRows({ stock_code: INDEX_CODES[symbol], exch_code: 'NSE', product_type: 'cash' }, '1day', Date.now() - days * 864e5, Date.now(), 30 * 60e3);
      if (!rows.length) throw this.fail(`returned no daily history for ${symbol}`);
      return rows.map((x) => ({ date: isoDay(x.t), o: x.o, h: x.h, l: x.l, c: x.c }));
    }, this.nseFor(symbol, () => this.nse.daily(symbol, days)));
  }
  async optionIntraday(id) { if (!String(id || '').startsWith('BREEZE|')) return this.nse.optionIntraday(id); const { candles } = await this.optionCandles(id, '1D'); return { prevClose: null, points: candles.map((x) => ({ t: x.t, v: x.c })) }; }
  async optionCandles(id, range = '1D') {
    const [, symbol, expiry, strikeText, type] = String(id || '').split('|'), stock = STOCK_CODES[symbol], strike = Number(strikeText);
    if (!stock || !/^\d{4}-\d{2}-\d{2}$/.test(expiry || '') || !Number.isFinite(strike) || !['CE', 'PE'].includes(type)) throw new Error('Pick an active Breeze option contract.');
    this.need();
    const params = { stock_code: stock, exch_code: 'NFO', product_type: 'options', expiry_date: `${expiry}T07:00:00.000Z`, right: type === 'CE' ? 'call' : 'put', strike_price: String(strike) };
    if (range !== '5D' && range !== '1M' && range !== 'life') return { candles: await this.lastMinutes(params), interval: '1minute' };
    const [interval, days] = { '5D': ['5minute', 7], '1M': ['30minute', 31], life: ['1day', 365] }[range]; // 31 days of half hours and 7 of five minutes stay under 1,000
    return { candles: await this.candleRows(params, interval, Date.now() - days * 864e5, Date.now()), interval };
  }
}
