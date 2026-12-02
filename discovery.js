// Pure helpers for aso-keyword-discovery: no network, no filesystem. Used by cli.js and index.html.
// Input: pages of GET /v1/aso/apps/{appId}/keyword-discovery (MCP aso action discover) for one tracked app,
// sourceGroup "observed" (searches the app was seen ranking for but you have not saved) and/or "derived" (keyword ideas).
//
// The documented example answer is an empty page ({ phase, data: [], nextCursor }). The docs name `demand` and
// `popularityEstimate` on each row; the other row fields read here (query, position, resultCount, apps, difficulty,
// observedAt) follow the keyword rows of the ASO workstation (GET /v1/aso/apps/{appId}). A field that is missing
// renders as "–", never as zero, and rows without a phrase are counted and reported with the field names they had.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isAppId = (s) => UUID.test(String(s ?? '').trim());
export const GROUPS = ['observed', 'derived'];
export const TRACKED_KEYWORD_CAP = 100; // per app, docs: aso-workstation "Limits"

const day = (iso) => (typeof iso === 'string' ? iso.slice(0, 10) : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const TIERS = { very_low: 'very low', low: 'low', medium: 'medium', high: 'high' };
const TIER_RANK = { high: 4, medium: 3, low: 2, very_low: 1 };

// Pick one tracked app from GET /v1/aso/apps by id, App Store ID or exact name (case-insensitive).
export function pickApp(list, wanted) {
  const apps = Array.isArray(list?.data) ? list.data : [];
  if (!wanted) {
    if (apps.length === 1) return { app: apps[0] };
    return { error: apps.length ? `Several tracked apps; pick one with --app.` : 'No tracked ASO apps yet.' };
  }
  const s = String(wanted).trim();
  const hit = apps.filter((a) => a.id === s || (a.storeId && a.storeId === s.replace(/^id/i, '')) || (a.name ?? '').toLowerCase() === s.toLowerCase());
  if (hit.length === 1) return { app: hit[0] };
  if (hit.length > 1) return { error: `"${s}" matches ${hit.length} tracked apps; use the app id (${hit.map((a) => a.id).join(', ')}).` };
  return { error: `"${s}" is not among your tracked ASO apps (run with --list).` };
}

export function phraseOf(r) {
  for (const k of ['query', 'keyword', 'phrase', 'term']) if (typeof r?.[k] === 'string' && r[k].trim()) return r[k].trim();
  return null;
}

export function popularityOf(r) {
  const d = r?.demand;
  if (d && num(d.score) != null) return { score: d.score, tier: num(d.tier), estimate: null, label: `${d.score}` };
  const e = r?.popularityEstimate;
  if (e && e.tier) return { score: null, tier: null, estimate: e.tier, label: `est. ${TIERS[e.tier] ?? e.tier}` };
  return { score: null, tier: null, estimate: null, label: '–' };
}

// Opportunity = popularity × (100 − difficulty) ÷ 100 (docs: keyword metrics explained).
// Only with Apple's own popularity score: an estimate is a tier, never a number on Apple's scale.
export function opportunityOf(r) {
  const p = num(r?.demand?.score), d = num(r?.difficulty?.score ?? r?.difficulty);
  return p == null || d == null ? null : Math.round((p * (100 - d)) / 100);
}

export function bandOf(position) {
  if (position == null) return 'none';
  return position <= 10 ? 'page1' : position <= 30 ? 'reach' : 'deep';
}
export const BANDS = { page1: 'Already on page one (1–10)', reach: 'Within reach (11–30)', deep: 'Further down (31+)', none: 'No position in the row' };

export function rowOf(r, group) {
  const query = phraseOf(r);
  const position = num(r?.position);
  const pop = popularityOf(r);
  const diff = num(r?.difficulty?.score ?? r?.difficulty);
  const apps = (Array.isArray(r?.apps) ? r.apps : []).filter((a) => a && num(a.position) != null && !a.isSubject).sort((a, b) => a.position - b.position);
  const top = apps[0] ? { name: a0name(apps[0]), position: apps[0].position } : null;
  const ahead = position == null ? 0 : apps.filter((a) => a.position < position).length;
  return {
    group, query, position, band: group === 'observed' ? bandOf(position) : null,
    popularity: pop.score, popularityTier: pop.tier, estimate: pop.estimate, popularityLabel: pop.label,
    difficulty: diff, opportunity: opportunityOf(r),
    resultCount: num(r?.resultCount), topApp: top, aheadCount: position == null ? null : ahead,
    observedAt: r?.observedAt ?? r?.demand?.observedAt ?? r?.popularityEstimate?.estimatedAt ?? null,
    source: typeof r?.source === 'string' ? r.source : null,
  };
}
const a0name = (a) => a.name ?? a.storeId ?? '?';

// Sort: opportunity (Apple score only) high first, then Apple popularity, then estimate tier, then position.
export function byValue(a, b) {
  const o = (b.opportunity ?? -1) - (a.opportunity ?? -1); if (o) return o;
  const p = (b.popularity ?? -1) - (a.popularity ?? -1); if (p) return p;
  const e = (TIER_RANK[b.estimate] ?? 0) - (TIER_RANK[a.estimate] ?? 0); if (e) return e;
  return (a.position ?? 1e9) - (b.position ?? 1e9) || String(a.query).localeCompare(String(b.query));
}

// run = { app, generatedAt?, groups: { observed: { pages: [answer...], truncated }, derived: {...} }, search? }
export function buildReport(run, opts = {}) {
  const { pick = 10, minPopularity = null, maxDifficulty = null } = opts;
  const app = run?.app ?? {};
  const out = { generatedAt: run?.generatedAt ?? new Date().toISOString(), app: { id: app.id ?? null, name: app.name ?? null, storeId: app.storeId ?? null, role: app.role ?? null, lastRefreshedAt: app.lastRefreshedAt ?? null }, search: run?.search ?? null, groups: {}, rows: [], unreadable: [], shortlist: [], filters: { minPopularity, maxDifficulty } };
  const seen = new Set();
  for (const g of GROUPS) {
    const gr = run?.groups?.[g];
    if (!gr) continue;
    const pages = Array.isArray(gr.pages) ? gr.pages : [];
    const raw = pages.flatMap((p) => (Array.isArray(p?.data) ? p.data : []));
    const phaseMismatch = pages.some((p) => p?.phase && p.phase !== g);
    const rows = [], bad = [];
    for (const r of raw) {
      const row = rowOf(r, g);
      if (!row.query) { bad.push(Object.keys(r ?? {}).sort().join(',') || '(empty row)'); continue; }
      const key = `${g}:${row.query.toLowerCase()}`;
      if (seen.has(key)) continue; // same phrase on two pages
      seen.add(key); rows.push(row);
    }
    rows.sort(byValue);
    out.groups[g] = {
      read: true, pages: pages.length, rows: rows.length, truncated: !!gr.truncated || !!pages.at(-1)?.nextCursor,
      empty: pages.length > 0 && raw.length === 0, phaseMismatch,
      withAppleScore: rows.filter((r) => r.popularity != null).length,
      estimateOnly: rows.filter((r) => r.popularity == null && r.estimate).length,
      bands: g === 'observed' ? Object.fromEntries(Object.keys(BANDS).map((b) => [b, rows.filter((r) => r.band === b).length])) : null,
    };
    if (bad.length) out.unreadable.push({ group: g, count: bad.length, fields: [...new Set(bad)].slice(0, 3) });
    out.rows.push(...rows);
  }
  const passes = (r) => (minPopularity == null || (r.popularity != null && r.popularity >= minPopularity)) && (maxDifficulty == null || (r.difficulty != null && r.difficulty <= maxDifficulty));
  // Shortlist: rows with a computed opportunity that pass the filters, best first; one per phrase across groups.
  const picked = new Set();
  for (const r of out.rows.filter((r) => r.opportunity != null && passes(r)).sort(byValue)) {
    const k = r.query.toLowerCase();
    if (picked.has(k)) continue;
    picked.add(k); out.shortlist.push(r);
    if (out.shortlist.length >= pick) break;
  }
  out.estimateOnlyTop = out.rows.filter((r) => r.popularity == null && r.estimate && !picked.has(r.query.toLowerCase()) && (maxDifficulty == null || (r.difficulty != null && r.difficulty <= maxDifficulty))).sort(byValue).slice(0, 5);
  return out;
}

// Body for POST /v1/aso/apps/{appId}/keywords (MCP manage_aso add_keywords). This tool never sends it.
export function addBody(rep, queries = rep.shortlist.map((r) => r.query)) {
  return { queries: queries.slice(0, TRACKED_KEYWORD_CAP), source: 'manual' };
}

export function diff(prev, cur) {
  if (!prev || !Array.isArray(prev.rows)) return null;
  const key = (r) => `${r.group}:${String(r.query).toLowerCase()}`;
  const before = new Map(prev.rows.map((r) => [key(r), r]));
  const now = new Map(cur.rows.map((r) => [key(r), r]));
  const readNow = (g) => !!cur.groups?.[g]?.read, readBefore = (g) => !!prev.groups?.[g]?.read;
  const complete = (rep, g) => rep.groups?.[g] && !rep.groups[g].truncated;
  const c = { newObserved: [], newIdeas: [], gone: [], moved: [], sameApp: prev.app?.id === cur.app?.id, sameSearch: (prev.search ?? null) === (cur.search ?? null) };
  for (const [k, r] of now) {
    const p = before.get(k);
    if (!p) { if (readBefore(r.group)) (r.group === 'observed' ? c.newObserved : c.newIdeas).push(r); continue; }
    if (r.group === 'observed' && p.position != null && r.position != null && p.position !== r.position) c.moved.push({ ...r, previous: p.position, move: p.position - r.position });
  }
  for (const [k, p] of before) {
    if (now.has(k) || !readNow(p.group)) continue;
    // A phrase missing from a page-capped read may just sit on a page not read.
    c.gone.push({ ...p, why: !complete(cur, p.group) || !complete(prev, p.group) ? 'possibly on a page not read' : p.group === 'observed' ? 'no longer listed: saved since, or no longer observed' : 'no longer suggested (or saved since)' });
  }
  c.moved.sort((a, b) => Math.abs(b.move) - Math.abs(a.move));
  return c;
}

const cell = (v) => (v == null || v === '' ? '–' : String(v).replace(/\|/g, '\\|'));
const posText = (r) => (r.position == null ? '–' : `#${r.position}`);
const topText = (r) => (r.topApp ? `${r.topApp.name} #${r.topApp.position}` : '–');

export function toMarkdown(rep, changes = null, problems = []) {
  const a = rep.app;
  const L = [];
  L.push(`# Keyword discovery: ${a.name ?? a.id ?? 'tracked app'}`);
  L.push('');
  L.push(`${a.storeId ? `App Store ID ${a.storeId} · ` : ''}${a.role ? `${a.role} · ` : ''}last ASO refresh ${day(a.lastRefreshedAt) ?? 'unknown'} · read ${day(rep.generatedAt)}${rep.search ? ` · search "${rep.search}"` : ''}. US App Store; positions are observed search result order, not native ranks.`);
  L.push('');
  for (const g of GROUPS) {
    const s = rep.groups[g];
    if (!s) continue;
    if (s.empty) { L.push(`- **${g}**: no rows yet (this phase has nothing stored; a refresh of the app collects newer observations).`); continue; }
    let t = `- **${g}**: ${s.rows} phrase${s.rows === 1 ? '' : 's'} over ${s.pages} page${s.pages === 1 ? '' : 's'}${s.truncated ? ' (more pages not read: raise --max-pages)' : ''}; ${s.withAppleScore} with Apple's popularity score, ${s.estimateOnly} with an estimate tier only`;
    if (s.bands) t += `; ${Object.entries(s.bands).filter(([, n]) => n).map(([b, n]) => `${n} ${BANDS[b].split(' (')[0].toLowerCase()}`).join(', ')}`;
    if (s.phaseMismatch) t += ' — warning: an answer named a different phase';
    L.push(t);
  }
  for (const u of rep.unreadable) L.push(`- ${u.count} ${u.group} row${u.count === 1 ? '' : 's'} without a phrase were left out (fields seen: ${u.fields.join(' | ')}). Please open an issue with these field names.`);
  L.push('');
  if (changes) {
    L.push('## Since last run');
    L.push('');
    if (!changes.sameApp) L.push('- Note: the previous run read a different app; this comparison is not like for like.');
    if (!changes.sameSearch) L.push('- Note: the --search filter changed since the previous run.');
    const list = (xs) => xs.slice(0, 15).map((r) => `${r.query}${r.position != null ? ` ${posText(r)}` : ''}`).join(', ') + (xs.length > 15 ? `, +${xs.length - 15} more` : '');
    if (changes.newObserved.length) L.push(`- New unsaved rankings (${changes.newObserved.length}): ${list(changes.newObserved)}`);
    if (changes.newIdeas.length) L.push(`- New ideas (${changes.newIdeas.length}): ${list(changes.newIdeas)}`);
    if (changes.moved.length) L.push(`- Moved (${changes.moved.length}): ${changes.moved.slice(0, 15).map((r) => `${r.query} #${r.previous}→#${r.position}`).join(', ')}`);
    if (changes.gone.length) L.push(`- Gone (${changes.gone.length}): ${changes.gone.slice(0, 15).map((r) => `${r.query} (${r.why})`).join(', ')}`);
    if (!changes.newObserved.length && !changes.newIdeas.length && !changes.moved.length && !changes.gone.length) L.push('- Nothing changed.');
    L.push('');
  }
  L.push(`## Shortlist to save (${rep.shortlist.length})`);
  L.push('');
  if (!rep.shortlist.length) L.push('Nothing qualifies: the shortlist needs Apple\'s popularity score and a difficulty to compute opportunity' + (rep.filters.minPopularity != null || rep.filters.maxDifficulty != null ? ', within your filters.' : '.'));
  else {
    L.push('| # | Keyword | From | Position | Popularity | Difficulty | Opportunity | #1 other app |');
    L.push('|---|---|---|---|---|---|---|---|');
    rep.shortlist.forEach((r, i) => L.push(`| ${i + 1} | ${cell(r.query)} | ${r.group} | ${posText(r)} | ${cell(r.popularityLabel)} | ${cell(r.difficulty)} | ${cell(r.opportunity)} | ${cell(topText(r))} |`));
    L.push('');
    L.push(`Opportunity = popularity × (100 − difficulty) ÷ 100, only where Apple's score is known. Saving them is a \`content:write\` call this tool never makes: \`--add-file add.json\` writes the body for \`POST /v1/aso/apps/${a.id ?? '{appId}'}/keywords\` (MCP \`manage_aso\` · \`add_keywords\`). An app tracks at most ${TRACKED_KEYWORD_CAP} keywords.`);
  }
  if (rep.estimateOnlyTop?.length) { L.push(''); L.push(`Estimate-only phrases worth a look (no Apple score, so no opportunity): ${rep.estimateOnlyTop.map((r) => `${r.query} (${r.popularityLabel})`).join(', ')}.`); }
  L.push('');
  const obs = rep.rows.filter((r) => r.group === 'observed');
  if (obs.length) {
    L.push('## Observed: searches you rank for but have not saved');
    for (const b of Object.keys(BANDS)) {
      const xs = obs.filter((r) => r.band === b);
      if (!xs.length) continue;
      L.push('');
      L.push(`### ${BANDS[b]} · ${xs.length}`);
      L.push('');
      L.push('| Keyword | Position | Apps ahead | Results | Popularity | Difficulty | Opportunity | #1 other app | Observed |');
      L.push('|---|---|---|---|---|---|---|---|---|');
      for (const r of xs) L.push(`| ${cell(r.query)} | ${posText(r)} | ${cell(r.aheadCount)} | ${cell(r.resultCount)} | ${cell(r.popularityLabel)} | ${cell(r.difficulty)} | ${cell(r.opportunity)} | ${cell(topText(r))} | ${cell(day(r.observedAt))} |`);
    }
    L.push('');
  }
  const der = rep.rows.filter((r) => r.group === 'derived');
  if (der.length) {
    L.push(`## Derived ideas · ${der.length}`);
    L.push('');
    L.push('| Keyword | Popularity | Difficulty | Opportunity | Results | #1 app | Source |');
    L.push('|---|---|---|---|---|---|---|');
    for (const r of der) L.push(`| ${cell(r.query)} | ${cell(r.popularityLabel)} | ${cell(r.difficulty)} | ${cell(r.opportunity)} | ${cell(r.resultCount)} | ${cell(topText(r))} | ${cell(r.source)} |`);
    L.push('');
  }
  if (problems.length) { L.push('## Not read'); L.push(''); for (const p of problems) L.push(`- ${p.input}: ${p.why}`); L.push(''); }
  L.push('Popularity is Apple\'s weekly score (1–100) or PeekPanda\'s estimate tier ("est. low"), never a search count. Data: [PeekPanda](https://peekpanda.com), [keyword discovery](https://peekpanda.com/docs/get-aso-keyword-discovery).');
  return L.join('\n');
}

const csvCell = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function toCsv(rep) {
  const head = ['group', 'keyword', 'position', 'band', 'apps_ahead', 'result_count', 'popularity', 'popularity_tier', 'popularity_estimate', 'difficulty', 'opportunity', 'top_other_app', 'top_other_position', 'observed', 'source', 'shortlisted'];
  const sl = new Set(rep.shortlist.map((r) => `${r.group}:${r.query}`));
  const lines = [head.join(',')];
  for (const r of rep.rows) lines.push([r.group, r.query, r.position, r.band, r.aheadCount, r.resultCount, r.popularity, r.popularityTier, r.estimate, r.difficulty, r.opportunity, r.topApp?.name, r.topApp?.position, day(r.observedAt), r.source, sl.has(`${r.group}:${r.query}`) ? 1 : 0].map(csvCell).join(','));
  return lines.join('\n');
}

export function toChat(rep, changes = null, problems = []) {
  const a = rep.app;
  const L = [`Keyword discovery · ${a.name ?? a.id ?? 'tracked app'} · ${day(rep.generatedAt)}`];
  const o = rep.groups.observed, d = rep.groups.derived;
  if (o) L.push(o.empty ? 'Observed: none stored yet' : `Observed unsaved rankings: ${o.rows} (${o.bands.page1} on page one, ${o.bands.reach} at 11–30)${o.truncated ? ', more pages not read' : ''}`);
  if (d) L.push(d.empty ? 'Ideas: none stored yet' : `Ideas: ${d.rows}${d.truncated ? ', more pages not read' : ''}`);
  if (changes) {
    if (changes.newObserved.length) L.push(`New rankings: ${changes.newObserved.slice(0, 8).map((r) => `${r.query} ${posText(r)}`).join(', ')}${changes.newObserved.length > 8 ? ` +${changes.newObserved.length - 8}` : ''}`);
    if (changes.newIdeas.length) L.push(`New ideas: ${changes.newIdeas.slice(0, 8).map((r) => r.query).join(', ')}${changes.newIdeas.length > 8 ? ` +${changes.newIdeas.length - 8}` : ''}`);
    if (changes.moved.length) L.push(`Moved: ${changes.moved.slice(0, 6).map((r) => `${r.query} #${r.previous}→#${r.position}`).join(', ')}`);
    if (!changes.newObserved.length && !changes.newIdeas.length && !changes.moved.length && !changes.gone.length) L.push('Nothing changed since last run.');
  }
  if (rep.shortlist.length) L.push(`Shortlist: ${rep.shortlist.slice(0, 5).map((r) => `${r.query} (opp ${r.opportunity}${r.position != null ? `, ${posText(r)}` : ''})`).join(', ')}`);
  if (problems.length) L.push(`Not read: ${problems.map((p) => p.input).join(', ')}`);
  return L.join('\n');
}
