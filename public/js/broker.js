// One user-selected broker connection at a time. Credentials go to the local server and are never returned to the page.
import { api, el, $, toast } from './util.js';
import { S, emit, loadExpiries, newDay, setSymbol } from './state.js';
import { closeDrawer } from './drawer.js';
import * as live from './live.js';

// What each broker's form asks for, and where to find it. `saved` fields may be left blank once the server has them.
const FYERS_REDIRECT = 'https://trade.fyers.in/api-login/redirect-uri/index.html';
const PROVIDERS = [
  { id: 'indstocks', name: 'INDstocks', link: 'https://www.indstocks.com/app/api-trading/access-tokens', help: 'Free with an INDstocks (INDmoney) account. The token stops working at 7:00 AM each day, so paste a fresh one each trading day.',
    steps: ['Generate an access token on that page and copy the whole of it.', 'Paste it below.'],
    fields: [{ key: 'token', label: 'Access token', secret: true }] },
  { id: 'fyers', experimental: true, name: 'FYERS', link: 'https://myapi.fyers.in/dashboard', linkText: 'the FYERS API dashboard', help: 'The Standard plan is free. FYERS ends every sign-in at 6:30 AM, so you repeat only the last two steps each trading day.',
    steps: [`Choose “Create non-trading app”: it can read prices but cannot place orders, and it needs no static IP address. As its Redirect URL enter ${FYERS_REDIRECT}`, 'Copy the App ID and App Secret into the boxes below.',
      { signIn: 'Sign in to FYERS', url: (v) => v.clientId && `https://api-t1.fyers.in/api/v3/generate-authcode?${new URLSearchParams({ client_id: v.clientId, redirect_uri: FYERS_REDIRECT, response_type: 'code', state: 'optionwise' })}`, needs: 'Type your App ID below first, then sign in here.' },
      'Copy the whole address of the page you land on (it contains auth_code=) and paste it below. It works once, for a short time.'],
    fields: [{ key: 'clientId', label: 'App ID', hint: 'like SPXXXXE7-100', saved: true }, { key: 'appSecret', label: 'App Secret', secret: true, saved: true, optional: 'only needed with the sign-in address' }, { key: 'accessToken', label: 'Address after signing in, or an access token', secret: true }] },
  { id: 'upstox', experimental: true, name: 'Upstox', link: 'https://account.upstox.com/developer/apps', linkText: 'Upstox Developer Apps', help: 'Free. Use the Analytics Token: it lasts a year, can only read data, and needs no static IP address. An ordinary access token works too but stops at 3:30 AM each day.',
    steps: ['Open the Analytics tab and choose Generate Token, then Confirm.', 'Use the copy icon to copy the whole token (the page shows only part of it) and paste it below.'],
    fields: [{ key: 'token', label: 'Analytics Token or access token', secret: true }] },
  { id: 'kotak', experimental: true, name: 'Kotak Neo', link: 'https://www.kotakneo.com/platform/kotak-neo-trade-api/', linkText: 'the Kotak Neo Trade API page', help: 'Free with a Kotak Neo account. Prices need only the consumer key: no mobile number, TOTP or MPIN.',
    steps: ['In the Neo app or website open More, then the Trade API card.', 'Generate an application and copy its token. Kotak calls it the consumer key.', 'Paste it below.'],
    fields: [{ key: 'token', label: 'Consumer key', secret: true }] },
  { id: 'breeze', experimental: true, name: 'ICICI Breeze', link: 'https://api.icicidirect.com/apiuser/home', linkText: 'the Breeze API portal', help: 'Uses your ICICI Direct account. Sign in again each trading day (the last two steps). NSE indices only: Breeze does not offer SENSEX or BANKEX here.',
    steps: ['Register an app with the Redirect URL https://127.0.0.1 and copy its App Key and Secret Key into the boxes below.',
      { signIn: 'Sign in to Breeze', url: (v) => v.appKey && `https://api.icicidirect.com/apiuser/login?api_key=${encodeURIComponent(v.appKey)}`, needs: 'Type your App Key below first, then sign in here.' },
      'Your browser then says it cannot open the page. That is expected: copy the whole address from the address bar (it contains apisession=) and paste it below.'],
    fields: [{ key: 'appKey', label: 'App Key', saved: true }, { key: 'secretKey', label: 'Secret Key', secret: true, saved: true }, { key: 'apiSession', label: 'Address after signing in, or its apisession number', secret: true }] },
  { id: 'angelone', experimental: true, name: 'Angel One', link: 'https://smartapi.angelone.in/', linkText: 'Angel One SmartAPI', help: 'Free with an Angel One account. The session ends at midnight, so enter your PIN and a new code each trading day. Neither is saved.',
    steps: ['Choose Add App and copy its API Key. The form asks for a static IP address: Angel One’s rule for it is about placing orders, which Optionwise never does.', 'Open Enable TOTP in its menu and scan the code with an authenticator app, once.', 'Fill in the boxes below. The six-digit code changes every 30 seconds, so type it last.'],
    fields: [{ key: 'apiKey', label: 'API Key', secret: true, saved: true }, { key: 'clientCode', label: 'Client code', hint: 'your Angel One login ID', saved: true }, { key: 'pin', label: 'Login PIN', secret: true, digits: true }, { key: 'totp', label: 'Six-digit code from your authenticator app', digits: true }] },
];
let dlg, st = null, busy = false, askNse = false, checks = null, typed = {};
const EXPERIMENTAL_NOTE = 'Experimental: this connection follows the broker’s current documentation but has not been tested against a real account yet. After connecting, use Test connection to see what works. If it fails, the app falls back to NSE website data only if you allowed it as a backup. Please report what you see on GitHub.';
const selected = () => PROVIDERS.find((p) => p.id === st?.provider) || PROVIDERS[0];

export function init() {
  if (S.meta.replay || !S.meta.broker) return;
  dlg = $('#broker'); dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  const pill = $('#srcPill'); pill.hidden = false; pill.addEventListener('click', open);
  update(S.meta.broker);
  if (st.needsChoice) open();
}

export function update(s) {
  if (!s || !dlg) return;
  st = s; S.meta.broker = s;
  const pill = $('#srcPill'), p = selected(), via = s.answering || 'NSE';
  pill.className = 'pill ' + (s.expired ? 'bad' : s.connected ? 'ok' : '');
  pill.textContent = s.needsChoice ? 'Choose a data source' : s.expired ? `${p.name}: sign in again` : `Data: ${via}${s.stream === 'live' ? ' · live' : ''}`;
  if (s.trouble && s.connected && !s.nse) pill.className = 'pill bad';
  pill.title = s.expired ? s.problem || `${p.name} token expired. Connect with a fresh token.` : s.trouble ? s.trouble : s.connected ? `Connected to ${p.name}. Click to change broker or manage the connection.` : s.nse ? 'Prices currently come from the NSE website. Click to connect one broker.' : 'No data source chosen yet. Click to connect a broker or choose NSE website data.';
}

function open() { checks = null; typed = {}; render(); if (!dlg.open) dlg.showModal(); dlg.querySelector('select')?.focus(); }

// Another source answers now: drop what the old one said (its contract ids mean nothing to the new one) and load again.
async function sourceChanged() {
  closeDrawer(); newDay(); live.restart();
  try { S.meta = await api('/api/meta'); } catch {}
  if (st.needsChoice) return; // no source at all: the Data button already says so
  if (!S.meta.indices[S.symbol]) return setSymbol('NIFTY');
  emit('universe');
  await loadExpiries().catch((e) => toast(e.message, 'err')); emit('expiries');
}

const when = (ms) => new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: ms - Date.now() > 300 * 864e5 ? 'numeric' : undefined, hour: 'numeric', minute: '2-digit' });

const dot = (t) => (/[.!?]$/.test(t) ? t : t + '.');
function statusBox(p) {
  if (st.expired) return el('div', { class: 'warnbox', text: `${dot(st.problem)}${st.nse ? ' Until then, NSE website data is used.' : ''}` });
  if (st.connected) return el('div', { class: st.trouble ? 'warnbox' : 'okbox', text: st.trouble ? `Connected to ${p.name}, but the last request failed. ${dot(st.trouble)}` : `Connected to ${p.name}. Live market data comes from your account.${st.expiresAt ? ` This sign-in lasts until ${when(st.expiresAt)}.` : ''}` });
  if (st.nse) return el('div', { class: 'okbox', text: 'Using NSE website data. You can connect a broker at any time for steadier prices.' });
  return st.problem ? el('div', { class: 'warnbox', text: dot(st.problem) }) : null;
}

// "Test connection": one request of each kind, answered by the broker alone (lib/selfcheck.js).
function checkBox(p) {
  if (!st.hasToken) return null;
  const btn = el('button', { class: 'btn ghost sm', type: 'button', text: checks === 'busy' ? 'Testing…' : 'Test connection', disabled: checks === 'busy', onclick: async () => {
    checks = 'busy'; render();
    try { checks = await api('/api/broker/test', {}); } catch (x) { checks = { steps: [{ name: 'Test', ok: false, detail: x.message }] }; }
    if (dlg.open && selected().id === p.id) { render(); dlg.querySelector('.bk-test')?.scrollIntoView({ block: 'nearest' }); }
  } });
  return el('div', { class: 'bk-test' }, btn,
    checks?.steps ? el('ul', { role: 'status' }, checks.steps.map((s) => el('li', {}, el('b', { class: s.ok ? 'up' : s.skipped ? '' : 'down', text: s.ok ? 'Works' : s.skipped ? 'Skipped' : 'Failed' }), el('span', {}, el('b', { text: s.name }), ` ${s.detail}`))))
      : el('span', { class: 'note', text: checks === 'busy' ? 'This can take up to half a minute.' : `Checks sign-in, index price, option chain and charts at ${p.name} only.` }));
}

function render(error = '') {
  if (busy) return;
  const p = selected(), inputs = {};
  const picker = el('select', { class: 'inp tok', 'aria-label': 'Choose broker', onchange: async (e) => {
    try { checks = null; typed = {}; update(await api('/api/broker/select', { provider: e.target.value })); render(); sourceChanged(); }
    catch (x) { toast(x.message, 'err'); }
  } }, ...PROVIDERS.map((x) => el('option', { value: x.id, text: x.name + (x.experimental ? ' (experimental)' : ''), selected: x.id === st.provider })));
  const has = (f) => Boolean(f.saved && st.saved?.includes(f.key));
  const fields = p.fields.map((f) => {
    const id = `bk-${f.key}`;
    inputs[f.key] = el('input', { class: 'inp tok', id, type: f.secret ? 'password' : 'text', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', inputmode: f.digits ? 'numeric' : undefined, value: typed[f.key] || '', placeholder: has(f) ? 'Saved. Leave blank to keep it' : f.hint || '', oninput: () => { typed[f.key] = inputs[f.key].value; signInReady(); } });
    return el('label', { class: 'bk-field', for: id }, el('span', {}, f.label, f.optional && !has(f) ? el('span', { class: 'note', text: ` (${f.optional})` }) : null), inputs[f.key]);
  });
  // Sign-in links need the app's public key, which is known only once it is typed.
  const links = [];
  const steps = p.steps.map((s) => {
    if (typeof s === 'string') return el('li', { text: s });
    const a = el('a', { target: '_blank', rel: 'noopener', text: s.signIn }), wait = el('span', { class: 'note', text: s.needs });
    links.push({ s, a, wait }); return el('li', {}, a, wait);
  });
  const signInReady = () => { for (const { s, a, wait } of links) { const url = s.url(Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value.trim()]))); a.hidden = !url; wait.hidden = Boolean(url); if (url) a.href = url; else a.removeAttribute('href'); } };
  const err = el('div', { class: 'errbox', role: 'alert', text: error, hidden: !error });
  const connect = el('button', { class: 'btn', type: 'submit', text: st.connected ? 'Update' : 'Connect' });
  const forget = st.hasToken && st.source !== 'env' ? el('button', { class: 'btn danger', type: 'button', text: `Disconnect ${p.name}`, onclick: async () => {
    try { checks = null; typed = {}; update(await api('/api/broker/forget', { provider: st.provider })); render(); sourceChanged(); toast(`${p.name} disconnected. Its saved credentials were deleted.`); }
    catch (x) { toast(x.message, 'err'); }
  } }) : null;
  const submit = async (e) => {
    e.preventDefault();
    const empty = p.fields.find((f) => !inputs[f.key].value.trim() && !f.optional && !has(f));
    if (empty) { err.textContent = `Fill in “${empty.label}” first.`; err.hidden = false; inputs[empty.key].focus(); return; }
    busy = true; connect.disabled = true; connect.textContent = 'Checking…';
    try {
      const credentials = Object.fromEntries(p.fields.map((f) => [f.key, inputs[f.key].value]));
      const s = await api('/api/broker', { provider: p.id, credentials }); typed = {}; checks = null;
      update(s); dlg.close(); sourceChanged();
      toast(`Connected to ${p.name}. Prices now come from your broker when available.`, 'ok');
    } catch (x) { busy = false; if (typed.totp) typed.totp = ''; render(x.message); }
    finally { busy = false; }
  };
  const close = el('button', { class: 'x', type: 'button', 'aria-label': 'Close', text: '×', onclick: () => dlg.close() });
  dlg.replaceChildren(el('form', { onsubmit: submit },
    el('div', { class: 'tk-h' }, el('div', {}, el('h3', { text: 'Connect your broker (recommended)' }), el('div', { class: 'note', text: 'Optionwise gets live market data from your own broker account. Trading stays paper-only.' })), close),
    el('div', { class: 'tk-b' }, statusBox(p), checkBox(p), picker,
      el('p', { text: p.help }),
      p.experimental ? el('div', { class: 'warnbox', text: EXPERIMENTAL_NOTE }) : null,
      el('ol', { class: 'bk-steps' }, el('li', {}, 'Open ', el('a', { href: p.link, target: '_blank', rel: 'noopener', text: p.linkText || `${p.name} API settings` }), ' and sign in.'), ...steps),
      ...fields, err,
      el('p', { class: 'note', text: 'Credentials stay on this computer (encrypted for your Windows account). Optionwise only requests market data; it never sends orders to your broker.' }),
      nsePanel(),
      recorderBox()),
    el('div', { class: 'tk-f' }, forget, st.connected ? null : (st.nse ? el('button', { class: 'btn ghost', type: 'button', text: 'Turn off NSE data', onclick: () => setNse(false) }) : el('button', { class: 'btn ghost', type: 'button', text: 'No API key? Use NSE website data', onclick: () => { askNse = true; render(); dlg.querySelector('.bk-nse')?.scrollIntoView({ block: 'nearest' }); } })), connect)));
  signInReady();
  if (error) { err.scrollIntoView({ block: 'nearest' }); (inputs.totp || Object.values(inputs).pop()).focus(); }
}

// NSE's website is off until the person chooses it: as the only source when they have no API key, or as a backup next to a broker.
async function setNse(on) {
  try { update(await api('/api/broker/nse', { enabled: on })); askNse = false; render(); if (on && !st.connected) dlg.close(); if (!st.connected) sourceChanged(); toast(on ? 'Using NSE website data.' : 'NSE website data is off.'); }
  catch (x) { toast(x.message, 'err'); }
}
function nsePanel() {
  if (askNse && !st.connected) return el('div', { class: 'warnbox bk-nse' },
    el('p', { text: 'Before you use NSE website data: Optionwise reads the same public pages nseindia.com shows in your browser, from your own computer. NSE’s Terms of Use restrict automated collection and the use of its content for virtual trading or simulation, and the pages can slow down, block you or change without notice. A broker connection avoids this. Continue only if you accept that.' }),
    el('div', { class: 'tk-f' }, el('button', { class: 'btn ghost', type: 'button', text: 'Back', onclick: () => { askNse = false; render(); } }), el('button', { class: 'btn', type: 'button', text: 'I understand, use NSE data', onclick: () => setNse(true) })));
  if (st.connected) return el('label', { class: 'check', style: { marginTop: '10px' } },
    el('input', { type: 'checkbox', checked: st.nse, onchange: (e) => setNse(e.target.checked) }),
    el('span', {}, el('b', { text: 'Also allow NSE website data as a backup' }), ': used only for things your broker does not provide, or if it is down or your token has expired. On when you connect a broker, so prices keep coming; NSE’s Terms of Use restrict automated collection, so untick it if you want broker data only.'));
  return null;
}

// Minute recording for replay (lib/replay/recorder.js): works with any broker or with NSE data.
function recorderBox() {
  const box = el('div', { class: 'bk-rec', style: { marginTop: '10px' } });
  api('/api/recorder').then((r) => {
    if (r.available === false) return;
    const sw = el('input', { type: 'checkbox', checked: r.enabled, onchange: async () => {
      try { await api('/api/recorder', { enabled: sw.checked }); toast(sw.checked ? 'Minute prices will be saved for replay while the app is open during market hours.' : 'Minute recording is off.'); }
      catch (x) { sw.checked = !sw.checked; toast(x.message, 'err'); }
    } });
    const now = r.recording ? `Recording now from ${r.source || 'the current data source'}. ` : '';
    box.replaceChildren(el('label', { class: 'check' }, sw, el('span', {}, el('b', { text: 'Save minute prices for replay' }),
      `: while Optionwise is open during market hours, it saves NIFTY and BANK NIFTY option prices each minute so you can replay those days minute by minute later. Works with any broker, or none. ${now}${r.minuteDays ? `Minute replay has ${r.minuteDays} day${r.minuteDays === 1 ? '' : 's'} so far.` : ''} Roughly 5–10 MB per day.`)));
  }).catch(() => {});
  return box;
}
