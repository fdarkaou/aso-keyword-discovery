#!/usr/bin/env node
// Keyword discovery triage for PeekPanda. Node 18+, no dependencies. Read-only (scope context:read):
//   GET /v1/aso/apps                               only to resolve --app by name/App Store ID, for --list, or when --app is left out (MCP aso list)
//   GET /v1/aso/apps/{appId}/keyword-discovery     one call per page per source group (MCP aso discover)
// Reading never collects; this tool never writes to PeekPanda. --add-file only writes a local JSON body you can send yourself.
import { readFile, writeFile } from 'node:fs/promises';
import { isAppId, pickApp, buildReport, addBody, diff, toMarkdown, toCsv, toChat, GROUPS } from './discovery.js';

const HELP = `Usage:
  PEEKPANDA_TOKEN=... node cli.js                          your only tracked ASO app (or the list to pick from)
  PEEKPANDA_TOKEN=... node cli.js --app "Example Dream Diary" [--group observed] [--search sleep]
  PEEKPANDA_TOKEN=... node cli.js --list                   tracked ASO apps with their ids (1 call)
  node cli.js --file run.json                               re-render a saved run (no calls)

Options:
  --app <id|storeId|name>  tracked app id (uuid, skips the list call), App Store ID or exact name
  --group observed|derived|both
                           observed = searches the app was seen ranking for that you have not saved;
                           derived = keyword ideas; default both
  --search <text>          only phrases matching this text (sent as the documented search filter, up to 200 chars)
  --max-pages <n>          pages of 100 read per group (default 2)
  --max-calls <n>          stop before more than n calls in total (default 30, the Peek plan's daily allowance)
  --pick <n>               shortlist size (default 10)
  --min-popularity <n>     shortlist only phrases with Apple's popularity score >= n
  --max-difficulty <n>     shortlist only phrases with difficulty <= n
  --add-file <path>        write the shortlist as a body for POST /v1/aso/apps/{appId}/keywords (never sent by this tool)
  --state <path>           compare with the previous run saved there, then overwrite it (weekly diff)
  --save <path>            save the answers for --file or the browser page
  --format md|csv|json     output format (default md)
  --webhook <url>          also POST a short summary to a Slack or Discord incoming webhook
  --tenancy <selector>     send x-genviral-tenancy (a workspace id). Left out by default: a key pinned to a workspace
                           reads that workspace, and naming one it cannot reach answers 403 workspace_not_accessible.
  --api <url>              API base (default https://api.peekpanda.com)

Every call counts toward your plan's daily API and MCP allowance (see https://peekpanda.com/docs/plans-and-refreshes).`;

const FLAGS = new Set(['list', 'help']);
const posInt = (v, name, max = Infinity) => { const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${name} must be a whole number from 1${max < Infinity ? ` to ${max}` : ''}.`); return n; };
export function parse(argv) {
  const o = { format: 'md', api: 'https://api.peekpanda.com', 'max-calls': '30', 'max-pages': '2', pick: '10', group: 'both' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') o.help = true;
    else if (a.startsWith('--') && FLAGS.has(a.slice(2))) o[a.slice(2)] = true;
    else if (a.startsWith('--')) {
      const v = argv[++i];
      if (v == null) throw new Error(`${a} needs a value. See --help.`);
      o[a.slice(2)] = v;
    } else throw new Error(`Unexpected argument "${a}". See --help.`);
  }
  if (!['md', 'csv', 'json'].includes(o.format)) throw new Error('--format is md, csv or json.');
  if (!['observed', 'derived', 'both'].includes(o.group)) throw new Error('--group is observed, derived or both.');
  if (o.search != null && (!o.search.trim() || o.search.length > 200)) throw new Error('--search is 1 to 200 characters.');
  o.maxCalls = posInt(o['max-calls'], '--max-calls');
  o.maxPages = posInt(o['max-pages'], '--max-pages');
  o.pickN = posInt(o.pick, '--pick', 100);
  for (const k of ['min-popularity', 'max-difficulty']) if (o[k] != null) { const n = Number(o[k]); if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`--${k} is 0 to 100.`); o[k] = n; }
  o.groups = o.group === 'both' ? GROUPS : [o.group];
  return o;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class StopError extends Error {}

async function call(o, path, retried = false) {
  const token = process.env.PEEKPANDA_TOKEN;
  if (!token) throw new StopError('Set PEEKPANDA_TOKEN to a PeekPanda API key (Account → API keys). Never commit it.');
  if (o.calls >= o.maxCalls) throw new StopError(`Stopped at --max-calls ${o.maxCalls}.`);
  o.calls++;
  const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
  if (o.tenancy) headers['x-genviral-tenancy'] = o.tenancy;
  const res = await fetch(new URL(path, o.api), { headers });
  if (res.ok) return res.json();
  const body = await res.json().catch(() => null);
  const code = body?.error?.code ?? '';
  const retry = Number(res.headers.get('retry-after') ?? body?.error?.retryAfterSeconds);
  if ((code === 'rate_limited' || res.status === 503) && !retried && retry > 0 && retry <= 70 && o.calls < o.maxCalls) {
    await sleep(retry * 1000);
    return call(o, path, true);
  }
  const msg = `${res.status} ${code}`.trim();
  if (code === 'daily_call_limit') throw new StopError(`PeekPanda API ${msg}: the daily API and MCP allowance is used until 00:00 UTC; stopping.`);
  if ([401, 402, 403].includes(res.status)) {
    const hint = { workspace_not_accessible: ' The key cannot reach that tenancy; leave out --tenancy.', authorization_required: ' Check the key scopes (context:read).', subscription_required: ' These reads need a plan with API access.', authentication_required: ' Check PEEKPANDA_TOKEN: the key is missing, mistyped or revoked.' }[code] ?? '';
    throw new StopError(`PeekPanda API ${msg} (GET ${path.split('?')[0]}): ${String(body?.error?.message ?? res.statusText).replace(/\.$/, '')}.${hint}`);
  }
  const hint = code === 'invalid_request' ? ' (check --search and --app)' : '';
  return { error: `${msg}${body?.error?.message ? ` ${String(body.error.message).replace(/\.$/, '')}` : ''}${hint}` };
}

function listText(list) {
  const apps = list?.data ?? [];
  let s = `${apps.length} tracked ASO app${apps.length === 1 ? '' : 's'}:\n`;
  for (const x of apps) s += `- ${x.name ?? '(no name)'} · ${x.role ?? '?'} · App Store ID ${x.storeId ?? 'none (temporary idea)'} · id ${x.id}\n`;
  return s;
}

async function main() {
  const o = parse(process.argv.slice(2));
  if (o.help) return console.log(HELP);
  o.calls = 0;
  let run, problems = [], stopped = null;
  if (o.file) {
    run = JSON.parse(await readFile(o.file, 'utf8'));
  } else {
    let app;
    if (o.app && isAppId(o.app) && !o.list) app = { id: o.app.trim() };
    else {
      const list = await call(o, '/v1/aso/apps').catch((e) => { throw new Error(e.message); });
      if (list.error) throw new Error(`GET /v1/aso/apps: ${list.error}`);
      if (o.list) return console.log(listText(list));
      const r = pickApp(list, o.app);
      if (r.error) throw new Error(`${r.error}${(list.data ?? []).length ? `\n${listText(list)}` : ' Track one in the ASO workstation first: https://peekpanda.com/docs/track-your-app'}`);
      app = r.app;
    }
    run = { generatedAt: new Date().toISOString(), app, search: o.search ?? null, groups: {} };
    outer: for (const g of o.groups) {
      const gr = (run.groups[g] = { pages: [], truncated: false });
      let cursor = null;
      for (let p = 0; p < o.maxPages; p++) {
        const q = new URLSearchParams({ sourceGroup: g, limit: '100' });
        if (o.search) q.set('search', o.search);
        if (cursor) q.set('cursor', cursor);
        let r;
        try { r = await call(o, `/v1/aso/apps/${encodeURIComponent(app.id)}/keyword-discovery?${q}`); }
        catch (e) { if (!(e instanceof StopError)) throw e; stopped = e.message; gr.truncated = gr.pages.length > 0; if (!gr.pages.length) delete run.groups[g]; break outer; }
        if (r.error) { problems.push({ input: `${g} page ${p + 1}`, why: r.error }); if (!gr.pages.length) delete run.groups[g]; break; }
        gr.pages.push({ phase: r.phase ?? null, data: Array.isArray(r.data) ? r.data : [], nextCursor: r.nextCursor ?? null });
        cursor = r.nextCursor ?? null;
        if (!cursor) break;
      }
    }
    if (!Object.keys(run.groups).length) throw new Error(stopped ?? `Nothing read.${problems.length ? '\n' + problems.map((p) => `- ${p.input}: ${p.why}`).join('\n') : ''}`);
  }
  const rep = buildReport(run, { pick: o.pickN, minPopularity: o['min-popularity'] ?? null, maxDifficulty: o['max-difficulty'] ?? null });
  if (o.save) await writeFile(o.save, JSON.stringify(run, null, 2) + '\n');
  if (o['add-file']) await writeFile(o['add-file'], JSON.stringify(addBody(rep), null, 2) + '\n');
  let changes = null;
  if (o.state) {
    const prev = await readFile(o.state, 'utf8').then(JSON.parse, () => null);
    if (prev) changes = diff(prev, rep);
    await writeFile(o.state, JSON.stringify(rep));
  }
  const text = o.format === 'json' ? JSON.stringify({ ...rep, changes, problems, calls: o.calls }, null, 2) : o.format === 'csv' ? toCsv(rep) : toMarkdown(rep, changes, problems);
  console.log(text);
  if (o.webhook) {
    const isDiscord = /discord(app)?\.com\/api\/webhooks/.test(o.webhook);
    const msg = toChat(rep, changes, problems) + (stopped ? `\n${stopped}` : '');
    const res = await fetch(o.webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(isDiscord ? { content: msg.slice(0, 1900) } : { text: msg }) });
    if (!res.ok) console.error(`webhook answered ${res.status}`);
  }
  if (stopped) { console.error(stopped); process.exit(2); }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('cli.js')) main().catch((e) => { console.error(e.message); process.exit(1); });
