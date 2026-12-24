// Options trade until 15:45 from 7 Dec 2026 (contracts expiring that day stop at 15:30); 15:30 before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { foClose, contractClose } from '../public/js/hours.js';
import { clockStatus, indexStamp, nseStamp } from '../lib/adapter.js';
import { lateSession } from '../lib/nse.js';
import { PaperAccount } from '../lib/paper.js';
import { ReplayEngine } from '../lib/replay/engine.js';
import { ReplayStore } from '../lib/replay/store.js';
import { MinuteRecorder } from '../lib/replay/recorder.js';
import { tempDir } from './helpers.js';
import path from 'node:path';

const at = (date, time) => Date.parse(`${date}T${time}:00+05:30`);
test('session times: 6 and 7 December, expiring and later contracts at 15:35, a weekend', () => {
  assert.equal(foClose('2026-12-06'), 930); assert.equal(foClose('2026-12-07'), 945);
  assert.equal(clockStatus(at('2026-12-04', '15:35')).open, false); assert.equal(clockStatus(at('2026-12-07', '15:35')).open, true); assert.equal(clockStatus(at('2026-12-12', '15:35')).open, false);
  assert.equal(contractClose('2026-12-08', '2026-12-08'), 930); assert.equal(contractClose('2026-12-15', '2026-12-08'), 945);
  assert.equal(nseStamp(at('2026-12-08', '15:35'), { expiry: '2026-12-08' }), '08-Dec-2026 15:30:00');
  assert.equal(nseStamp(at('2026-12-08', '15:35'), { expiry: '2026-12-15' }), '08-Dec-2026 15:35:00'); assert.equal(indexStamp(at('2026-12-08', '15:35')), '08-Dec-2026 15:30:00');
});

test('NSE calling the cash market closed at 15:35 does not close options, except on a holiday or when nothing trades', () => {
  const m = { open: false, status: 'Closed', message: '', tradeDate: '08-Dec-2026 15:30' };
  assert.equal(lateSession(m, at('2026-12-08', '15:35')).open, true);
  assert.equal(lateSession(m, at('2026-12-08', '15:46')).open, false);
  assert.equal(lateSession({ ...m, tradeDate: '07-Dec-2026 15:30' }, at('2026-12-08', '15:35')).open, false, 'a holiday: the last trade was an earlier day');
  assert.equal(lateSession({ ...m, tradeDate: '04-Dec-2026 15:30' }, at('2026-12-04', '15:35')).open, false, 'before the change');
  assert.equal(lateSession({ ...m, tradeDate: '' }, at('2026-12-08', '15:35')).open, false);
});

// A minute-by-minute day under the new hours: Tuesday 8 December, when one contract expires and another trades on to 15:45.
const D = '2026-12-08', NEXT = '2026-12-15', SPOT = 24100;
function lateDay() {
  const dir = tempDir(), store = new ReplayStore(path.join(dir, 'replay.db'));
  for (const date of ['2026-12-07', D, '2026-12-09']) {
    const options = [D, NEXT].filter((e) => e >= date).flatMap((expiry) => ['CE', 'PE'].map((type) => ({ symbol: 'NIFTY', expiry, strike: 24000, type, open: 150, high: 150, low: 150, close: 150, settle: 150, volume: 1000, oi: 50000, chgOi: 0, lot: 65 })));
    store.saveDay(date, { format: 'udiff', options, indices: { NIFTY: { open: SPOT, high: SPOT, low: SPOT, close: SPOT }, INDIAVIX: { open: 14, high: 14, low: 14, close: 14 } } });
  }
  const t0 = at(D, '09:15') / 1000, bars = (n, f) => Array.from({ length: n }, (_, i) => f(i));
  store.saveIndexMinutes('NIFTY', bars(375, (i) => ({ ts: t0 + 60 * i, o: SPOT, h: SPOT, l: SPOT, c: SPOT })));
  for (const [expiry, n] of [[D, 375], [NEXT, 390]]) for (const type of ['CE', 'PE']) store.saveOptionMinutes(store.contractId('NIFTY', expiry, 24000, type, 65, `N${expiry}${type}`), bars(n, (i) => ({ ts: t0 + 60 * i, c: i >= 380 ? 170 : 150, v: 650 })));
  store.countMinutes('NIFTY', D, D); store.close();
  return new ReplayEngine(dir, { accountFile: null });
}
const leg = (expiry) => ({ symbol: 'NIFTY', expiry, strike: 24000, type: 'CE', side: 'BUY', lots: 1 });

test('replay from 7 Dec 2026: today\'s contracts settle once at 15:30 while later ones trade to 15:45', async () => {
  const e = lateDay();
  const st = await e.start({ date: D, intraday: true, balance: 500000 });
  assert.equal(st.close, '15:45');
  await e.step({ by: 'minutes', n: 44 });
  await e.account.place([leg(D)]); await e.account.place([leg(NEXT)]);
  let r = await e.step({ by: 'minutes', n: 329 }); // 15:29
  assert.equal(r.state.time, '15:29'); assert.equal(r.settled, 0);
  r = await e.step({ by: 'minutes', n: 7 }); // 15:36
  assert.equal(r.state.time, '15:36'); assert.equal(r.state.running, true); assert.equal(r.settled, 1);
  const s = e.account.state.orders.filter((o) => o.id.startsWith('S'));
  assert.equal(s.length, 1); assert.equal(s[0].price, SPOT - 24000); assert.equal(s[0].t, at(D, '15:30')); assert.match(s[0].tag, /approximate/);
  assert.deepEqual(await e.provider.expiries('NIFTY'), [NEXT]);
  assert.equal((await e.account.summary()).positions[0].mark, 170, 'marked at a trade after 15:30');
  await assert.rejects(e.account.place([leg(D)]));
  await e.account.place([leg(NEXT)]); // still open for business
  r = await e.step({ by: 'close' });
  assert.equal(r.state.time, '15:45'); assert.equal(r.state.running, false); assert.equal(r.settled, 0);
});

for (const by of ['close', 'day']) test(`replay from 7 Dec 2026: skipping to the ${by === 'day' ? 'next day' : 'close'} still settles today's contract once, at 15:30`, async () => {
  const e = lateDay();
  await e.start({ date: D, intraday: true, balance: 500000 });
  await e.account.place([leg(D)]);
  await e.step({ by });
  const s = e.account.state.orders.filter((o) => o.id.startsWith('S'));
  assert.equal(s.length, 1); assert.equal(s[0].t, at(D, '15:30'));
});

test('live paper account: today\'s contract settles at 15:30, a later one stays open and tradable', async () => {
  let now = at(D, '10:00');
  const q = { bid: 150, ask: 150, ltp: 150, iv: 14, lot: 65, id: 'x' };
  const account = new PaperAccount(null, { chain: async () => ({ spot: SPOT, lot: 65, rows: [{ strike: 24000, ce: q, pe: q }] }), indices: async () => ({ indices: [{ symbol: 'NIFTY', last: SPOT }] }), daily: async () => [], marketStatus: async () => ({ open: true }) }, { now: () => now });
  await account.place([leg(D)]); await account.place([leg(NEXT)]);
  now = at(D, '15:29'); assert.equal((await account.summary()).positions.length, 2);
  now = at(D, '15:31'); const left = (await account.summary()).positions;
  assert.deepEqual(left.map((p) => p.expiry), [NEXT]);
  await account.place([{ ...leg(NEXT), side: 'SELL' }]); assert.equal(account.state.positions.length, 0);
  await assert.rejects(account.place([leg(D)]), 'no trading in a contract that has expired');
});

test('the recorder keeps sampling later expiries, not the index or today\'s contracts, from 15:30 to 15:45', async () => {
  const store = new ReplayStore(':memory:'); let now, vol = 0; const asked = []; let indexCalls = 0;
  const side = () => ({ ltp: 150, vol, lot: 65 });
  const rec = new MinuteRecorder(() => store, { name: 'Fake', marketStatus: async () => ({ open: true }), indices: async () => { indexCalls++; return { indices: [{ symbol: 'NIFTY', last: SPOT }], vix: { last: 14 } }; }, expiries: async () => [D, '2026-12-10'],
    chain: async (s, e) => { asked.push(e); return { symbol: s, expiry: e, spot: SPOT, lot: 65, rows: [{ strike: 24000, ce: side(), pe: side() }, { strike: 24100, ce: side(), pe: side() }] }; } }, { now: () => now, symbols: ['NIFTY'] });
  const tick = async (t) => { now = at(D, t) + 50e3; vol += 10; await rec.tick(); };
  await tick('15:28'); assert.deepEqual([...new Set(asked)].sort(), [D, '2026-12-10']);
  const before = indexCalls; asked.length = 0;
  await tick('15:35'); assert.deepEqual([...new Set(asked)], ['2026-12-10']); assert.equal(indexCalls, before);
  asked.length = 0; await tick('15:45'); assert.deepEqual(asked, []);
  store.close();
});
