import test from 'node:test';
import assert from 'node:assert/strict';
import { NseProvider } from '../lib/nse.js';

const answers = (list) => {
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, o) => { calls.push({ url: String(url), headers: o.headers }); const a = list[Math.min(calls.length, list.length) - 1]; if (a instanceof Error) throw a; return new Response(a.body, { status: a.status || 200, headers: { 'set-cookie': 'bm_mi=x; path=/' } }); };
  return { calls, done: () => { globalThis.fetch = real; } };
};

test('NSE requests never send cookies and need no page visit first', async () => {
  const f = answers([{ body: '{"data":[]}' }]);
  try {
    const p = new NseProvider();
    await p.raw('/api/allIndices'); await p.raw('/api/marketStatus');
    assert.deepEqual(f.calls.map((c) => new URL(c.url).pathname), ['/api/allIndices', '/api/marketStatus']);
    for (const c of f.calls) assert.ok(!Object.keys(c.headers).some((h) => /cookie/i.test(h)) && c.headers['User-Agent'] === 'Optionwise');
  } finally { f.done(); }
});

test('a dropped connection is tried once more', async () => {
  const f = answers([new TypeError('fetch failed'), { body: '{"ok":1}' }]);
  try { assert.deepEqual(await new NseProvider().raw('/api/x'), { ok: 1 }); assert.equal(f.calls.length, 2); } finally { f.done(); }
});

test('when NSE stays silent or sends a web page, the message says so plainly', async () => {
  let f = answers([new TypeError('fetch failed')]);
  try { await assert.rejects(() => new NseProvider().raw('/api/x'), /did not answer/); } finally { f.done(); }
  f = answers([{ body: '<html>', status: 403 }]);
  try { await assert.rejects(() => new NseProvider().raw('/api/x?a=1'), /without data \(403 for \/api\/x\)/); } finally { f.done(); }
});
