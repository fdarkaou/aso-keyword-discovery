import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync as rf, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReport, diff, toMarkdown, toCsv, toChat, pickApp, opportunityOf, popularityOf, bandOf, addBody } from '../discovery.js';

const here = dirname(fileURLToPath(import.meta.url));
const load = (p) => JSON.parse(readFileSync(join(here, p), 'utf8'));
const docs = load('docs-discovery.json');
const list = load('docs-list.json');
const example = load('../examples/run.json');

test('documented example answer: empty observed page reads as "no rows yet", never zero rankings', () => {
  const rep = buildReport({ app: list.data[0], groups: { observed: { pages: [docs] } } });
  assert.equal(rep.groups.observed.empty, true);
  assert.equal(rep.rows.length, 0);
  assert.equal(rep.shortlist.length, 0);
  const md = toMarkdown(rep);
  assert.match(md, /observed\*\*: no rows yet/);
  assert.match(md, /peekpanda\.com\/docs\/get-aso-keyword-discovery/);
});

test('popularity and opportunity follow the docs rules', () => {
  assert.deepEqual(popularityOf({ demand: { score: 40, tier: 2 }, popularityEstimate: null }).label, '40');
  assert.equal(popularityOf({ demand: null, popularityEstimate: { tier: 'very_low' } }).label, 'est. very low');
  assert.equal(popularityOf({}).label, '–');
  assert.equal(opportunityOf({ demand: { score: 50 }, difficulty: { score: 40 } }), 30);
  assert.equal(opportunityOf({ popularityEstimate: { tier: 'high' }, difficulty: { score: 10 } }), null, 'an estimate tier never becomes a number');
  assert.equal(opportunityOf({ demand: { score: 50 }, difficulty: null }), null);
  assert.deepEqual([bandOf(1), bandOf(10), bandOf(11), bandOf(30), bandOf(31), bandOf(null)], ['page1', 'page1', 'reach', 'reach', 'deep', 'none']);
});

test('made-up example: bands, shortlist order, filters, dedupe and add body', () => {
  const rep = buildReport(example, { pick: 5 });
  assert.equal(rep.groups.observed.rows, 12);
  assert.equal(rep.groups.derived.rows, 8);
  assert.deepEqual(rep.groups.observed.bands, { page1: 3, reach: 5, deep: 3, none: 1 });
  assert.deepEqual(rep.shortlist.map((r) => r.query), ['dream meaning', 'dream symbols', 'sleep journal', 'dream analysis ai', 'dream interpretation']);
  assert.ok(rep.shortlist.every((r) => r.opportunity != null));
  const f = buildReport(example, { pick: 10, maxDifficulty: 50, minPopularity: 30 });
  assert.ok(f.shortlist.length > 0 && f.shortlist.every((r) => r.difficulty <= 50 && r.popularity >= 30));
  assert.deepEqual(addBody(rep), { queries: rep.shortlist.map((r) => r.query), source: 'manual' });
  const dup = structuredClone(example);
  dup.groups.observed.pages[1].data.push(structuredClone(dup.groups.observed.pages[0].data[0]));
  assert.equal(buildReport(dup).groups.observed.rows, 12, 'a phrase repeated on two pages counts once');
  const csv = toCsv(rep).split('\n');
  assert.equal(csv.length, 21);
  assert.match(csv[0], /^group,keyword,position,band/);
  assert.match(toChat(rep), /Observed unsaved rankings: 12 \(3 on page one, 5 at 11–30\)/);
});

test('rows without a phrase are reported with their field names, not guessed', () => {
  const rep = buildReport({ app: { id: 'x' }, groups: { derived: { pages: [{ phase: 'derived', data: [{ text: 'dream', score: 3 }], nextCursor: null }] } } });
  assert.equal(rep.rows.length, 0);
  assert.deepEqual(rep.unreadable, [{ group: 'derived', count: 1, fields: ['score,text'] }]);
  assert.match(toMarkdown(rep), /without a phrase were left out \(fields seen: score,text\)/);
});

test('diff: new rankings, ideas, moves, and gone with a reason that respects unread pages', () => {
  const before = buildReport(example);
  const next = structuredClone(example);
  const o1 = next.groups.observed.pages[0].data;
  o1.find((r) => r.query === 'sleep journal').position = 8;
  o1.push({ query: 'dream app', position: 15, demand: { score: 33 }, difficulty: { score: 40 } });
  next.groups.observed.pages[1].data = next.groups.observed.pages[1].data.filter((r) => r.query !== 'morning journal');
  next.groups.derived.pages[0].data.push({ query: 'dream art', demand: null, popularityEstimate: { tier: 'low' } });
  const c = diff(before, buildReport(next));
  assert.deepEqual(c.newObserved.map((r) => r.query), ['dream app']);
  assert.deepEqual(c.newIdeas.map((r) => r.query), ['dream art']);
  assert.deepEqual(c.moved.map((r) => [r.query, r.previous, r.position, r.move]), [['sleep journal', 14, 8, 6]]);
  assert.deepEqual(c.gone.map((r) => [r.query, r.why]), [['morning journal', 'no longer listed: saved since, or no longer observed']]);
  next.groups.observed.truncated = true;
  assert.equal(diff(before, buildReport(next)).gone[0].why, 'possibly on a page not read');
  assert.equal(diff(null, before), null);
});

test('pickApp by id, App Store ID or exact name', () => {
  assert.equal(pickApp(list, null).app.id, list.data[0].id);
  assert.equal(pickApp(list, 'example calorie tracker').app.id, list.data[0].id);
  assert.equal(pickApp(list, 'id0000000000').app.id, list.data[0].id);
  assert.match(pickApp(list, 'nope').error, /not among/);
});

function serve(handler) {
  return new Promise((res) => { const s = createServer(handler); s.listen(0, '127.0.0.1', () => res(s)); });
}
function cli(args, env = {}) {
  return new Promise((res) => {
    const p = spawn(process.execPath, [join(here, '..', 'cli.js'), ...args], { env: { PATH: process.env.PATH, ...env } });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => res({ code, out, err }));
  });
}

test('CLI against a mock server: name lookup, cursor paging, no tenancy header, key never saved, --max-calls, 401 stop', async () => {
  const seen = [];
  const pages = { observed: example.groups.observed.pages, derived: example.groups.derived.pages };
  const s = await serve((req, res) => {
    const u = new URL(req.url, 'http://x');
    seen.push({ path: u.pathname, q: Object.fromEntries(u.searchParams), auth: req.headers.authorization, tenancy: req.headers['x-genviral-tenancy'] });
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== 'Bearer pp_test_key_123') { res.statusCode = 401; return res.end(JSON.stringify({ error: { code: 'authentication_required', message: 'Authentication is required.' } })); }
    if (u.pathname === '/v1/aso/apps') return res.end(JSON.stringify({ data: [example.app], trackedAppAllowance: { used: 1, limit: 1, plan: 'peek' } }));
    const m = u.pathname.match(/^\/v1\/aso\/apps\/([^/]+)\/keyword-discovery$/);
    if (m) {
      const g = u.searchParams.get('sourceGroup');
      const i = u.searchParams.get('cursor') === 'c2' ? 1 : 0;
      return res.end(JSON.stringify(pages[g][i]));
    }
    res.statusCode = 404; res.end(JSON.stringify({ error: { code: 'not_found' } }));
  });
  const api = `http://127.0.0.1:${s.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), 'kd-'));
  try {
    let r = await cli(['--api', api, '--app', 'Example Dream Diary', '--save', join(dir, 'run.json'), '--state', join(dir, 's.json'), '--add-file', join(dir, 'add.json'), '--format', 'json'], { PEEKPANDA_TOKEN: 'pp_test_key_123' });
    assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out);
    assert.equal(j.calls, 4, 'list + 2 observed pages + 1 derived page');
    assert.equal(j.groups.observed.rows, 12);
    assert.ok(seen.every((x) => x.tenancy === undefined), 'no tenancy header by default');
    assert.deepEqual(seen.filter((x) => x.q.cursor).map((x) => x.q), [{ sourceGroup: 'observed', limit: '100', cursor: 'c2' }]);
    assert.ok(!rf(join(dir, 'run.json'), 'utf8').includes('pp_test_key_123'));
    assert.ok(!rf(join(dir, 's.json'), 'utf8').includes('pp_test_key_123'));
    assert.equal(JSON.parse(rf(join(dir, 'add.json'), 'utf8')).queries.length, 10);
    r = await cli(['--api', api, '--app', example.app.id, '--state', join(dir, 's.json')], { PEEKPANDA_TOKEN: 'pp_test_key_123' });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /## Since last run\n\n- Nothing changed\./);
    seen.length = 0;
    r = await cli(['--api', api, '--app', example.app.id, '--max-calls', '1', '--format', 'json'], { PEEKPANDA_TOKEN: 'pp_test_key_123' });
    assert.equal(r.code, 2);
    assert.equal(seen.length, 1, 'id skips the list call and the cap holds');
    assert.match(r.err, /Stopped at --max-calls 1/);
    assert.equal(JSON.parse(r.out).groups.observed.truncated, true);
    r = await cli(['--api', api, '--app', 'Example Dream Diary', '--group', 'derived'], { PEEKPANDA_TOKEN: 'wrong' });
    assert.equal(r.code, 1);
    assert.match(r.err, /401 authentication_required.*revoked/);
    r = await cli(['--api', api, '--app', example.app.id]);
    assert.equal(r.code, 1);
    assert.match(r.err, /Set PEEKPANDA_TOKEN/);
    assert.equal(existsSync(join(dir, 'nope')), false);
  } finally { s.close(); }
});
