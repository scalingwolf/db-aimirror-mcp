import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';

const sqlite = await import('node:sqlite').catch(() => undefined);
const skip = sqlite ? false : 'needs Node.js 22.13 or later';
const PORT = 3985;
const at = `http://127.0.0.1:${PORT}`;
const ask = async (question, visitor) => {
  const res = await fetch(`${at}/mirror/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question, visitor }) });
  return { status: res.status, ...(await res.json()) };
};
async function steps(visitor) {
  const stop = new AbortController();
  const res = await fetch(`${at}/mirror/steps?visitor=${visitor}`, { signal: stop.signal });
  const { value } = await res.body.getReader().read();
  stop.abort();
  return new TextDecoder().decode(value).split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

let server;
before(async () => {
  if (skip) return;
  // Settings for a real database must have no effect.
  server = spawn('node', ['src/server.js', '--demo'], { env: { ...process.env, DATABASE_URL: 'postgres://real.invalid/db', SOURCES: 'x=sqlite:///real.db', ALLOW_WRITE: 'true', MCP_API_KEY: '', PORT: String(PORT), DEMO_PAUSE_MS: '10' }, stdio: 'ignore' });
  for (let i = 0; i < 300; i++) {
    try { await fetch(`${at}/health`); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
});
after(() => server?.kill());

test('demo: opens without a key and shows only the invented shop', { skip }, async () => {
  const graph = await (await fetch(`${at}/mirror/graph`)).json();
  assert.equal(graph.demo.length, 4);
  assert.ok(graph.tables.length === 11 && graph.tables.every((t) => t.id.startsWith('main:')));
  assert.equal((await fetch(`${at}/mcp`, { method: 'POST' })).status, 401, 'agents still need a key');
});

test('demo: every question is answered from real results', { skip }, async () => {
  const [refunds, best, restock, remove] = await Promise.all([0, 1, 2, 3].map((n) => ask(n, `0000000${n}`)));
  assert.match(refunds.answer, /Travel umbrella.*handle broke.*Cloudcover/);
  assert.match(best.answer, /is number one, with \$[\d,]+ over \d+ orders/);
  assert.match(restock.answer, /Trail bottle/);
  const [, left, before] = remove.answer.match(/all (\d+) of the (\d+)/);
  assert.equal(left, before);
});

test('demo: visitors do not see each other’s steps', { skip }, async () => {
  const mine = await steps('00000003');
  assert.deepEqual([...new Set(mine.map((s) => s.session))], ['00000003']);
  assert.ok(mine.some((s) => s.state === 'stopped'));
});

test('demo: only the prepared questions, one at a time', { skip }, async () => {
  assert.equal((await ask(9, '0000000a')).status, 400);
  assert.equal((await ask('__proto__', '0000000a')).status, 400);
  assert.equal((await ask(0, 'not a visitor')).status, 400);
  const both = await Promise.all([ask(0, '0000000b'), ask(0, '0000000b')]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 429]);
});

test('demo: many visitors at once all get an answer', { skip }, async () => {
  const all = await Promise.all(Array.from({ length: 60 }, (_, i) => ask(i % 4, (0xc000 + i).toString(16).padStart(8, '0'))));
  assert.deepEqual([...new Set(all.map((r) => r.status))], [200]);
});

test('a port that is taken: says so and exits with 1', { skip }, () => {
  const r = spawnSync(process.execPath, ['src/server.js', '--demo'], { env: { ...process.env, PORT: String(PORT) }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, new RegExp(`Port ${PORT} is already in use.*PORT=${PORT + 1}`));
  assert.doesNotMatch(r.stdout, /listening/);
});
