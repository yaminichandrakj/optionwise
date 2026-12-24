// "Test connection" in the Data dialog: asks the chosen broker, and only the broker, for one of each kind of data the app
// needs and says what came back. Market data only. Messages pass through the adapter's scrub, so no credential appears.
import { istDay } from './adapter.js';

const n = (v) => Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 });

export async function selfCheck(adapter) {
  // A view of the adapter whose fallback is off: what NSE's website could answer must not count as a pass.
  const off = new Proxy({}, { get: () => async () => { throw new Error('not available from this broker'); } });
  const view = Object.create(adapter, { nse: { value: off, writable: true }, either: { value: (fn) => fn() } });
  const label = adapter.label || adapter.name;
  const out = { label, at: new Date().toISOString(), steps: [] };
  const hide = (text) => (adapter.scrub ? adapter.scrub(text) : adapter.token ? String(text).split(adapter.token).join('•••') : String(text));
  let refused = null, answered = false;
  const step = async (name, run) => {
    if (refused) return out.steps.push({ name, ok: false, skipped: true, detail: 'Not tried, because the sign-in was refused.' });
    try { out.steps.push({ name, ok: true, detail: await run() }); answered = true; }
    catch (e) { if (e.auth || e.constructor.name === 'TokenError') refused = e; out.steps.push({ name, ok: false, detail: hide(e.message) }); }
  };
  if (!adapter.token) return { ...out, ok: false, steps: [{ name: 'Sign-in', ok: false, detail: `No ${label} details are saved yet. Connect first.` }] };
  if (adapter.checkExpiry?.()) refused = adapter.problem;

  let spot = null, contract = null;
  await step('Index price', async () => {
    const r = await view.indices(), i = r.indices.find((x) => x.symbol === 'NIFTY');
    if (!(i?.last > 0)) throw new Error('No NIFTY price came back.');
    spot = i.last; return `NIFTY ${n(i.last)}${r.indices.length > 1 ? `, and ${r.indices.length - 1} more` : ''}${r.vix ? ', with India VIX' : ', without India VIX'}.`;
  });
  await step('Option chain', async () => {
    const expiry = (await view.expiries('NIFTY')).find((d) => d >= istDay()); if (!expiry) throw new Error('No NIFTY expiry came back.');
    const c = await view.chain('NIFTY', expiry), sides = c.rows.flatMap((r) => [r.ce, r.pe]).filter(Boolean), have = (k) => sides.some((o) => o[k] > 0);
    if (!have('ltp')) throw new Error(`The ${expiry} chain came back without prices.`);
    const at = c.spot || spot, near = c.rows.filter((r) => r.ce?.ltp > 0 && r.ce.id).sort((a, b) => Math.abs(a.strike - at) - Math.abs(b.strike - at))[0]; contract = near?.ce.id;
    const missing = [['oi', 'open interest'], ['vol', 'volume'], ['bid', 'bid prices'], ['ask', 'ask prices'], ['iv', 'implied volatility']].filter(([k]) => !have(k)).map(([, t]) => t);
    return `${c.rows.length} NIFTY strikes for ${expiry}${missing.length ? `. Missing: ${missing.join(', ')} (normal while the market is closed)` : ', with open interest, volume and bid and ask prices'}.`;
  });
  await step('Option chart', async () => {
    if (!contract) throw new Error('Needs a contract from the option chain, which did not load.');
    const { candles } = await view.optionCandles(contract, '1D'); if (!candles.length) throw new Error('No candles came back for the NIFTY call nearest the index.');
    return `${candles.length} one-minute candles for the NIFTY call nearest the index.`;
  });
  await step('Index chart', async () => { const r = await view.daily('NIFTY', 30); if (!r.length) throw new Error('No daily prices came back.'); return `${r.length} daily NIFTY candles, up to ${r[r.length - 1].date}.`; });
  out.steps.unshift(refused ? { name: 'Sign-in', ok: false, detail: hide(refused.message) }
    : answered ? { name: 'Sign-in', ok: true, detail: `${label} accepted your details.` }
      : { name: 'Sign-in', ok: false, detail: 'Could not tell: nothing was answered. See the reasons below.' });
  if (refused) for (const s of out.steps.slice(1)) if (!s.ok && !s.skipped) Object.assign(s, { skipped: true, detail: 'Not tried, because the sign-in was refused.' });
  out.ok = out.steps.every((s) => s.ok);
  return out;
}
