// What the broker adapters share: request pacing within each broker's published limits, a cache, credentials that are
// swapped in only once they are proven to work, plain-English errors that never contain a credential, and the fallback
// to NSE's website. INDstocks (lib/indstocks.js) predates this and only borrows the helpers at the top.
import { INDICES, RISK_FREE } from './config.js';
import { isoToNse } from './nse.js';
import { impliedVol } from '../public/js/bs.js';
import { OPEN, INDEX_CLOSE, LATE_NOTE, clock, contractClose, expiryTime, foClose, inLateSession, sessionAt } from '../public/js/hours.js';
import { IST } from './bars.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
export const istNow = (ms = Date.now()) => new Date(ms + IST * 1000); // IST wall clock in the UTC fields
export const istDay = (ms = Date.now()) => istNow(ms).toISOString().slice(0, 10);

// "14-Oct-2026 15:30:00", the way NSE stamps its chain, so the rest of the app (opthist.js) reads it unchanged. After the
// close it names the close: the options' own (15:45 from 7 Dec 2026), or 15:30 for a contract expiring that day and,
// with { index: true }, for index levels.
export function nseStamp(ms = Date.now(), { expiry = null, index = false } = {}) {
  const closeOn = (date) => (index ? INDEX_CLOSE : contractClose(expiry, date));
  const s = sessionAt(ms);
  if (s.weekday && s.minute >= OPEN && s.minute <= closeOn(s.date)) return `${isoToNse(s.date)} ${istNow(ms).toISOString().slice(11, 19)}`;
  // Market closed: name the last weekday session (holidays are not known here).
  const d = istNow(ms); if (s.minute < OPEN || !s.weekday) d.setUTCDate(d.getUTCDate() - 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  const date = d.toISOString().slice(0, 10);
  return `${isoToNse(date)} ${clock(closeOn(date))}:00`;
}
export const indexStamp = (ms) => nseStamp(ms, { index: true });

// Market hours by the clock, for when NSE's website is switched off or down.
export function clockStatus(ms = Date.now()) {
  const { open } = sessionAt(ms);
  return { open, status: open ? 'Open' : 'Closed', message: `${inLateSession(ms) ? `${LATE_NOTE} ` : ''}Going by the clock (NSE holidays not known).`, tradeDate: '' };
}

// Brokers that send no implied volatility (Kotak, Breeze): back it out of the last price, in percent like the others.
export function fillIv(rows, spot, expiry, ms = Date.now()) {
  const T = (expiryTime(expiry) - ms) / (365 * 864e5);
  if (!(spot > 0) || !(T > 0)) return rows;
  for (const r of rows) for (const [type, o] of [['CE', r.ce], ['PE', r.pe]]) {
    if (!o || o.iv > 0 || !(o.ltp > 0)) continue;
    const v = impliedVol(type, spot, r.strike, T, RISK_FREE, o.ltp) * 100;
    if (v > 0.2 && v < 299) o.iv = +v.toFixed(2); // outside that the solver only hit its limits
  }
  return rows;
}

// When a token says it expires (the standard `exp` of a JWT), in ms, or null. Read locally; nothing is verified.
export function jwtExpiry(token) {
  try {
    const part = String(token).split('.')[1]; if (!part) return null;
    const { exp } = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return Number.isFinite(exp) && exp > 1e9 ? exp * 1000 : null;
  } catch { return null; }
}
// The first hh:mm IST after a moment, in ms.
export function nextIst(hh, mm, from = Date.now()) {
  const midnight = Date.parse(`${istDay(from)}T00:00:00+05:30`), at = midnight + (hh * 60 + mm) * 60e3;
  return at > from ? at : at + 864e5;
}

// Spaces requests out and stops before a broker's limit rather than after it. A daily allowance is also spread over the
// day: stretch() says how much longer than usual to keep an answer so the allowance lasts until the close.
export class Pacer {
  constructor({ perSecond = 5, perMinute = Infinity, perDay = Infinity, busy = 25, what = '' } = {}, now = Date.now) {
    Object.assign(this, { perSecond, perMinute, perDay, busy, what, now }); // busy: requests a minute an open page plus the recorder make
    this.last = 0; this.recent = []; this.day = null; this.used = 0; this.blockedUntil = 0; this.queue = Promise.resolve();
  }
  stop(text) { return Object.assign(new Error(text), { limit: true }); }
  roll() { const d = istDay(this.now()); if (d !== this.day) { this.day = d; this.used = 0; } }
  take() {
    const run = async () => {
      this.roll();
      const t = this.now(); this.recent = this.recent.filter((x) => x > t - 60e3);
      if (t < this.blockedUntil) throw this.stop(`waiting ${Math.ceil((this.blockedUntil - t) / 1000)} s because the broker asked the app to slow down`);
      if (this.used >= this.perDay) throw this.stop(`today's allowance of ${this.perDay.toLocaleString('en-IN')} requests${this.what} is used up`);
      if (this.recent.length >= this.perMinute) throw this.stop(`the limit on requests a minute${this.what} was reached; prices resume in a few seconds`);
      const wait = this.last + 1000 / this.perSecond - t; if (wait > 0) await sleep(wait);
      this.last = this.now(); this.recent.push(this.last); this.used++;
    };
    const p = this.queue.then(run); this.queue = p.catch(() => {}); return p;
  }
  slowDown(ms = 60e3) { this.blockedUntil = Math.max(this.blockedUntil, this.now() + ms); }
  stretch() {
    if (!Number.isFinite(this.perDay)) return 1;
    this.roll();
    const d = istNow(this.now()), left = foClose(this.day) - (d.getUTCHours() * 60 + d.getUTCMinutes());
    const perMinute = (this.perDay - this.used) / Math.min(390, Math.max(30, left));
    return Math.min(12, Math.max(1, this.busy / Math.max(perMinute, 0.1)));
  }
}

export class BrokerAdapter {
  // meta: { id, label, tokenPage, capabilities, expiredHelp (what to do when the token runs out) }
  constructor(meta, fallback, secret) {
    this.meta = meta; this.label = meta.label; this.capabilities = meta.capabilities;
    this.nse = fallback; this.secret = secret; this.config = null;
    this.problem = null;    // the broker refused the credentials: not asked again until new ones arrive
    this.trouble = null;    // why the last request failed for any other reason
    this.lastAnswer = null; // who answered last: the broker's label or 'NSE'
    this.cache = new Map(); this.inflight = new Map(); this.times = new WeakMap(); // when each answer was fetched
  }
  get name() { return this.lastAnswer || (this.usable() ? this.label : 'NSE'); }
  usable() { return Boolean(this.token); }
  serialize() { return JSON.stringify(this.config); }
  // Values that must never appear in a message, and saved fields the form need not ask for again (names only).
  secrets() { return Object.values(this.config || {}).filter((v) => typeof v === 'string' && v.length >= 4); }
  savedFields() { return []; }
  expiresAt() { return jwtExpiry(this.token); }

  status() {
    this.checkExpiry();
    return { connected: this.usable() && !this.problem, hasToken: this.usable(), source: this.usable() ? 'saved' : null, user: null,
      problem: this.problem?.message || null, expired: Boolean(this.problem?.auth), trouble: this.trouble, expiresAt: this.usable() ? this.expiresAt() : null,
      saved: this.savedFields(), tokenPage: this.meta.tokenPage, answering: this.name, stream: 'off', provider: this.meta.id };
  }

  scrub(text, extra = []) {
    let s = String(text ?? '');
    for (const v of [...this.secrets(), ...extra]) if (v) s = s.split(v).join('•••');
    return s.replace(/\s+/g, ' ').slice(0, 300);
  }
  // An error in the broker's name. auth: the credentials were refused. limit: too many requests.
  fail(text, flags = {}, extra) { return Object.assign(new Error(`${this.label}: ${this.scrub(text, extra)}`), flags); }
  refused(why) { return this.fail(`${this.meta.expiredHelp}${why ? ` (${this.label} said: ${this.scrub(why)})` : ''}`, { auth: true, said: why }); }
  checkExpiry() {
    if (!this.problem && this.usable()) { const at = this.expiresAt(); if (at && at <= Date.now()) this.problem = this.refused(''); }
    return this.problem;
  }

  // fetch with a time limit and an error that says the network failed, not the broker.
  async http(url, init = {}, timeout = 15000) {
    try { return await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) }); }
    catch (e) { throw this.unreachable(e); }
  }
  unreachable(e) { return this.fail(`could not be reached (${e.name === 'TimeoutError' ? 'no answer in time' : e.cause?.code || e.code || e.message}). Check your internet connection, or the broker may be down.`); }
  async json(res) {
    const text = await res.text();
    try { return JSON.parse(text); } catch { throw this.fail(`sent something that is not data (HTTP ${res.status}${/<html/i.test(text) ? ', a web page' : ''}).`); }
  }

  // One shared answer per key for ttl ms. If the broker's limit is reached, an answer up to five minutes old is better than none.
  async cached(key, ttl, pacer, run) {
    const hit = this.cache.get(key), age = hit ? Date.now() - hit.at : Infinity;
    if (hit && age < ttl * pacer.stretch()) return hit.data;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const used = this.config;
    const p = (async () => {
      try {
        try { await pacer.take(); } catch (e) { throw e.limit ? this.fail(e.message, { limit: true }) : e; }
        const data = await run(); if (data && typeof data === 'object') this.times.set(data, Date.now());
        if (ttl > 0 && this.config === used) {
          this.cache.set(key, { at: Date.now(), data });
          if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value);
        }
        return data;
      } catch (e) { if (e.limit && hit && age < 5 * 60e3) return hit.data; throw e; }
    })().finally(() => { if (this.inflight.get(key) === p) this.inflight.delete(key); });
    this.inflight.set(key, p);
    return p;
  }

  stampOf(data, expiry) { return nseStamp(this.times.get(data) || Date.now(), { expiry }); }

  // Ask the broker, else NSE's website (which refuses while the person has it switched off). When neither answers, the
  // error says what went wrong at the broker, because that is what the person can fix.
  async either(fn, fallback) {
    let why = this.checkExpiry(); const used = this.config;
    if (this.usable() && !why) {
      try { const r = await fn(); if (this.config === used) { this.trouble = null; this.lastAnswer = this.label; } return r; }
      catch (e) {
        why = e;
        if (this.config === used) { if (e.auth) this.problem = e; else this.trouble = e.message; } // an answer to old credentials says nothing about new ones
        console.log(`  ${e.message} Using NSE for this request if it is allowed.`);
      }
    }
    try { const r = await fallback(); this.lastAnswer = 'NSE'; return r; }
    catch (e) { throw why || e; }
  }
  // NSE's website has no BSE chains or stock options, so those say what is missing instead of asking it.
  nseFor(symbol, fn) {
    return () => {
      if (INDICES[symbol]?.broker) throw new Error(`${INDICES[symbol].short} needs a connected broker that covers it. Open the Data button to connect one.`);
      return fn();
    };
  }
  async marketStatus() { try { return await this.nse.marketStatus(); } catch { return clockStatus(); } }

  // For requests with no NSE equivalent (a broker's own contract ids).
  need() { const why = this.checkExpiry(); if (why) throw why; if (!this.usable()) throw new Error(`Connect ${this.label} with the Data button first.`); }

  // Put new credentials in place, prove them with one real request, and only then save them; otherwise restore the old ones.
  async adopt(config, check, extra = []) {
    const keep = { config: this.config, problem: this.problem, trouble: this.trouble, lastAnswer: this.lastAnswer };
    this.config = config; this.problem = null; this.cache.clear(); this.inflight.clear();
    try { await check(); }
    catch (e) {
      const text = this.scrub(e.said || e.message.replace(`${this.label}: `, ''), extra);
      Object.assign(this, keep); this.cache.clear(); this.inflight.clear();
      throw new Error(e.auth ? `${this.label} did not accept these details: ${text}` : `${this.label} could not be checked: ${text}`);
    }
    this.problem = null; this.trouble = null; this.lastAnswer = this.label;
    this.secret?.save(this.serialize()); return this.status();
  }
  forget() {
    this.secret?.clear(); this.config = null; this.problem = null; this.trouble = null; this.lastAnswer = null;
    this.cache.clear(); this.inflight.clear(); return this.status();
  }
}
