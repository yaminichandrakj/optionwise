// Each broker adapter against a fake API whose answers copy the broker's published examples and the refusals its live
// server gives to a made-up key (24 Dec 2026). Sources are named above each fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { FyersProvider, contractParts } from '../lib/fyers.js';
import { UpstoxProvider } from '../lib/upstox.js';
import { KotakProvider } from '../lib/kotak.js';
import { BreezeProvider, parseMaster as breezeMaster } from '../lib/breeze.js';
import { AngelOneProvider, parseMaster as angelMaster } from '../lib/angelone.js';
import { IndstocksProvider } from '../lib/indstocks.js';
import { BrokerManager } from '../lib/brokers.js';
import { PriceStream } from '../lib/stream.js';
import { selfCheck } from '../lib/selfcheck.js';
import { Pacer, clockStatus, fillIv, istDay, jwtExpiry, nextIst, nseStamp } from '../lib/adapter.js';
import { lotForExpiry } from '../lib/config.js';

const box = (value = null) => ({ value, load() { return this.value; }, save(v) { this.value = v; }, clear() { this.value = null; } });
const at = (iso) => Date.parse(iso) / 1000;
const off = async () => { throw new Error('NSE website data is switched off.'); };
const closed = { indices: off, expiries: off, chain: off, intraday: off, daily: off, optionIntraday: off, marketStatus: off };
const FAST = { limits: { perSecond: 1e4, perMinute: Infinity, perDay: Infinity } };
const EXPIRY = istDay(Date.now() + 7 * 864e5), DMY = EXPIRY.split('-').reverse().join('-');
const jwt = (exp) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.c2lnbmF0dXJlc2lnbmF0dXJl`;
const LATER = Math.floor(Date.now() / 1000) + 3600;
function fakeApi(handler) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(url), call = { url: u, raw: String(url), method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null };
    calls.push(call);
    const [status, body, headers] = handler(u, call) || [404, {}];
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  };
  return calls;
}

// ---- Shared pieces ----
test('the pacer stops before a limit, spreads a daily allowance, and starts again the next day', async () => {
  let now = Date.parse('2026-12-24T11:00:00+05:30');
  const p = new Pacer({ perSecond: 1e6, perMinute: 3, perDay: 5, busy: 25 }, () => now);
  for (let i = 0; i < 3; i++) await p.take();
  await assert.rejects(p.take(), (e) => e.limit && /a minute/.test(e.message));
  now += 61e3; await p.take(); await p.take();
  await assert.rejects(p.take(), (e) => e.limit && /allowance of 5 requests/.test(e.message));
  assert.equal(p.stretch(), 12, 'nothing left: keep answers as long as possible');
  now += 864e5; assert.equal(p.used, 5); await p.take(); assert.equal(p.used, 1);
  assert.equal(new Pacer({ perSecond: 5 }).stretch(), 1);
  const fyers = new Pacer({ perDay: 4900, busy: 25 }, () => Date.parse('2026-12-24T09:15:00+05:30'));
  assert.ok(fyers.stretch() > 1.9 && fyers.stretch() < 2.1);
});

test('helpers: token end times, NSE-style stamps, clock status, implied volatility, lots during a revision', () => {
  assert.equal(jwtExpiry(jwt(1798124344)), 1798124344000);
  assert.equal(jwtExpiry('not.a.jwt'), null); assert.equal(jwtExpiry(null), null);
  assert.equal(nextIst(6, 30, Date.parse('2026-12-24T20:00:00+05:30')), Date.parse('2026-12-25T06:30:00+05:30'));
  assert.equal(nextIst(6, 30, Date.parse('2026-12-24T05:00:00+05:30')), Date.parse('2026-12-24T06:30:00+05:30'));
  assert.equal(nseStamp(Date.parse('2026-12-24T11:05:09+05:30')), '24-Dec-2026 11:05:09');
  assert.equal(nseStamp(Date.parse('2026-12-27T11:00:00+05:30')), '25-Dec-2026 15:45:00');
  assert.equal(clockStatus(Date.parse('2026-12-24T11:00:00+05:30')).open, true); assert.equal(clockStatus(Date.parse('2026-12-26T11:00:00+05:30')).open, false);
  const rows = fillIv([{ strike: 25000, ce: { ltp: 200, iv: 0 }, pe: { ltp: 0, iv: 0 } }], 25000, '2026-12-31', Date.parse('2026-12-24T15:30:00+05:30'));
  assert.ok(rows[0].ce.iv > 10 && rows[0].ce.iv < 20); assert.equal(rows[0].pe.iv, 0);
  assert.equal(lotForExpiry('SENSEX', '2026-12-31'), 20); assert.equal(lotForExpiry('SENSEX', '2027-01-07'), 25); assert.equal(lotForExpiry('NIFTY', '2027-01-05'), 65);
});

// ---- FYERS: fyers.in/api-docs/v3/api/market-data/{quotes,option-chain,historical-data,expired-fo-data} ----
const FY_QUOTE = (n, lp) => ({ n, s: 'ok', v: { ask: 0, bid: lp, ch: -7.95, chp: -0.03, description: n, exchange: 'NSE', fyToken: '101000000026000', high_price: lp + 10, low_price: lp - 10, lp, open_price: lp, original_name: n, prev_close_price: +(lp + 7.95).toFixed(2), short_name: 'NIFTY50-INDEX', symbol: n, tt: '1691020800', volume: 0 } });
const FY_CHAIN = { code: 200, message: '', s: 'ok', data: { callOi: 10038175, putOi: 9000000, expiryData: [{ date: DMY, expiry: '1798538400' }], indiavixData: { ltp: 10.55, option_type: '', strike_price: -1, symbol: 'NSE:INDIAVIX-INDEX' }, optionsChain: [
  { ask: 0, bid: 0, description: 'NIFTY50-INDEX', ex_symbol: 'NIFTY', exchange: 'NSE', fp: 25020.65, fpch: 14.2, fpchp: 0.37, fyToken: '101000000026000', ltp: 25000.15, ltpch: 15.55, ltpchp: 0.06, option_type: '', strike_price: -1, symbol: 'NSE:NIFTY50-INDEX' },
  { ask: 134.9, bid: 134.35, fyToken: '1011240425139431', ltp: 134.8, ltpch: 2.7, ltpchp: 2.04, oi: 99580, oich: -3250, oichp: -3.16, option_type: 'CE', prev_oi: 102830, strike_price: 25000, symbol: 'NSE:NIFTY26DEC25000CE', volume: 202670, greeks: { delta: 0.49, gamma: 0.0007, theta: -28.39, vega: 9.6, iv: 13.42 } },
  { ask: 119.3, bid: 119, fyToken: '1011240425139432', ltp: 119.05, ltpch: -12.4, ltpchp: -9.43, oi: 159055, oich: 28535, oichp: 21.86, option_type: 'PE', prev_oi: 130520, strike_price: 25000, symbol: 'NSE:NIFTY26DEC25000PE', volume: 304135, greeks: { delta: -0.51, gamma: 0.0007, theta: -28.39, vega: 9.6, iv: 13.4 } },
] } };
const fyApi = (u) => u.pathname === '/data/quotes' ? [200, { code: 200, message: '', s: 'ok', d: u.searchParams.get('symbols').split(',').map((s) => FY_QUOTE(s, s.includes('VIX') ? 12.5 : 25000.15)) }]
  : u.pathname === '/data/options-chain-v3' ? [200, FY_CHAIN]
    : u.pathname === '/data/history' ? [200, { s: 'ok', code: 200, message: '', candles: u.searchParams.get('resolution') === '1D' ? [[1690934400, 609.85, 610.5, 594.1, 598.45, 0], [1691020800, 598.7, 600.85, 585, 590.5, 0]] : [[at('2026-12-23T04:00:00Z'), 1, 1, 1, 1, 5], [at('2026-12-24T03:45:00Z'), 2, 2, 2, 2, 5]] }]
      : [404, '404 page not found'];
const fyers = (config = { clientId: 'SPXXXXE7-100', accessToken: jwt(LATER) }, nse = closed) => new FyersProvider(nse, box(JSON.stringify(config)), FAST);

test('FYERS: chain, quotes and candles from the documented shapes, at /data with app_id:access_token', async () => {
  const calls = fakeApi(fyApi), p = fyers();
  const c = await p.chain('NIFTY', EXPIRY), ce = c.rows[0].ce;
  assert.equal(calls[0].headers.Authorization, `SPXXXXE7-100:${p.token}`);
  assert.equal(c.spot, 25000.15); assert.deepEqual([ce.oi, ce.chgOi, ce.vol, ce.iv, ce.bid, ce.ask, ce.id, ce.prevClose], [1532, -50, 3118, 13.42, 134.35, 134.9, 'NSE:NIFTY26DEC25000CE', 132.1]);
  assert.match(c.timestamp, /^\d{2}-[A-Z][a-z]{2}-\d{4} \d{2}:\d{2}:\d{2}$/, 'stamped like NSE, which the IV history reads');
  assert.equal(calls.find((x) => x.url.searchParams.get('timestamp')).url.searchParams.get('timestamp'), '1798538400', 'the expiry is asked for by its epoch');
  const i = await p.indices(); assert.equal(i.indices.find((x) => x.symbol === 'NIFTY').prevClose, 25008.1); assert.equal(i.vix.last, 12.5);
  const life = await p.optionCandles('NSE:NIFTY26DEC25000CE', 'life'); // the docs' daily example is stamped at midnight UTC
  assert.deepEqual(life.candles.map((x) => x.t), [at('2023-08-02T00:00:00Z'), at('2023-08-03T00:00:00Z')]);
  const h = calls.at(-1).url.searchParams;
  assert.equal(h.get('cont_flag'), '0', 'one contract, not a series across expiries'); assert.equal((Number(h.get('range_to')) + 1 + 19800) % 86400, 0);
  assert.ok((Number(h.get('range_to')) - Number(h.get('range_from'))) / 86400 <= 366);
  assert.deepEqual((await p.optionCandles('NSE:NIFTY26DEC25000CE', '1D')).candles.map((x) => x.t), [at('2026-12-24T09:15:00Z')]);
});

test('FYERS: strikes are read out of weekly and monthly symbols, where the date and strike run together', () => {
  assert.deepEqual(contractParts('NIFTY', 'NSE:NIFTY2710527800PE'), { strike: 27800, type: 'PE' });
  assert.deepEqual(contractParts('NIFTY', 'NSE:NIFTY26O2024500CE'), { strike: 24500, type: 'CE' });
  assert.deepEqual(contractParts('BANKNIFTY', 'NSE:BANKNIFTY26DEC69400CE'), { strike: 69400, type: 'CE' });
  assert.deepEqual(contractParts('SENSEX', 'BSE:SENSEX2710782000PE'), { strike: 82000, type: 'PE' });
  assert.equal(contractParts('NIFTY', 'NSE:NIFTY26DECFUT'), null);
});

test('FYERS: the sign-in address is exchanged for a token; the secret is hashed, kept, and never shown', async () => {
  const token = jwt(LATER), calls = fakeApi((u) => u.pathname === '/api/v3/validate-authcode' ? [200, { s: 'ok', code: 200, message: '', access_token: token, refresh_token: 'r' }] : fyApi(u));
  const secret = box(), p = new FyersProvider(closed, secret, FAST);
  const s = await p.setCredentials({ clientId: 'SPXXXXE7-100', appSecret: 'NSECRETB', accessToken: 'https://trade.fyers.in/api-login/redirect-uri/index.html?s=ok&code=200&auth_code=eyJ0eXAi.eyJpc3Mi.r_65Awa1kG&state=optionwise' });
  assert.deepEqual(calls[0].body, { grant_type: 'authorization_code', appIdHash: createHash('sha256').update('SPXXXXE7-100:NSECRETB').digest('hex'), code: 'eyJ0eXAi.eyJpc3Mi.r_65Awa1kG' });
  assert.equal(s.connected, true); assert.equal(s.expiresAt, LATER * 1000); assert.deepEqual(s.saved, ['clientId', 'appSecret']);
  assert.ok(!JSON.stringify(s).includes('NSECRETB') && !JSON.stringify(s).includes(token));
  await p.setCredentials({ accessToken: 'https://x/?auth_code=eyJ0eXAi.second.r_65Awa1kG' }); // next morning: only the address
  assert.equal(calls.findLast((c) => c.body).body.code, 'eyJ0eXAi.second.r_65Awa1kG');
  fakeApi(() => [400, { code: -437, message: 'invalid auth code', s: 'error' }]); // the live answer
  await assert.rejects(p.setCredentials({ accessToken: 'https://x/?auth_code=eyJ0eXAi.used.r_65Awa1kG' }), /invalid auth code.*works once/);
  assert.equal(p.status().connected, true, 'a failed attempt leaves the working connection alone');
});

test('FYERS: an expired token parks it, a rate limit does not, and no_data is an empty answer', async () => {
  let calls = fakeApi(() => [401, { message: 'Please provide valid token', code: -15, s: 'error' }]);
  let p = fyers(); await assert.rejects(p.indices(), /6:30 AM.*Please provide valid token/);
  assert.equal(p.status().expired, true); const n = calls.length; await assert.rejects(p.chain('NIFTY', EXPIRY)); assert.equal(calls.length, n);
  fakeApi(() => [429, { code: -429, message: 'request limit reached', s: 'error' }]);
  p = fyers(); await assert.rejects(p.indices(), /request limit/); assert.equal(p.status().expired, false); assert.match(p.status().trouble, /request limit/);
  calls = fakeApi(fyApi); p = fyers({ clientId: 'SPXXXXE7-100', accessToken: jwt(1700000000) });
  assert.equal(p.status().expired, true, 'known from the token itself'); await assert.rejects(p.indices(), /expired/); assert.equal(calls.length, 0);
  fakeApi(() => [200, { s: 'no_data', candles: [] }]); assert.deepEqual((await fyers().optionCandles('NSE:NIFTY26DEC25000CE', '1D')).candles, []);
});

// ---- Upstox: upstox.com/developer/api-documentation/{get-pc-option-chain,get-option-contracts,get-full-market-quote} and assets.upstox.com instrument files ----
const UP_KEYS = ['NSE_INDEX|Nifty 50', 'NSE_INDEX|Nifty Bank', 'NSE_INDEX|Nifty Fin Service', 'NSE_INDEX|NIFTY MID SELECT', 'NSE_INDEX|Nifty Next 50', 'NSE_INDEX|India VIX', 'BSE_INDEX|SENSEX', 'BSE_INDEX|BANKEX'];
const upApi = (u) => {
  const p = decodeURIComponent(u.pathname), keys = u.searchParams.get('instrument_key')?.split(',') || [];
  if (p === '/v2/market-quote/quotes') return [200, { status: 'success', data: Object.fromEntries(keys.map((k) => [k.replace('|', ':'), { ohlc: { open: 53.4, high: 53.8, low: 51.75, close: 52.05 }, depth: { buy: [], sell: [] }, timestamp: '2023-10-19T05:21:51.099+05:30', instrument_token: k, symbol: 'NA', last_price: 52.04999923706055, volume: 0, oi: 0, net_change: -1.0500000000000043 }])) }];
  if (p === '/v2/option/contract') return [200, { status: 'success', data: [['BSE_FO|51059', 'CE'], ['BSE_FO|51060', 'PE']].map(([k, t]) => ({ name: 'SENSEX', segment: 'BSE_FO', exchange: 'BSE', expiry: EXPIRY, instrument_key: k, lot_size: 25, instrument_type: t, underlying_key: keys[0], strike_price: 21100, minimum_lot: 25, weekly: true })) }];
  if (p === '/v2/option/chain') return [200, { status: 'success', data: [{ expiry: EXPIRY, pcr: 7515.3, strike_price: 21100, underlying_key: keys[0], underlying_spot_price: 22976.2, call_options: { instrument_key: 'BSE_FO|51059', market_data: { ltp: 2449.9, volume: 0, oi: 750, close_price: 2449.9, bid_price: 1856.65, bid_qty: 1125, ask_price: 1941.65, ask_qty: 1125, prev_oi: 1500 }, option_greeks: { vega: 4.1731, theta: -472.8941, gamma: 0.0001, delta: 0.743, iv: 262.31, pop: 40.56 } }, put_options: { instrument_key: 'BSE_FO|51060', market_data: { ltp: 0.3, volume: 22315725, oi: 5636475, close_price: 0.35, bid_price: 0.3, bid_qty: 1979400, ask_price: 0.35, ask_qty: 2152500, prev_oi: 5797500 }, option_greeks: { vega: 0.0568, theta: -1.2461, gamma: 0, delta: -0.0013, iv: 50.78, pop: 0.15 } } }] }];
  if (p.startsWith('/v3/historical-candle/intraday/')) return [200, { status: 'success', data: { candles: [] } }];
  if (p.startsWith('/v3/historical-candle/')) return [200, { status: 'success', data: { candles: [['2026-12-23T09:16:00+05:30', 2, 2, 2, 2, 0, 0], ['2026-12-23T09:15:00+05:30', 1, 1, 1, 1, 0, 0], ['2026-12-22T15:29:00+05:30', 9, 9, 9, 9, 0, 0]] } }];
  return [404, {}];
};
test('Upstox: index keys as in its instrument file, yesterday\'s close from net_change, lots from the contracts', async () => {
  const calls = fakeApi(upApi), p = new UpstoxProvider(closed, box('t'.repeat(30)), FAST);
  const i = await p.indices(); assert.deepEqual(calls[0].url.searchParams.get('instrument_key').split(',').sort(), [...UP_KEYS].sort());
  assert.equal(i.indices.length, 7); assert.equal(i.indices[0].prevClose, 53.1, 'ohlc.close is today\'s price, not yesterday\'s'); assert.equal(i.indices[0].pct, -1.98);
  const c = await p.chain('SENSEX', EXPIRY), { ce, pe } = c.rows[0];
  assert.deepEqual([c.spot, c.lot, ce.oi, ce.chgOi, ce.bid, ce.askQty, ce.id], [22976.2, 25, 30, -30, 1856.65, 1125, 'BSE_FO|51059']); assert.equal(pe.vol, 892629);
  const line = await p.intraday('NIFTY'); // a holiday: nothing today, so the last session
  assert.deepEqual(line.points.map((x) => x.t), [at('2026-12-23T09:15:00Z'), at('2026-12-23T09:16:00Z')]);
});
test('Upstox: only a refused token parks it', async () => {
  const err = (errorCode, message) => ({ status: 'error', errors: [{ errorCode, message, propertyPath: null, invalidValue: null, error_code: errorCode, property_path: null, invalid_value: null }] });
  fakeApi(() => [401, err('UDAPI100050', 'Invalid token used to access API')]); // the live answer
  let p = new UpstoxProvider(closed, box('t'.repeat(30)), FAST); await assert.rejects(p.indices(), /3:30 AM.*Invalid token/); assert.equal(p.status().expired, true);
  fakeApi(() => [403, err('UDAPI100067', 'The API you are trying to access is not permitted with an extended_token')]);
  p = new UpstoxProvider(closed, box('t'.repeat(30)), FAST); await assert.rejects(p.indices(), /Analytics Token/); assert.equal(p.status().expired, false);
  fakeApi(() => [403, err('UDAPI1149', 'plus')]); await assert.rejects(p.get('/v2/expired-instruments/expiries'), (e) => e.plus);
});

// ---- Kotak Neo: github.com/Kotak-Neo/kotak-neo-python docs/functions/market_data ----
const KO_QUOTE = (exchange, exchange_token, ltp) => ({ exchange_token, display_symbol: exchange_token, exchange, lstup_time: '1782374657', ltp: ltp.toFixed(4), open_int: '0', change: '8.4000', per_change: '1.0600', ohlc: { open: '798.5000', high: '804.4500', low: '796.0000', close: '793.2000' }, depth: { buy: [{ price: '166.6000', quantity: '1733', orders: '4' }], sell: [{ price: '166.8500', quantity: '550', orders: '1' }] } });
const koApi = (names) => (u) => {
  if (u.pathname.endsWith('/expiries')) return [200, { exchange: 'nse_fo', underlying: 'NIFTY', expiries: [EXPIRY] }];
  if (u.pathname.endsWith('/option-chain')) return [200, { data: { common_data: { mktLot: '65', multiplier: '1', unlSymbol: 'NIFTY', exSeg: 'nse_fo', expiryDt: EXPIRY }, call: [{ instrument: { neoSymbol: 'nse_fo|71472', symbol: 'NIFTY26JUN22250CE', optionType: 'CE', strikePrice: '22250', moneyness: 'ATM' }, quote: { ltp: '166.7500', open: '89.8000', high: '214.0000', low: '77.1000', prevClose: '99.7000', close: null, volume: 225431505 }, openInterest: { current: 10715645, previous: 13647630, change: -2931985, changePct: -21.48 } }], put: [] } }];
  if (u.pathname.includes('/quotes/neosymbol/')) return [200, decodeURIComponent(u.pathname.split('/neosymbol/')[1].replace(/\/all$/, '')).split(',').map((k) => k.split('|')).filter(([s, t]) => s === 'nse_fo' || (names ? /[a-z]/i.test(t) : /^\d+$/.test(t))).map(([s, t]) => KO_QUOTE(s, t, 22250))];
  if (u.pathname.endsWith('/historical/details')) return [200, { status: 'success', interval: '1min', data: { candles: [['2026-08-20T09:15:00+0530', 12009.9, 12019.35, 12001.25, 12001.5, 163275, 13667775], ['2026-08-20T09:16:00+0530', 12001, 12003, 11998.25, 12001, 105750]] } }];
  return [404, '404 page not found'];
};
test('Kotak Neo: chain with bid and ask from the order book, IV worked out, and either way of naming an index', async () => {
  for (const names of [true, false]) {
    const calls = fakeApi(koApi(names)), p = new KotakProvider(closed, box('k'.repeat(36)), FAST);
    const c = await p.chain('NIFTY', EXPIRY), ce = c.rows[0].ce;
    assert.deepEqual([c.spot, ce.bid, ce.ask, ce.bidQty, ce.chg, ce.id], [22250, 166.6, 166.85, 1733, 67.05, 'nse_fo|71472']);
    assert.equal(ce.chgOi, Math.round(-2931985 / 65)); assert.ok(ce.iv > 0);
    const q = calls.find((x) => x.raw.includes('/neosymbol/') && x.raw.includes('nse_cm'));
    assert.ok(q.raw.includes(',nse_cm|') && !q.raw.includes('%7C'), '| and , stay as they are');
    assert.equal(calls[0].headers.Authorization, 'k'.repeat(36)); assert.equal(calls[0].url.searchParams.get('count'), '40');
    assert.equal((await p.indices()).indices.length, 7);
    const bars = await p.optionCandles('nse_fo|71472', '1D'); assert.equal(bars.candles[0].t, at('2026-08-20T09:15:00Z')); assert.equal(bars.interval, '1minute');
  }
});
test('Kotak Neo: a bad key is recognised in both forms the live server uses, and is never repeated back', async () => {
  const key = '00000000-0000-0000-0000-000000000000';
  for (const [status, body] of [[401, { code: 401, error: 'Invalid consumer key', message: 'The provided consumer key is invalid or not found.' }], [424, { error: true, message: `Consumer key '${key}' is invalid. ` }]]) {
    fakeApi(() => [status, body]); const p = new KotakProvider(closed, box(key), FAST);
    await assert.rejects(p.indices(), (e) => e.auth && !e.message.includes(key)); assert.equal(p.status().expired, true); assert.ok(!JSON.stringify(p.status()).includes(key));
  }
  fakeApi(() => [429, { message: 'slow down' }, { 'retry-after': '5' }]); const p = new KotakProvider(closed, box(key), FAST);
  await assert.rejects(p.expiries('NIFTY'), /request limit/); assert.equal(p.status().expired, false);
});

// ---- ICICI Breeze: api.icicidirect.com/breezeapi/documents/index.html and the Security Master ----
const MASTER = ['"Token","InstrumentName","ShortName","Series","ExpiryDate","StrikePrice","OptionType","CALevel","LotSize"', '"35028","OPTIDX","NIFTY","OPTION","02-Feb-2027","30750","CE",0,65', '"1","OPTIDX","NIFFIN","OPTION","25-Jan-2027","28000","CE",0,60', '"2","OPTIDX","NIFSEL","OPTION","25-Jan-2027","14000","CE",0,120', '"3","FUTIDX","NIFTY","FUTURE","23-Feb-2027","0","XX",0,65', ''].join('\r\n');
test('ICICI Breeze: the contract list gives expiries and lots under ICICI\'s own short names', () => {
  const m = breezeMaster(MASTER);
  assert.deepEqual([...m.NIFTY], [['2027-02-02', 65]]); assert.deepEqual([...m.FINNIFTY], [['2027-01-25', 60]]); assert.deepEqual([...m.MIDCPNIFTY], [['2027-01-25', 120]]);
  assert.throws(() => breezeMaster('a,b\n1,2'), /new layout/);
});
test('ICICI Breeze: signs exactly the bytes it sends, accepts keys with symbols, and reads times as Indian', async () => {
  const APP = '8g791^N029R47I831B8153=^O2f#7u8g', SECRET = 'S3cr=t#^key@123', seen = [];
  const row = (right, x = {}) => ({ exchange_code: 'NFO', product_type: 'Options', stock_code: 'NIFTY', expiry_date: '06-Feb-2025', right, strike_price: 23800, ltp: 110.5, ltt: '', best_bid_price: 110, best_bid_quantity: '75', best_offer_price: 111, best_offer_quantity: '150', previous_close: 100, ltp_percent_change: 10.5, total_quantity_traded: '6500', spot_price: '23787', open_interest: 65000, chnge_oi: -6500, ...x });
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const path = req.url.split('?')[0], u = new URL(req.url, 'http://x'); seen.push({ path, body, u, headers: req.headers });
    const reply = (status, j) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (path === '/v1/customerdetails') return reply(200, JSON.parse(body).AppKey === APP ? { Success: { session_token: 'QUgzNzkzMDA6NDUwNTM0MjI=', idirect_userid: 'X' }, Status: 200, Error: null } : { Success: null, Status: 5, Error: 'Public Key does not exist.' });
    if (path === '/v2/historicalcharts') return reply(200, req.headers.apikey === APP && req.headers['x-sessiontoken'] ? { Success: [{ datetime: '2025-02-03 09:21:00', stock_code: 'NIFTY', open: '201.15', high: '203.9', low: '195.5', close: '197.55', volume: '304575', open_interest: '2435175', count: 6 }], Status: 200, Error: null } : { Error: 'Invalid User Details', Status: 401 });
    if (req.headers['x-checksum'] !== `token ${createHash('sha256').update(req.headers['x-timestamp'] + body + SECRET).digest('hex')}`) return reply(401, { Status: 5, Error: 'Invalid checksum' });
    const b = JSON.parse(body);
    if (path === '/v1/quotes') return reply(200, b.stock_code === 'NIFNEX' ? { Success: null, Status: 200, Error: 'No Data Found' } : { Success: [row('*', { ltp: 23787, previous_close: 23700 })], Status: 200, Error: null });
    return reply(200, { Success: [row(b.right === 'call' ? 'Call' : 'Put')], Status: 200, Error: null });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); const origin = `http://127.0.0.1:${server.address().port}`, realFetch = globalThis.fetch;
  try {
    globalThis.fetch = (url, o) => { const u = new URL(url); return import('node:http').then((h) => new Promise((ok, no) => h.get(u, { headers: o?.headers }, (r) => { let t = ''; r.on('data', (x) => { t += x; }); r.on('end', () => ok(new Response(t, { status: r.statusCode }))); }).on('error', no))); };
    const secret = box(), p = new BreezeProvider(closed, secret, { ...FAST, base: `${origin}/v1`, baseV2: `${origin}/v2` });
    p.master = { day: istDay(), data: { ...breezeMaster(MASTER), NIFTY: new Map([[EXPIRY, 65]]) } };
    await assert.rejects(p.setCredentials({ appKey: 'wrongkey123', secretKey: SECRET, apiSession: '58593' }), /Public Key does not exist.*App Key was not recognised/);
    await assert.rejects(p.setCredentials({ appKey: APP, secretKey: 'wrongsecret', apiSession: '58593' }), /did not accept.*checksum/i);
    assert.equal(secret.value, null, 'nothing is saved until it works');
    const s = await p.setCredentials({ appKey: APP, secretKey: SECRET, apiSession: 'https://127.0.0.1/?apisession=58593' });
    assert.equal(s.connected, true); assert.ok(![APP, SECRET, 'QUgzNzkz'].some((x) => JSON.stringify(s).includes(x)));
    assert.deepEqual(JSON.parse(seen.findLast((x) => x.path === '/v1/customerdetails').body), { SessionToken: '58593', AppKey: APP });
    assert.deepEqual(await p.expiries('NIFTY'), [EXPIRY]);
    const c = await p.chain('NIFTY', EXPIRY), { ce, pe } = c.rows[0];
    assert.deepEqual([c.spot, c.lot, ce.oi, ce.chgOi, ce.vol, ce.bid, ce.askQty, ce.chg], [23787, 65, 1000, -100, 100, 110, 150, 10.5]); assert.ok(pe);
    const i = await p.indices(); assert.ok(i.indices.length === 4 && i.vix, 'an index without data is left out, not an error');
    assert.deepEqual(new Set(seen.filter((x) => x.path === '/v1/quotes').map((x) => JSON.parse(x.body).stock_code)), new Set(['NIFTY', 'CNXBAN', 'NIFFIN', 'NIFSEL', 'NIFNEX', 'INDVIX']));
    const bars = await p.optionCandles(ce.id, '5D'); assert.equal(bars.candles[0].t, at('2025-02-03T09:21:00Z')); assert.equal(bars.candles[0].oi, 2435175);
    const asked = seen.at(-1).u.searchParams, to = Date.parse(asked.get('to_date')) - 19800e3; // the Z is Indian time
    assert.ok(Math.abs(to - Date.now()) < 3 * 60e3); assert.equal(asked.get('exch_code'), 'NFO'); assert.equal(asked.get('right'), 'call');
  } finally { globalThis.fetch = realFetch; server.close(); }
});

// ---- Angel One: smartapi.angelone.in/docs/{User,MarketData,Historical,OptionGreeks,Exceptions,RateLimit} and the live scrip master ----
const D = `${EXPIRY.slice(8)}${['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][Number(EXPIRY.slice(5, 7)) - 1]}${EXPIRY.slice(0, 4)}`;
const idx = (token, symbol, name, exch_seg = 'NSE') => ({ token, symbol, name, expiry: '', strike: '0.000000', lotsize: '1', instrumenttype: 'AMXIDX', exch_seg, tick_size: '0.000000', freeze_qty: '0', is_cas_enabled: false });
const opt = (token, name, k, t, exch_seg, lotsize) => ({ token, symbol: `${name}${D.slice(0, 5)}${D.slice(7)}${k}${t}`, name, expiry: D, strike: `${k * 100}.000000`, lotsize, instrumenttype: 'OPTIDX', exch_seg, tick_size: '5.000000', freeze_qty: '1801', is_cas_enabled: false });
const AN_MASTER = [idx('99926000', 'Nifty 50', 'NIFTY'), idx('99926017', 'India VIX', 'INDIA VIX'), idx('99919000', 'SENSEX', 'SENSEX', 'BSE'), { ...idx('2', 'NIFTY50', 'NIFTY', 'CDS'), instrumenttype: 'INDEX' },
  ...[10000, 24400, 24500, 24600].flatMap((k, i) => ['CE', 'PE'].map((t, j) => opt(String(1000 + i * 2 + j), 'NIFTY', k, t, 'NFO', '65'))), opt('1124805', 'SENSEX', 82000, 'CE', 'BFO', '25')];
const anApi = (u, c) => {
  if (u.hostname.startsWith('margincalculator')) return u.hostname.includes('angelone.in') ? [200, AN_MASTER] : [200, JSON.stringify(AN_MASTER).slice(0, -40)];
  if (u.hostname === 'api.ipify.org') return [200, { ip: '203.0.113.5' }];
  if (u.pathname.endsWith('/loginByPassword')) return c.body.totp === '123456' ? [200, { status: true, message: 'SUCCESS', errorcode: '', data: { jwtToken: jwt(LATER), refreshToken: 'eyJref', feedToken: 'eyJfeed' } }] : [200, { status: false, message: 'Invalid totp', errorcode: 'AB1050', data: null }];
  if (u.pathname.endsWith('/getProfile')) return c.method === 'GET' ? [200, { status: true, message: 'SUCCESS', errorcode: '', data: { clientcode: 'A123456' } }] : [200, '<html><head><title>Request Rejected</title></head></html>'];
  if (u.pathname.endsWith('/quote')) return [200, { status: true, message: 'SUCCESS', errorcode: '', data: { unfetched: [], fetched: Object.entries(c.body.exchangeTokens).flatMap(([exchange, toks]) => toks.map((t) => ({ exchange, tradingSymbol: 'X', symbolToken: t, ltp: t === '99926000' ? 24510 : 100, open: 95, high: 105, low: 90, close: 90, netChange: 10, percentChange: 11.11, tradeVolume: 650, opnInterest: 6500, depth: { buy: [{ price: 99.5, quantity: 65, orders: 2 }], sell: [{ price: 100.5, quantity: 130, orders: 5 }] } }))) } }];
  if (u.pathname.endsWith('/optionGreek')) return [200, { status: true, message: 'SUCCESS', errorcode: '', data: [{ name: 'NIFTY', expiry: D, strikePrice: '24500.000000', optionType: 'CE', delta: '0.492400', gamma: '0.002800', theta: '-4.091800', vega: '2.296700', impliedVolatility: '16.330000', tradeVolume: '24048.00' }] }];
  if (u.pathname.endsWith('/getCandleData')) return [200, { status: true, message: 'SUCCESS', errorcode: '', data: [['2026-12-24T09:15:00+05:30', 1, 2, 0.5, 1.5, 100]] }];
};
const angel = (nse = closed) => new AngelOneProvider(nse, box(JSON.stringify({ apiKey: 'k3yk3y', jwtToken: jwt(LATER), publicIP: '127.0.0.1' })), FAST);

test('Angel One: chain centred on the index, with depth, Greeks and lots from the scrip master; BSE too', async () => {
  const calls = fakeApi(anApi), p = angel(), c = await p.chain('NIFTY', EXPIRY), ce = c.rows.find((r) => r.strike === 24500).ce;
  assert.equal(calls[0].url.hostname, 'margincalculator.angelone.in');
  assert.deepEqual([c.spot, ce.bid, ce.ask, ce.oi, ce.vol, ce.iv, ce.delta, ce.id, ce.chgOi], [24510, 99.5, 100.5, 100, 10, 16.33, 0.4924, 'ANGEL|NFO|1004', null]);
  assert.deepEqual((await p.expiries('SENSEX')), [EXPIRY]); assert.equal((await p.chain('SENSEX', EXPIRY)).lot, 25);
  const i = await p.indices(); assert.equal(i.indices[0].prevClose, 90); assert.ok(i.vix);
  assert.equal((await p.intraday('NIFTY')).points[0].t, at('2026-12-24T09:15:00Z'));
  assert.match(calls.findLast((x) => x.url.pathname.endsWith('/getCandleData')).body.todate, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(angelMaster(AN_MASTER).index.NIFTY.token, '99926000');
});
test('Angel One: signs in, checks the profile with GET, keeps neither PIN nor code', async () => {
  const calls = fakeApi(anApi), secret = box(), p = new AngelOneProvider(closed, secret, FAST);
  const s = await p.setCredentials({ apiKey: 'k3yk3y', clientCode: 'a123456', pin: '9876', totp: '123 456' });
  assert.equal(s.connected, true); assert.ok(s.expiresAt <= LATER * 1000);
  assert.deepEqual(calls.find((c) => c.url.pathname.endsWith('/loginByPassword')).body, { clientcode: 'A123456', password: '9876', totp: '123456' });
  assert.ok(!('pin' in JSON.parse(secret.value)) && !secret.value.includes('9876') && !('totp' in JSON.parse(secret.value)));
  await assert.rejects(p.setCredentials({ pin: '9876', totp: '000000' }), (e) => /Invalid totp/.test(e.message) && !e.message.includes('9876'));
  assert.equal(p.status().connected, true);
});
test('Angel One: a refusal sent with HTTP 200 ends the session; too many requests (403) does not; a cut-short contract file is retried', async () => {
  fakeApi((u, c) => u.hostname.startsWith('margin') ? anApi(u, c) : [200, { success: false, message: 'Invalid Token', errorCode: 'AG8001', data: '' }]); // the live answer
  let p = angel(); await assert.rejects(p.indices(), /midnight.*Invalid Token/); assert.equal(p.status().expired, true);
  fakeApi((u, c) => u.hostname.startsWith('margin') ? anApi(u, c) : [403, 'Access denied because of exceeding access rate']);
  p = angel(); await assert.rejects(p.indices(), /request limit/); assert.equal(p.status().expired, false);
  const calls = fakeApi((u, c) => u.hostname === 'margincalculator.angelone.in' ? [200, '[{"token":"1","sym'] : u.hostname.startsWith('margin') ? [200, AN_MASTER] : anApi(u, c));
  assert.equal((await angel().indices()).indices[0].last, 24510); assert.equal(calls.filter((c) => c.url.hostname.startsWith('margin')).length, 2);
});

// ---- What the person sees ----
test('when the broker and the NSE backup both fail, the error is the broker\'s; with the backup on, NSE answers', async () => {
  fakeApi(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); });
  const p = fyers(); await assert.rejects(p.indices(), /FYERS: could not be reached \(ENOTFOUND\)/);
  const q = fyers(undefined, { indices: async () => 'nse' }); assert.equal(await q.indices(), 'nse');
  assert.equal(q.status().answering, 'NSE'); assert.match(q.status().trouble, /could not be reached/); assert.equal(q.status().connected, true);
  process.env.INDSTOCKS_TOKEN = 'tok_abcdefghijklmnop';
  try { fakeApi(() => [403, { message: 'The provided access_token is either incorrect, expired, or has been revoked. The user needs to re-authenticate.', success: false }]); await assert.rejects(new IndstocksProvider(closed, null).indices(), /7:00 AM/); }
  finally { delete process.env.INDSTOCKS_TOKEN; }
});
test('an answer to old credentials says nothing about new ones', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  fakeApi(fyApi); const p = fyers(), good = globalThis.fetch;
  globalThis.fetch = async () => { await gate; return new Response(JSON.stringify({ code: -15, s: 'error', message: 'old' }), { status: 401 }); };
  const old = p.indices().catch(() => {}); await new Promise((r) => setTimeout(r, 5));
  globalThis.fetch = good; await p.setCredentials({ accessToken: jwt(LATER + 5) }); release(); await old;
  assert.equal(p.status().expired, false); assert.equal(p.status().connected, true);
});
test('test connection: pass, partial and refused, answered by the broker alone and without credentials', async () => {
  fakeApi(fyApi); let r = await selfCheck(fyers(undefined, { indices: async () => ({ indices: [{ symbol: 'NIFTY', last: 1 }] }) }));
  assert.equal(r.ok, true); assert.deepEqual(r.steps.map((s) => [s.name, s.ok]), [['Sign-in', true], ['Index price', true], ['Option chain', true], ['Option chart', true], ['Index chart', true]]);
  fakeApi((u) => u.pathname === '/data/options-chain-v3' ? [500, { s: 'error', code: -50, message: 'Something broke' }] : fyApi(u));
  r = await selfCheck(fyers(undefined, { chain: async () => 'nse', expiries: async () => [EXPIRY] })); assert.equal(r.ok, false);
  assert.deepEqual(r.steps.map((s) => s.ok), [true, true, false, false, true]); assert.match(r.steps[2].detail, /Something broke/);
  const p = fyers(); fakeApi(() => [401, { message: `bad ${p.token}`, code: -16, s: 'error' }]); r = await selfCheck(p);
  assert.equal(r.steps[0].ok, false); assert.ok(r.steps.slice(1).every((s) => s.skipped)); assert.ok(!JSON.stringify(r).includes(p.token));
  assert.match((await selfCheck(new UpstoxProvider(closed, box()))).steps[0].detail, /Connect first/);
});
test('choosing another broker stops the old one\'s price stream, and a stream closed on purpose does not reconnect', () => {
  let stopped = 0; const a = { stream: { stop: () => { stopped++; } }, status: () => ({}) }, b = { status: () => ({}) };
  const m = new BrokerManager({ indstocks: a, fyers: b }, `${process.env.TEMP || '/tmp'}/ow-stream-${process.pid}/s.json`);
  m.select('indstocks'); assert.equal(stopped, 0); m.select('fyers'); assert.equal(stopped, 1);
  const RealWS = globalThis.WebSocket; const made = [];
  globalThis.WebSocket = class { constructor() { made.push(this); this.readyState = 0; } close() { this.onclose?.({ code: 1000 }); } send() {} };
  try {
    const s = new PriceStream({ token: () => 't' }); s.want('NIDX:1', 'NIFTY'); s.wantGroup('SENSEX|x', [['BFO:9', 'BFO_9']]); assert.equal(made.length, 1);
    s.stop(); assert.equal(s.timer, null); assert.equal(s.state, 'off');
    s.groups.get('SENSEX|x').at = 0; s.prune(); assert.deepEqual([...s.subs.keys()], ['NIDX:1'], 'BSE contracts are dropped too');
  } finally { globalThis.WebSocket = RealWS; }
});
